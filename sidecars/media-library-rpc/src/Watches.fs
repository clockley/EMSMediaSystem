namespace Media

open System
open System.Collections.Concurrent
open System.Collections.Generic
open System.IO
open System.Threading
open System.Threading.Tasks
open System.Text.Json.Nodes

/// Use one native subscription per root. A queue listener filters recursive
/// events from a library watcher to the directory containing its targets.
type private NativeWatches() =
    let gate = obj ()

    let active =
        Dictionary<string * bool, FileSystemWatcher * ConcurrentDictionary<string, string -> string -> unit>>()

    let identities = ConcurrentDictionary<string * bool, int64>()
    // An OS watch follows the old directory when a new one takes its name.
    // Re-arm the shared subscription on the next poll or explicit scan.
    member _.Repair(path: string, recursive: bool) =
        let key = pathKey path, recursive
        let existing = lock gate (fun () -> active.TryGetValue key)

        match existing with
        | true, (watcher, _) ->
            try
                let identity = directoryId path

                lock watcher (fun () ->
                    if identities.GetValueOrDefault(key) <> identity then
                        watcher.EnableRaisingEvents <- false
                        watcher.EnableRaisingEvents <- true
                        identities[key] <- identity)
            with _ ->
                ()
        | _ -> ()

    member this.Subscribe (path: string) recursive (callback: string -> string -> unit) =
        let key, id = (pathKey path, recursive), uid ()

        let watcher, listeners =
            lock gate (fun () ->
                let entry =
                    match active.TryGetValue key with
                    | true, entry -> entry
                    | _ ->
                        let w = new FileSystemWatcher(InternalBufferSize = 32768)
                        let callbacks = ConcurrentDictionary<string, string -> string -> unit>()

                        let send file op =
                            for cb in callbacks.Values do
                                try
                                    cb file op
                                with e ->
                                    eprintfn "watch: %s" e.Message

                        w.Created.Add(fun e -> send e.FullPath "Create")
                        w.Changed.Add(fun e -> send e.FullPath "Write")
                        w.Deleted.Add(fun e -> send e.FullPath "Remove")

                        w.Renamed.Add(fun e ->
                            send e.OldFullPath "Rename"
                            send e.FullPath "Create")

                        w.Error.Add(fun _ ->
                            identities.TryRemove key |> ignore
                            send path "Overflow")

                        active[key] <- w, callbacks
                        w, callbacks

                (snd entry)[id] <- callback
                entry)

        let release () =
            let dispose =
                lock gate (fun () ->
                    if (listeners.TryRemove(id) |> fst) && listeners.IsEmpty then
                        identities.TryRemove key |> ignore
                        active.Remove key
                    else
                        false)

            if dispose then
                watcher.Dispose()

        try
            lock watcher (fun () ->
                if watcher.Path = "" then
                    watcher.Path <- path
                    identities[key] <- directoryId path

                if recursive then
                    watcher.IncludeSubdirectories <- true

                watcher.EnableRaisingEvents <- true)

            this.Repair(path, recursive)

            { new IDisposable with
                member _.Dispose() = release () }
        with _ ->
            release ()
            reraise ()

    interface IDisposable with
        member _.Dispose() =
            lock gate (fun () ->
                for w, _ in active.Values do
                    w.Dispose()

                active.Clear())

type private Subscription =
    { Id: string
      Path: string
      Recursive: bool
      Changed: string -> string -> unit
      mutable Binding: (string * bool * IDisposable) option
      mutable Removed: bool }

/// Keep logical listeners separate from the native roots. The outermost
/// recursive source covers any library and queue listeners below it.
type WatchHub() =
    let native = new NativeWatches()
    let gate = obj ()
    let listeners = Dictionary<string, Subscription>()
    let recursiveRoots = Dictionary<string, int>()
    let retryBindings = ConcurrentDictionary<string, Subscription>()

    let owner path recursive =
        let mutable dir = pathKey path
        let mutable result = dir, recursive

        while not (String.IsNullOrEmpty dir) do
            if recursiveRoots.ContainsKey dir then
                result <- dir, true

            dir <- Path.GetDirectoryName dir

        result

    let release (s: Subscription) =
        s.Binding |> Option.iter (fun (_, _, registration) -> registration.Dispose())
        s.Binding <- None

    let bind (s: Subscription) =
        // Starting a native watcher can touch a remote directory. Serialize
        // only changes to this listener while that happens.
        lock s (fun () ->
            if not s.Removed then
                let root, recursive = lock gate (fun () -> owner s.Path s.Recursive)

                match s.Binding with
                | Some(old, mode, _) when old = root && mode = recursive -> ()
                | _ ->
                    try
                        let next = native.Subscribe root recursive s.Changed
                        release s
                        s.Binding <- Some(root, recursive, next)
                    with e when s.Binding.IsSome ->
                        // A child may be offline when its parent is removed.
                        // Drop the recursive handle and retry on the next poll.
                        release s
                        retryBindings[s.Id] <- s
                        raise e

                retryBindings.TryRemove s.Id |> ignore)

    let descendants path =
        listeners.Values |> Seq.filter (fun s -> inside path s.Path) |> Seq.toArray

    let rebind targets =
        parallelMap
            4
            CancellationToken.None
            (fun s ->
                try
                    bind s
                with e ->
                    eprintfn "Watch reassignment: %s" e.Message)
            targets
        |> ignore

    member _.Repair path =
        if not retryBindings.IsEmpty then
            let key = pathKey path

            for s in retryBindings.Values do
                if s.Path = key then
                    try
                        bind s
                    with _ ->
                        ()

        let root, recursive = lock gate (fun () -> owner path false)
        native.Repair(root, recursive)

    member _.Subscribe path recursive callback =
        let key = pathKey path
        let id = uid ()

        let dispatch file op =
            if
                op = "Overflow"
                || (if recursive then
                        inside key (pathKey file)
                    else
                        pathKey (Path.GetDirectoryName file) = key)
            then
                callback file op

        let sub =
            { Id = id
              Path = key
              Recursive = recursive
              Changed = dispatch
              Binding = None
              Removed = false }
        // Establish coverage first. Publishing the root before it exists
        // could leave its children without native events if setup fails.
        bind sub

        let affected =
            lock gate (fun () ->
                listeners.Add(id, sub)

                if recursive then
                    recursiveRoots[key] <- recursiveRoots.GetValueOrDefault(key) + 1
                    descendants key
                else
                    [| sub |])

        rebind affected

        { new IDisposable with
            member _.Dispose() =
                let affected =
                    lock gate (fun () ->
                        if listeners.Remove id && recursive then
                            if recursiveRoots[key] = 1 then
                                recursiveRoots.Remove key |> ignore
                                descendants key
                            else
                                recursiveRoots[key] <- recursiveRoots[key] - 1
                                [||]
                        else
                            [||])
                // Install replacement watchers before removing the old one.
                rebind affected

                lock sub (fun () ->
                    sub.Removed <- true
                    retryBindings.TryRemove id |> ignore
                    release sub) }

    interface IDisposable with
        member _.Dispose() = (native :> IDisposable).Dispose()

module Watch =
    type Observation =
        { Size: int64
          Ms: int64
          Identity: string
          Digest: string }

    let private missing =
        { Size = -1L
          Ms = 0L
          Identity = ""
          Digest = "" }

    let private observe (s: Stamp) digest =
        { Size = s.Size
          Ms = s.Millis
          Identity = s.Identity
          Digest = digest }

    type Target =
        { Path: string
          Ids: string array
          Pin: string
          PinSize: int64 option
          PinTime: int64 option
          Conflicts: bool
          mutable Seen: Observation option
          mutable Active: CancellationTokenSource option }

    let ready () =
        objJ
            [ "ok", flag true
              "backend", str "FileSystemWatcher"
              "features",
              strings
                  [ "parent-directory-coalescing"
                    "debounce"
                    "stability-polling"
                    "stat-hash-retry"
                    "xxh3-64"
                    "polling-fallback" ] ]

    let optional key value =
        match get key value with
        | null -> None
        | v when v.GetValueKind() = System.Text.Json.JsonValueKind.Number ->
            let n = v.GetValue<double>()

            if not (Double.IsFinite n) || n >= float Int64.MaxValue || n < float Int64.MinValue then
                invalidArg key "Invalid metadata"

            Some(int64 n)
        | _ -> invalidArg key "Invalid metadata"

    let parse (args: J) =
        let first = at 0 args

        let items, options =
            match get "items" first, first, args with
            | (:? JsonArray as a), _, _ -> nodes a, get "options" first
            | _, (:? JsonArray as a), _ -> nodes a, null
            | _, _, null -> [||], null
            | _, _, (:? JsonArray as a) when a.Count = 0 || not (isNull (get "originalPath" first)) -> nodes a, null
            | _ -> invalidArg "items" "watch.set expects {items:[...]} or an item array"

        let targets =
            items
            |> Array.choose (fun i ->
                try
                    Some(canonical (field "originalPath" i), i)
                with _ ->
                    None)
            |> Array.groupBy (fst >> pathKey)
            |> Array.map (fun (_, group) ->
                let ids =
                    group
                    |> Array.map (snd >> field "queueItemId")
                    |> Array.filter ((<>) "")
                    |> Array.distinct

                let pins =
                    group
                    |> Array.map (fun (_, v) ->
                        (field "pinnedFileHash" v).Trim().ToLowerInvariant(),
                        optional "pinnedSizeBytes" v,
                        optional "pinnedMtimeMs" v)
                    |> Array.distinct

                let pin, size, ms = if pins.Length = 1 then pins[0] else "", None, None

                let baseline =
                    match size, ms with
                    | Some n, Some m ->
                        Some
                            { Size = n
                              Ms = m
                              Identity = ""
                              Digest = pin }
                    | _ -> None

                { Path = fst group[0]
                  Ids = ids
                  Pin = pin
                  PinSize = size
                  PinTime = ms
                  Conflicts = pins.Length > 1
                  Seen = baseline
                  Active = None })

        items.Length, targets, options

    let retry n delay (ct: CancellationToken) (fn: unit -> Task<'a>) =
        let rec loop attempt =
            task {
                try
                    return! fn ()
                with
                | :? FileNotFoundException
                | :? DirectoryNotFoundException -> return raise (FileNotFoundException())
                | :? OperationCanceledException -> return raise (OperationCanceledException(ct))
                | _ when attempt < n ->
                    do! Task.Delay(min 5000 (delay <<< min 8 attempt), ct)
                    return! loop (attempt + 1)
            }

        loop 0

    type Queue(hub: WatchHub, notify: string -> J -> unit, stop: CancellationToken) =
        let gate = obj ()
        let slots = new SemaphoreSlim(6)
        let mutable epoch = 0L
        let mutable generation = CancellationTokenSource.CreateLinkedTokenSource(stop)
        let mutable current = Dictionary<string, Target>()
        let mutable registrations: IDisposable array = [||]

        let mutable options: J = null

        let emit t via status extra =
            notify
                "watch.changed"
                (objJ (
                    [ "originalPath", str t.Path
                      "queueItemIds", strings t.Ids
                      "status", str status
                      "detectedBy", str via ]
                    @ extra
                ))

        let inspect (t: Target) opts (ct: CancellationToken) =
            task {
                let positive k d =
                    match integer k d opts with
                    | n when n > 0 -> min n 60000
                    | _ -> d

                let retries k = Math.Clamp(integer k 3 opts, 0, 10)

                let stat () =
                    retry (retries "statRetryCount") (positive "statRetryInitialDelayMs" 100) ct (fun () ->
                        Task.FromResult(stamp t.Path))

                let samples = positive "stabilitySamples" 3
                let mutable result = None
                let mutable pass = 0

                while result.IsNone && pass < 2 do
                    pass <- pass + 1
                    let mutable previous = None
                    let mutable stable, attempt = 0, 0

                    while stable < samples && attempt < positive "maxStabilityPolls" 20 do
                        if attempt > 0 then
                            do! Task.Delay(positive "stabilityIntervalMs" 500, ct)

                        let! value = stat ()
                        stable <- if previous = Some value then stable + 1 else 1
                        previous <- Some value
                        attempt <- attempt + 1

                    if stable < samples then
                        failwith "File did not become stable"

                    do! slots.WaitAsync(ct)

                    try
                        let! hash =
                            retry (retries "hashRetryCount") (positive "hashRetryInitialDelayMs" 150) ct (fun () ->
                                hashFile t.Path ct)

                        let! after = stat ()

                        if Some after = previous then
                            result <- Some(after, hash, samples)
                    finally
                        slots.Release() |> ignore

                return result |> Option.defaultWith (fun () -> failwith "File changed during hashing")
            }

        // Only the currently armed check can publish, including after a watch.set
        // that keeps the path but changes its queue IDs.
        let arm gen t via extras =
            lock gate (fun () ->
                if gen = epoch && not stop.IsCancellationRequested then
                    let wasActive = t.Active.IsSome
                    t.Active |> Option.iter (fun old -> old.Cancel())
                    let source = CancellationTokenSource.CreateLinkedTokenSource(generation.Token)
                    let ct, opts = source.Token, options
                    t.Active <- Some source

                    if not wasActive && via <> "resumed" then
                        emit t via "stabilizing" extras

                    let finish apply =
                        lock gate (fun () ->
                            if epoch = gen && t.Active = Some source && not ct.IsCancellationRequested then
                                t.Active <- None
                                apply ())

                    background (fun () ->
                        task {
                            use _owner = source

                            try
                                do! Task.Delay(Math.Clamp(integer "debounceMs" 300 opts, 1, 60000), ct)
                                let! after, digest, samples = inspect t opts ct

                                finish (fun () ->
                                    let observed = observe after digest

                                    // Repeated observations of the same replacement
                                    // still differ from the revision the cue uses.
                                    let matched =
                                        not t.Conflicts
                                        && (t.Pin = "" || t.Pin = digest)
                                        && (match t.Seen with
                                            | Some old ->
                                                old.Size = observed.Size
                                                && old.Ms = observed.Ms
                                                && old.Digest = digest
                                            | None -> t.Pin = digest && Option.forall ((=) after.Size) t.PinSize)

                                    t.Seen <- Some observed

                                    if matched && t.Pin <> "" then
                                        emit t via "unchanged" [ "matchesPinned", flag true ]
                                    elif matched then
                                        emit t via "unchanged" []
                                    else
                                        emit
                                            t
                                            via
                                            "ready"
                                            [ "fileHash", str digest
                                              "fileHashAlg", str "xxh3-64"
                                              "sizeBytes", big after.Size
                                              "mtimeMs", big after.Millis
                                              "modifiedTime", str after.Iso
                                              "stableSamples", num samples ])
                            with
                            | :? OperationCanceledException -> ()
                            | :? FileNotFoundException
                            | :? DirectoryNotFoundException ->
                                finish (fun () ->
                                    t.Seen <- Some missing
                                    emit t via "missing" [ "errorReason", str "missing" ])
                            | e -> finish (fun () -> emit t via "error" [ "errorReason", str e.Message ])
                        }))

        let poll gen (targets: Target array) (interval: int) (ct: CancellationToken) recover =
            background (fun () ->
                task {
                    let directories =
                        targets |> Array.map (fun t -> Path.GetDirectoryName t.Path) |> Array.distinct

                    while not ct.IsCancellationRequested do
                        recover ()
                        parallelMap 4 ct hub.Repair directories |> ignore

                        parallelMap
                            4
                            ct
                            (fun t ->
                                let sample =
                                    try
                                        Some(observe (stamp t.Path) "")
                                    with
                                    | :? FileNotFoundException
                                    | :? DirectoryNotFoundException -> Some missing
                                    | _ -> None

                                lock gate (fun () ->
                                    if gen = epoch && t.Active.IsNone then
                                        match t.Seen, sample with
                                        | Some old, Some value when
                                            old.Size = value.Size
                                            && old.Ms = value.Ms
                                            && (old.Identity = "" || old.Identity = value.Identity)
                                            ->
                                            if old.Identity = "" && value.Identity <> "" then
                                                t.Seen <- Some { old with Identity = value.Identity }
                                        | None, Some value when
                                            value.Size >= 0L
                                            && t.Pin = ""
                                            && Option.forall ((=) value.Size) t.PinSize
                                            && Option.forall ((=) value.Ms) t.PinTime
                                            ->
                                            t.Seen <- Some value
                                        | _ -> arm gen t "poll" []))
                            targets
                        |> ignore

                        do! Task.Delay(interval, ct)
                })

        member _.Set args clear (ct: CancellationToken) =
            let count, targets, opts = if clear then 0, [||], options else parse args
            let interval = max 0 (integer "pollIntervalMs" 0 opts)
            let next = epoch + 1L
            // Incoming listeners can fire while the other directories are
            // still being installed. Remember those paths until publication.
            let mutable installing = true
            let dirty = HashSet<string>()
            let errors = ConcurrentQueue<J>()

            let subscribe reportError (dir: string, group: Target array) =
                try
                    Some(
                        hub.Subscribe dir false (fun path op ->
                            let key = pathKey path

                            if op = "Overflow" || pathKey (Path.GetDirectoryName path) = pathKey dir then
                                let name = Path.GetFileName key

                                for t in group do
                                    let target = Path.GetFileName(pathKey t.Path)

                                    if
                                        op = "Overflow"
                                        || name = target
                                        || (op <> "Write"
                                            && ((name.StartsWith("~$") && name.EndsWith(target))
                                                || name = target + "~"
                                                || Path.GetFileNameWithoutExtension(name) = Path
                                                    .GetFileNameWithoutExtension(target)))
                                    then
                                        lock gate (fun () ->
                                            if installing then
                                                dirty.Add t.Path |> ignore
                                            else
                                                arm next t "fsnotify" [ "eventPath", str path; "op", str op ]))
                    )
                with e ->
                    if reportError then
                        let err = objJ [ "dir", str dir; "error", str e.Message ]
                        errors.Enqueue(err.DeepClone())
                        notify "watch.error" err

                    None

            let groups =
                targets |> Array.groupBy (fun t -> pathKey (Path.GetDirectoryName t.Path))

            let initial = groups |> parallelMap 4 stop (subscribe true)
            let subs = initial |> Array.choose id
            // A queue may open before a removable drive has been mounted.
            // Restore native events on a later poll without leaking an old generation.
            let mutable missing =
                Array.zip groups initial
                |> Array.choose (fun (g, r) -> if r.IsNone then Some g else None)

            let recover () =
                if missing.Length > 0 then
                    let results = parallelMap 4 stop (subscribe false) missing
                    let added = Array.choose id results

                    let keep =
                        lock gate (fun () ->
                            if epoch <> next then
                                false
                            else
                                registrations <- Array.append registrations added
                                true)

                    if not keep then
                        for sub in added do
                            sub.Dispose()

                    missing <-
                        Array.zip missing results
                        |> Array.choose (fun (g, r) -> if r.IsNone then Some g else None)

            if ct.IsCancellationRequested then
                for sub in subs do
                    sub.Dispose()

                ct.ThrowIfCancellationRequested()

            let old =
                lock gate (fun () ->
                    let old = registrations
                    installing <- false
                    epoch <- next
                    generation.Cancel()
                    generation.Dispose()
                    generation <- CancellationTokenSource.CreateLinkedTokenSource(stop)
                    options <- opts
                    registrations <- subs
                    let previous = current
                    current <- Dictionary()

                    for t in targets do
                        let key = pathKey t.Path
                        current[key] <- t

                        let pending, samePins =
                            match previous.TryGetValue key with
                            | true, old ->
                                let same =
                                    not (old.Conflicts || t.Conflicts)
                                    && old.Ids = t.Ids
                                    && old.Pin = t.Pin
                                    && old.PinSize = t.PinSize
                                    && old.PinTime = t.PinTime

                                if same && old.Seen.IsSome then
                                    t.Seen <- old.Seen

                                old.Active.IsSome, same
                            | _ -> false, false

                        // With conflicting pins send the observed digest so
                        // the client can compare each queue item separately.
                        if dirty.Contains t.Path then
                            arm next t "fsnotify" []
                        elif pending || t.Conflicts || (not samePins && t.Pin <> "") then
                            arm next t "resumed" []

                    dirty.Clear()

                    if interval > 0 && targets.Length > 0 then
                        poll next targets interval generation.Token recover

                    old)

            for registration in old do
                registration.Dispose()

            objJ
                [ "watchedItems", num count
                  "watchedFiles", num targets.Length
                  "watchedDirectories", num subs.Length
                  "pollIntervalMs", num interval
                  "failedDirectories", arrayJ errors ]
