namespace Media

open System
open System.Collections.Generic
open System.Diagnostics
open System.IO
open System.Threading
open System.Threading.Tasks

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

    let timeout () =
        error "timeout" "Video poster request timed out"

    let kill (p: Process) =
        try
            if not p.HasExited then
                p.Kill(true)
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

        for p in killList do
            kill p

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
            info.FileName <- "gjs"
            info.ArgumentList.Add(Path.Combine(bin, "gnome-video-poster.js"))
        else
            raise (PlatformNotSupportedException())

        Process.Start info

    let render path size (ct: CancellationToken) =
        task {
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
                let input = objJ [ "path", str path; "size", num size ]

                let request =
                    objJ
                        [ "jsonrpc", str "2.0"
                          "id", big id
                          "method", str "poster.generate"
                          "params", arrayJ [ input ] ]

                use abort =
                    ct.Register(fun () ->
                        try
                            p.Kill(true)
                        with _ ->
                            ())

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
                        if keep && not ct.IsCancellationRequested && not stop.IsCancellationRequested then
                            idle.Push(p, Environment.TickCount64)
                            true
                        else
                            false)

                if not reused then
                    kill p
        }

    let launch key path size (job: PosterJob) =
        background (fun () ->
            task {
                use lease = job.Lease

                let! result =
                    task {
                        try
                            let! value = render path size lease.Token

                            if lease.IsCancellationRequested then
                                return timeout ()
                            elif field "ok" value = "true" && not (File.Exists(field "output" value)) then
                                return error "invalid_response" "Poster file is unavailable"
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
                    let version = stamp path
                    let key = $"{pathKey path}|{size}|{version.Size}|{version.Modified.Ticks}"

                    let cached =
                        lock gate (fun () ->
                            match cache.TryGetValue key with
                            | true, (value, _) ->
                                cache[key] <- value, Environment.TickCount64
                                Some(value.DeepClone())
                            | _ -> None)

                    match cached with
                    | Some value when File.Exists(field "output" value) ->
                        value["cached"] <- flag true
                        return value
                    | _ ->
                        let budget = remaining ()

                        if budget = 0 then
                            return timeout ()
                        else
                            let job =
                                lock gate (fun () ->
                                    match pending.TryGetValue key with
                                    | true, running when running.Waiters > 0 ->
                                        running.Waiters <- running.Waiters + 1
                                        Some running
                                    | true, _ -> None
                                    | _ when pending.Count >= capacity -> None
                                    | _ ->
                                        let job = PosterJob(stop)
                                        job.Waiters <- 1
                                        pending[key] <- job
                                        launch key path size job
                                        Some job)

                            match job with
                            | None -> return error "busy" "All video poster helpers are occupied"
                            | Some job ->
                                try
                                    let! result = job.Reply.Task.WaitAsync(TimeSpan.FromMilliseconds(float budget), ct)
                                    return result.DeepClone()
                                finally
                                    // Callers sharing a render have independent deadlines.
                                    // Kill a stranded helper only when the last waiter leaves.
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

    interface IDisposable with
        member _.Dispose() =
            timer.Dispose()
            reap true
