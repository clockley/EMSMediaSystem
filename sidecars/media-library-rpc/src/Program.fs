module Media.Program

open System
open System.Collections.Generic
open System.IO
open System.Text
open System.Text.Json
open System.Text.Json.Nodes
open System.Threading
open System.Threading.Channels
open System.Threading.Tasks
open Store

type Service(notify, stop: CancellationToken) =
    let hub = new WatchHub()
    let queue = Watch.Queue(hub, notify, stop)
    let posters = new Posters(stop)
    let initialize = new SemaphoreSlim(1)
    let mutable library: (Database * Library) option = None

    member _.Dispatch methodName args requestId (ct: CancellationToken) =
        task {
            let first = at 0 args

            let id =
                match first with
                | :? JsonValue -> text first
                | _ -> ""

            match methodName with
            | "watch.clear"
            | "watch.set" -> return queue.Set args (methodName = "watch.clear") ct
            | "hash.file" ->
                let file = canonical (field "filePath" first)
                let info = stamp file
                let! digest = hashVersion file info ct
                if field "includeMetadata" first = "true" then
                    return objJ (MediaChecks.metadata info @ MediaChecks.hashFields digest @ [ "mtimeMs", JsonValue.Create(info.MtimeMs) ])
                else
                    return str digest
            | "media.pathsExist" -> return MediaChecks.pathsExist first ct
            | "media.baselines" -> return! MediaChecks.baselines first ct
            | "media.preflight" -> return! MediaChecks.preflight first ct
            | "staging.probe" -> return! Staging.probe first ct
            | "staging.stat" -> return! StagingIndex.withRegistration Staging.stat first ct
            | "staging.ensure" -> return! StagingIndex.withRegistration (Staging.ensure first) first ct
            | "staging.delete" -> return StagingIndex.delete first ct
            | "staging.register" -> return StagingIndex.register first ct
            | "staging.reconcile" -> return! StagingIndex.reconcile first ct
            | "staging.releaseUnsaved" -> return! StagingIndex.releaseUnsaved first ct
            | "staging.projectPaths" -> return StagingIndex.projectPaths first ct
            | "staging.maintain" -> return StagingIndex.maintain first ct
            | "media.relink" ->
                let report = field "reportProgress" first = "true"
                let gate = obj ()
                let mutable last = -1
                let progress count =
                    if report then
                        lock gate (fun () ->
                            if count > last && not ct.IsCancellationRequested then
                                last <- count
                                notify "media.relink.progress" (objJ [ "id", str requestId; "scannedFiles", num count ]))

                return! Relink.find (Volatile.Read(&library) |> Option.map snd) first progress ct
            | "poster.generate" ->
                return!
                    posters.Generate (field "path" first) (Thumbnails.size first) (asInt64 (get "deadlineMs" first)) ct
            | "library.ready" ->
                do! initialize.WaitAsync(ct)

                try
                    match Volatile.Read(&library) with
                    | Some(db, _) -> return db.Read snapshot
                    | None ->
                        let db =
                            Database(
                                canonical (field "databasePath" first),
                                canonical (field "thumbnailCachePath" first),
                                notify
                            )

                        let! result = db.Initialize ct
                        let service = Library(db, hub, stop)
                        Volatile.Write(&library, Some(db, service))
                        service.Start()
                        return result
                finally
                    initialize.Release() |> ignore
            | _ ->
                let db, service =
                    Volatile.Read(&library)
                    |> Option.defaultWith (fun () -> failwith "Media library is not initialized")

                match methodName with
                | "library.snapshot" -> return db.Read snapshot
                | "library.changes" -> return db.Read(fun d -> changes d (asInt64 first))
                | "library.query" -> return db.Read(fun d -> query d first)
                | "library.item.get" -> return db.Read(fun d -> item d id)
                | "library.folders.list" -> return db.Read(fun d -> folders d id (text (at 1 args)))
                | "library.source.add" -> return! service.AddSource(id, ct)
                | "library.source.remove" -> return! service.RemoveSource(id, ct)
                | "library.source.rescan" when id = "" -> return! service.Refresh ct
                | "library.source.rescan" -> return! service.Scan(id, ct)
                | "library.items.add"
                | "library.drop.add" -> return! service.AddPaths(first, (methodName = "library.drop.add"), ct)
                | "library.items.removeMissing"
                | "library.items.removeAdded" ->
                    return!
                        db.Write
                            (Index.removeItems
                                (nodes first |> Array.map text)
                                (methodName = "library.items.removeMissing"))
                            ct
                | "library.activity.record" -> return! service.Activity(first, ct)
                | "library.thumbnail" -> return! Thumbnails.generate db posters first ct
                | _ -> return raise (MissingMethodException methodName)
        }

    member _.StopPosters() = posters.Stop()

    interface IDisposable with
        member _.Dispose() =
            (posters :> IDisposable).Dispose()
            (hub :> IDisposable).Dispose()

/// A bounded number of requests can wait asynchronously in each class.
/// Admission never waits on a worker, and a slow class cannot fill another.
type Lane(concurrency: int, backlog: int, seconds: int) =
    let admission = new SemaphoreSlim(concurrency + backlog)
    let slots = new SemaphoreSlim(concurrency)
    // Count distinct media requests against admission. A popular clip can
    // have many callers with different deadlines, but holds only one permit.
    let groups = Dictionary<string, int>()

    member _.TryEnter key =
        match key with
        | None -> admission.Wait(0)
        | Some name ->
            lock groups (fun () ->
                match groups.TryGetValue name with
                | true, count when count >= 128 -> false
                | true, count ->
                    groups[name] <- count + 1
                    true
                | _ when admission.Wait(0) ->
                    groups[name] <- 1
                    true
                | _ -> false)

    member _.Seconds = seconds

    member _.Run(key, previous: Task, work: unit -> Task<J>, ct: CancellationToken) =
        task {
            try
                do! previous
                do! slots.WaitAsync(ct)

                match key with
                | Some _ ->
                    // Only limit the initial metadata lookup. Poster rendering
                    // and image decoding have their own worker limits, so waiting
                    // on either must leave room for another cache lookup.
                    let operation =
                        try
                            ct.ThrowIfCancellationRequested()
                            work ()
                        finally
                            slots.Release() |> ignore

                    return! operation
                | None ->
                    try
                        ct.ThrowIfCancellationRequested()
                        return! work ()
                    finally
                        slots.Release() |> ignore
            finally
                match key with
                | None -> admission.Release() |> ignore
                | Some name ->
                    lock groups (fun () ->
                        if groups[name] = 1 then
                            groups.Remove name |> ignore
                            admission.Release() |> ignore
                        else
                            groups[name] <- groups[name] - 1)
        }

[<EntryPoint>]
let main _ =
    let workers, io = ThreadPool.GetMinThreads()
    ThreadPool.SetMinThreads(max 32 workers, io) |> ignore
    use shutdown = new CancellationTokenSource()

    let output =
        Channel.CreateUnbounded<J>(UnboundedChannelOptions(SingleReader = true))

    let highWater = 4096
    let mutable buffered = 0
    use drained = new AutoResetEvent(false)

    let send message =
        Interlocked.Increment(&buffered) |> ignore
        output.Writer.TryWrite message |> ignore

    let notify name data =
        send (objJ [ "jsonrpc", str "2.0"; "method", str name; "params", data ])

    let respond id field value =
        send (objJ [ "jsonrpc", str "2.0"; "id", id; field, value ])

    let reply id field value =
        if not (isNull id) then
            respond id field value

    let invalid code msg =
        respond null "error" (objJ [ "code", num code; "message", str msg ])

    let fail id code msg =
        reply id "error" (objJ [ "code", num code; "message", str msg ])

    let writer =
        task {
            use stream =
                new StreamWriter(Console.OpenStandardOutput(), UTF8Encoding(false), 65536)

            try
                let mutable running = true

                while running do
                    let! available = output.Reader.WaitToReadAsync()
                    running <- available
                    let mutable value = null

                    let mutable batch = 0

                    while batch < 128 && output.Reader.TryRead(&value) do
                        if Interlocked.Decrement(&buffered) = highWater - 1 then
                            drained.Set() |> ignore

                        do! stream.WriteLineAsync(value.ToJsonString())
                        batch <- batch + 1

                    do! stream.FlushAsync()
            with _ ->
                Environment.Exit(1)
        }

    use service = new Service(notify, shutdown.Token)
    use outstanding = new CountdownEvent(1)
    let hashes, images, posters = Lane(6, 128, 590), Lane(16, 64, 18), Lane(32, 0, 16)
    let checks, relinks = Lane(2, 32, 590), Lane(2, 8, 590)
    let paths, staging = Lane(4, 32, 110), Lane(1, 64, 590)
    let activeRelinks = Dictionary<string, unit -> unit>()
    let reads, mutations, scans = Lane(12, 256, 30), Lane(5, 128, 110), Lane(8, 64, 110)
    let watches, control = Lane(1, 64, 9), Lane(4, 32, 10)
    let mutable watchOrder = Task.CompletedTask
    let mutable stagingOrder = Task.CompletedTask

    let accept (frame: J) =
        let methodName = field "method" frame
        let args = get "params" frame

        let id =
            match get "id" frame with
            | null -> null
            | i -> i.DeepClone()

        let lane =
            match methodName with
            | "watch.set"
            | "watch.clear" -> watches
            | "library.ready" -> control
            | "hash.file" -> hashes
            | "media.pathsExist" -> paths
            | name when name.StartsWith("staging.", StringComparison.Ordinal) -> staging
            | "media.baselines"
            | "media.preflight" -> checks
            | "media.relink" -> relinks
            | "poster.generate" -> posters
            | "library.thumbnail" -> images
            | "library.query"
            | "library.changes"
            | "library.snapshot"
            | "library.item.get"
            | "library.folders.list" -> reads
            | "library.source.rescan" -> scans
            | _ -> mutations

        let group =
            match methodName with
            | "poster.generate" -> Some(pathKey (field "path" (at 0 args)))
            | "library.thumbnail" -> Some(field "itemId" (at 0 args))
            | _ -> None

        if String.IsNullOrWhiteSpace methodName then
            invalid -32600 "Invalid request"
        elif methodName = "$/cancelRequest" then
            lock activeRelinks (fun () ->
                match activeRelinks.TryGetValue(field "id" args) with
                | true, cancel -> cancel ()
                | _ -> ())
        elif methodName = "watch.ready" then
            // Static capabilities need no disk access or worker slot.
            reply id "result" (Watch.ready ())
        elif not (lane.TryEnter group) then
            if lane = posters then
                reply id "result" (error "busy" "Too many poster requests")
            else
                fail id -32001 "Media service busy"
        else
            // Preserve arrival order even if Task.Run schedules a later lookup
            // before an earlier delete from a retiring project worker.
            let previous =
                if lane = watches then watchOrder
                elif lane = staging then stagingOrder
                else Task.CompletedTask
            let deadline = CancellationTokenSource.CreateLinkedTokenSource(shutdown.Token)
            deadline.CancelAfter(lane.Seconds * 1000)
            let ct = deadline.Token
            let requestId = text id
            let mutable cancelled = false
            // Register before scheduling so cancellation also reaches queued scans.
            if lane = relinks then
                let cancel () =
                    Volatile.Write(&cancelled, true)
                    deadline.CancelAsync() |> ignore

                lock activeRelinks (fun () -> activeRelinks[requestId] <- cancel)
            outstanding.AddCount()

            let running =
                Task.Run<J>(
                    Func<Task<J>>(fun () ->
                        lane.Run(group, previous, (fun () -> service.Dispatch methodName args requestId ct), ct))
                )

            let settled =
                running.ContinueWith(
                    Action<Task<J>>(fun t ->
                        if t.IsFaulted then
                            t.Exception |> ignore

                        if lane = relinks then
                            lock activeRelinks (fun () -> activeRelinks.Remove requestId |> ignore)
                        deadline.Dispose())
                )

            if lane = watches then watchOrder <- settled
            elif lane = staging then stagingOrder <- settled

            task {
                try
                    try
                        let! value = running.WaitAsync(ct)
                        reply id "result" value
                    with
                    | :? OperationCanceledException when Volatile.Read(&cancelled) -> fail id -32800 "Relink cancelled"
                    | :? OperationCanceledException -> fail id -32002 "Media request timed out"
                    | :? MissingMethodException -> fail id -32601 "Method not found"
                    | :? ArgumentException as e -> fail id -32602 e.Message
                    | e -> fail id -32000 (e.GetBaseException().Message)
                finally
                    outstanding.Signal() |> ignore
            }
            |> ignore

    use input = new StreamReader(Console.OpenStandardInput(), UTF8Encoding(false))
    let mutable line = input.ReadLine()

    while not (isNull line) do
        // A full stdout pipe applies backpressure only to new input. Running
        // jobs can always post replies and release their resources. Exit if
        // the parent has stopped draining the pipe altogether.
        while Volatile.Read(&buffered) >= highWater do
            if not (drained.WaitOne(15000)) then
                Environment.Exit(1)

        if not (String.IsNullOrWhiteSpace line) then
            try
                accept (JsonNode.Parse line)
            with
            | :? JsonException -> invalid -32700 "Parse error"
            | e -> invalid -32600 e.Message

        line <- input.ReadLine()

    // Start terminating helper trees immediately on EOF, while other
    // outstanding requests still have their grace period to flush.
    let helpers = service.StopPosters()
    outstanding.Signal() |> ignore
    outstanding.Wait(1000) |> ignore
    helpers.Wait(500) |> ignore
    shutdown.Cancel()
    output.Writer.TryComplete() |> ignore
    writer.Wait(1000) |> ignore
    0
