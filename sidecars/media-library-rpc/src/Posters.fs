namespace Media

open System
open System.Collections.Generic
open System.Diagnostics
open System.IO
open System.Runtime.InteropServices
open System.Threading
open System.Threading.Tasks

module private HelperProcess =
    // On Linux, give each helper and its thumbnailer children a process group.
    // Process.Kill(true) can leave the group stopped if the parent exits while
    // .NET is enumerating /proc. A single signal avoids that race.
    let grouped = OperatingSystem.IsLinux() && File.Exists("/usr/bin/setsid")

    [<DllImport("libc", EntryPoint = "kill", SetLastError = true)>]
    extern int signal(int pid, int signum)

    let terminate (p: Process) =
        try
            if not p.HasExited then
                if grouped then
                    if signal (-p.Id, 9) <> 0 then
                        p.Kill()
                else
                    p.Kill(true)
        with _ ->
            try
                p.Kill()
            with _ ->
                ()

type private PosterJob(stop: CancellationToken) =
    let lease = CancellationTokenSource.CreateLinkedTokenSource(stop)
    do lease.CancelAfter(10000)
    member _.Lease = lease
    member val Reply = TaskCompletionSource<J>(TaskCreationOptions.RunContinuationsAsynchronously)
    member val Waiters = 0 with get, set

/// Each helper has a single stdin/stdout stream. A lease is exclusive to one
/// request, so a stuck shell extension cannot stall reads from other helpers.
type Posters(stop: CancellationToken) =
    let capacity = Math.Clamp(Environment.ProcessorCount, 4, 8)
    let gate = obj ()
    let idle = Stack<Process * int64>()
    let cache = Dictionary<string, J * int64>()
    let pending = Dictionary<string, PosterJob>()
    let mutable nextId = 0L
    let mutable stopping = false

    let timeout () =
        error "timeout" "Video poster request timed out"

    let kill (p: Process) =
        HelperProcess.terminate p

        try
            p.WaitForExit(250) |> ignore
        with _ ->
            ()

        p.Dispose()

    let reap all =
        let killList =
            lock gate (fun () ->
                let jobs = idle.ToArray()
                idle.Clear()

                [ for p, last in jobs do
                      if all || Environment.TickCount64 - last >= 60000L then
                          yield p
                      else
                          idle.Push(p, last) ])

        killList
        |> List.toArray
        |> parallelMap capacity CancellationToken.None kill
        |> ignore

    let timer = new Timer((fun _ -> reap false), null, 10000, 10000)

    let start () =
        let bin = AppContext.BaseDirectory

        let info =
            ProcessStartInfo(
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true
            )

        if OperatingSystem.IsWindows() then
            info.FileName <- Path.Combine(bin, "video-poster-win32-x64.exe")
        elif OperatingSystem.IsLinux() then
            if HelperProcess.grouped then
                info.FileName <- "/usr/bin/setsid"
                info.ArgumentList.Add("gjs")
            else
                info.FileName <- "gjs"

            info.ArgumentList.Add(Path.Combine(bin, "gnome-video-poster.js"))
        else
            raise (PlatformNotSupportedException())

        Process.Start info

    let render path size version (ct: CancellationToken) =
        task {
            ct.ThrowIfCancellationRequested()

            let old =
                lock gate (fun () -> if idle.Count > 0 then Some(fst (idle.Pop())) else None)

            let p =
                match old with
                | Some p when not p.HasExited -> p
                | Some p ->
                    p.Dispose()
                    start ()
                | None -> start ()

            let mutable keep = false

            try
                let id = Interlocked.Increment(&nextId)

                let input =
                    objJ [ "path", str path; "size", num size; "sourceVersion", str version ]

                let request =
                    objJ
                        [ "jsonrpc", str "2.0"
                          "id", big id
                          "method", str "poster.generate"
                          "params", arrayJ [ input ] ]

                use abort = ct.Register(fun () -> HelperProcess.terminate p)

                do! p.StandardInput.WriteLineAsync(request.ToJsonString().AsMemory(), ct)
                do! p.StandardInput.FlushAsync(ct)
                let! line = p.StandardOutput.ReadLineAsync(ct).AsTask().WaitAsync(ct)

                if isNull line then
                    failwith "Poster helper exited"

                let reply = J.Parse line
                let value = get "result" reply

                if asInt64 (get "id" reply) <> id || isNull value then
                    failwith "Invalid poster response"

                keep <- true
                return value.DeepClone()
            finally
                let reused =
                    lock gate (fun () ->
                        if
                            keep
                            && not stopping
                            && not ct.IsCancellationRequested
                            && not stop.IsCancellationRequested
                        then
                            idle.Push(p, Environment.TickCount64)
                            true
                        else
                            false)

                if not reused then
                    kill p
        }

    let launch key path size version (job: PosterJob) =
        background (fun () ->
            task {
                use lease = job.Lease

                let! result =
                    task {
                        try
                            let! value = render path size version lease.Token

                            if lease.IsCancellationRequested then
                                return timeout ()
                            elif field "ok" value = "true" && not (File.Exists(field "output" value)) then
                                return error "invalid_response" "Poster file is unavailable"
                            elif field "ok" value = "true" && (stamp path).Identity <> version then
                                return error "source_changed" "Video changed during rendering"
                            else
                                return value
                        with
                        | _ when lease.IsCancellationRequested -> return timeout ()
                        | ex -> return error "sidecar_unavailable" ex.Message
                    }

                lock gate (fun () ->
                    pending.Remove key |> ignore

                    if field "ok" result = "true" then
                        if cache.Count >= 256 then
                            let oldest = cache |> Seq.minBy (fun pair -> snd pair.Value)
                            cache.Remove oldest.Key |> ignore

                        cache[key] <- result, Environment.TickCount64

                    job.Reply.TrySetResult result |> ignore)
            })

    member _.Generate (path: string) (size: int) (deadline: int64) (ct: CancellationToken) =
        task {
            let remaining () =
                if deadline <= 0L then
                    15000
                else
                    int (Math.Clamp(deadline - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), 0L, 15000L))

            if remaining () = 0 then
                return timeout ()
            elif String.IsNullOrWhiteSpace path then
                return error "invalid_request" "Missing video path"
            else
                try
                    let path = canonical path
                    let version = (stamp path).Identity
                    let key = $"{pathKey path}|{size}|{version}"

                    // Decide between joining and starting under the same lock
                    // that publishes results. Validate disk hits outside it.
                    let mutable hit: J = null
                    let mutable selected = None
                    let mutable checking = true

                    while checking && remaining () > 0 && not ct.IsCancellationRequested do
                        let cached =
                            lock gate (fun () ->
                                match cache.TryGetValue key with
                                | true, (value, _) ->
                                    cache[key] <- value, Environment.TickCount64
                                    Some value
                                | _ ->
                                    checking <- false

                                    match pending.TryGetValue key with
                                    | _ when stopping -> ()
                                    | true, running when running.Waiters > 0 ->
                                        running.Waiters <- running.Waiters + 1
                                        selected <- Some running
                                    | false, _ when pending.Count < capacity ->
                                        let job = PosterJob(stop)
                                        job.Waiters <- 1
                                        pending[key] <- job
                                        launch key path size version job
                                        selected <- Some job
                                    | _ -> ()

                                    None)

                        match cached with
                        | Some value when File.Exists(field "output" value) ->
                            hit <- value.DeepClone()
                            hit["cached"] <- flag true
                            checking <- false
                        | Some stale ->
                            lock gate (fun () ->
                                match cache.TryGetValue key with
                                | true, (value, _) when Object.ReferenceEquals(value, stale) ->
                                    cache.Remove key |> ignore
                                | _ -> ())
                        | _ -> ()

                    match selected with
                    | None when ct.IsCancellationRequested || remaining () = 0 -> return timeout ()
                    | None when not (isNull hit) -> return hit
                    | None -> return error "busy" "All video poster helpers are occupied"
                    | Some job ->
                        try
                            let! result = job.Reply.Task.WaitAsync(TimeSpan.FromMilliseconds(float (remaining ())), ct)
                            return result.DeepClone()
                        finally
                            // Each waiter has its own deadline.
                            lock gate (fun () ->
                                job.Waiters <- job.Waiters - 1

                                if job.Waiters = 0 && not job.Reply.Task.IsCompleted then
                                    job.Lease.CancelAsync() |> ignore)
                with
                | :? TimeoutException
                | :? OperationCanceledException -> return timeout ()
                | :? FileNotFoundException -> return error "not_found" "Video file does not exist"
                | ex -> return error "poster_failed" ex.Message
        }

    member _.Stop() =
        timer.Dispose()

        let jobs =
            lock gate (fun () ->
                stopping <- true

                [| for job in pending.Values do
                       yield job.Lease.CancelAsync()
                       yield job.Reply.Task :> Task |])

        Task.WhenAll(Array.append jobs [| Task.Run(fun () -> reap true) |])

    interface IDisposable with
        member _.Dispose() =
            timer.Dispose()
            reap true
