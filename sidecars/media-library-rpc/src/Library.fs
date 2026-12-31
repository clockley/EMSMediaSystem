namespace Media

open System
open System.Collections.Generic
open System.Collections.Concurrent
open System.IO
open System.Threading
open System.Threading.Tasks
open Store

module Index =
    let relinkSkipDirs = set [ ".git"; "node_modules"; "derived"; "dist"; "build"; ".cache"; ".config" ]

    type Coverage =
        { Root: string
          Directories: (string * DateTime) array }

    type File =
        { Path: string
          Key: string
          Provider: string
          Parent: string
          Name: string
          Kind: string
          Mime: string
          Info: Stamp }

    let describe (root: string) (path: string) =
        let kind, mime =
            classify path
            |> Option.defaultWith (fun () -> invalidArg "path" "Unsupported media type")

        let relative =
            if root = "" then
                path
            else
                Path.GetRelativePath(root, path).Replace(Path.DirectorySeparatorChar, '/')

        let parent =
            if root = "" || not (relative.Contains '/') then
                ""
            else
                relative.Substring(0, relative.LastIndexOf '/')

        { Path = path
          Key = pathKey path
          Provider = relative
          Parent = parent
          Name = Path.GetFileName path
          Kind = kind
          Mime = mime
          Info = stamp path }

    // The filesystem phase holds neither a SQLite transaction nor a global
    // lock. Walk sibling directories concurrently and bound the metadata work.
    let walk root excluded (ct: CancellationToken) =
        let files = ConcurrentQueue<string>()
        let directories = ConcurrentQueue<string * DateTime>()
        let mutable issue = ""

        let problem msg =
            Interlocked.CompareExchange(&issue, msg, "") |> ignore

        let mutable total = 0
        let mutable dirs = [| root |]
        let mutable depth = 0

        while dirs.Length > 0 && depth <= 64 && total <= 100000 do
            let next = ConcurrentQueue<string>()

            parallelMap
                4
                ct
                (fun dir ->
                    try
                        // Record before enumeration. A later change to the directory
                        // invalidates this scan for finding duplicate relink candidates.
                        directories.Enqueue(dir, Directory.GetLastWriteTimeUtc dir)
                        use entries = Directory.EnumerateFileSystemEntries(dir).GetEnumerator()

                        while total <= 100000 && entries.MoveNext() do
                            ct.ThrowIfCancellationRequested()
                            let path = entries.Current

                            let name = Path.GetFileName path
                            if name.StartsWith(".") || Set.contains (pathKey path) excluded then
                                // Relink also searches hidden folders the library skips.
                                if not (relinkSkipDirs.Contains name) && Directory.Exists path then
                                    directories.Enqueue(path, DateTime.MinValue)
                            else
                                try
                                    let attrs = System.IO.File.GetAttributes path

                                    if not (attrs.HasFlag FileAttributes.ReparsePoint) then
                                        if attrs.HasFlag FileAttributes.Directory then
                                            next.Enqueue path
                                        elif (classify path).IsSome then
                                            if Interlocked.Increment(&total) <= 100000 then
                                                files.Enqueue path
                                            else
                                                problem "Source exceeds 100000 files"
                                with e ->
                                    problem e.Message
                    with
                    | :? OperationCanceledException -> reraise ()
                    | e -> problem e.Message)
                dirs
            |> ignore

            dirs <- next.ToArray()
            depth <- depth + 1

        if dirs.Length > 0 then
            problem "Source exceeds scan limits"

        let found =
            files.ToArray()
            |> parallelMap 6 ct (fun path ->
                try
                    Some(describe root path)
                with
                | :? FileNotFoundException
                | :? DirectoryNotFoundException -> None
                | e ->
                    problem e.Message
                    None)
            |> Array.choose id

        let coverage =
            if issue = "" then Some { Root = root; Directories = directories.ToArray() }
            else None

        found, issue, coverage

    let upsert (w: Write) sourceId transient id (file: File) =
        let name = Path.GetFileNameWithoutExtension file.Name

        exec
            w.Db
            """INSERT INTO items(id,source_id,provider_item_id,parent_id,kind,display_name,file_name,mime_type,
          size_bytes,modified_at,content_identity,availability,local_path,path_key,transient)
          VALUES($0,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'available',$11,$12,$13)
          ON CONFLICT(source_id,path_key) DO UPDATE SET provider_item_id=excluded.provider_item_id,parent_id=excluded.parent_id,
          kind=excluded.kind,display_name=excluded.display_name,file_name=excluded.file_name,mime_type=excluded.mime_type,
          size_bytes=excluded.size_bytes,modified_at=excluded.modified_at,content_identity=excluded.content_identity,
          availability='available',local_path=excluded.local_path,transient=excluded.transient"""
            [ id
              sourceId
              file.Provider
              file.Parent
              file.Kind
              name
              file.Name
              file.Mime
              file.Info.Size
              file.Info.Iso
              file.Info.Identity
              file.Path
              file.Key
              transient ]

        exec
            w.Db
            "INSERT INTO items_fts(item_id,display_name,file_name,parent_id) VALUES($0,$1,$2,$3)"
            [ id; name; file.Name; file.Parent ]

    let putFile w sourceId transient (file: File) =
        let db = (w: Write).Db

        let previous =
            lookup db "SELECT id FROM items WHERE source_id=$0 AND path_key=$1" [ sourceId; file.Key ]

        let id = if previous = "" then uid () else previous

        if previous <> "" then
            exec db "DELETE FROM items_fts WHERE item_id=$0" [ id ]
            w.Invalidate "item_id=$0 AND source_fingerprint<>$1" [ id; file.Info.Identity ]

        upsert w sourceId transient id file
        id

    let addFiles files (w: Write) =
        let added = ResizeArray<J>()
        let mutable problem = "No supported files"

        for file in files do
            exec w.Db "SAVEPOINT add_file" []
            let start = w.Obsolete.Count

            try
                if
                    count w.Db "SELECT count(*) FROM items WHERE source_id='recent' AND path_key=$0" [ file.Key ] > 0L
                then
                    w.Delete "source_id='recent' AND path_key=$0" [ file.Key ]

                let id = putFile w "added-files" 0 file
                let value = item w.Db id
                exec w.Db "RELEASE add_file" []
                added.Add value
            with e ->
                exec w.Db "ROLLBACK TO add_file; RELEASE add_file" []
                w.Obsolete.RemoveRange(start, w.Obsolete.Count - start)
                problem <- e.Message

        if added.Count = 0 then
            failwith ("no files were added: " + problem)

        w.Recount "added-files"
        w.Change "items-added" (added |> Seq.map (field "id"))
        arrayJ added

    let removeItems (ids: string array) missing (w: Write) =
        let removed = ResizeArray<string>()
        let sources = HashSet<string>()

        let condition =
            if missing then
                "availability='missing'"
            else
                "source_id='added-files'"

        for id in ids do
            let src =
                lookup w.Db ("SELECT source_id FROM items WHERE id=$0 AND " + condition) [ id ]

            if src <> "" then
                w.Delete "id=$0" [ id ]
                sources.Add src |> ignore
                removed.Add id

        for src in sources do
            w.Recount src

        if removed.Count > 0 then
            w.Change "items-removed" removed

        num removed.Count

    let activity input path file (w: Write) =
        let src = field "sourceId" input
        let requested = field "itemId" input

        let id =
            if requested <> "" then
                requested
            else
                let found =
                    lookup
                        w.Db
                        """SELECT id FROM items WHERE transient=0 AND path_key=$0 AND ($1='' OR source_id=$1)
                        ORDER BY source_id!='added-files',source_id,id LIMIT 1"""
                        [ pathKey path; src ]

                match found, file with
                | "", Some f -> putFile w "recent" 1 f
                | _ -> found

        if id = "" || count w.Db "SELECT COUNT(*) FROM items WHERE id=$0" [ id ] = 0L then
            null
        else
            let action =
                match field "actionKind" input with
                | "scheduled"
                | "applied" as v -> v
                | _ -> "previewed"

            let retention =
                if field "retentionState" input = "kept" then
                    "kept"
                else
                    "transient"

            let time = now ()

            exec
                w.Db
                """INSERT OR REPLACE INTO recent_activity(item_id,action_kind,project_id,last_used_at,retention_state)
                         VALUES($0,$1,$2,$3,$4)"""
                [ id; action; field "projectId" input; time; retention ]

            exec
                w.Db
                "DELETE FROM recent_activity WHERE item_id IN (SELECT item_id FROM recent_activity ORDER BY last_used_at DESC LIMIT -1 OFFSET 500)"
                []

            let expired = "transient=1 AND id NOT IN (SELECT item_id FROM recent_activity)"

            if count w.Db ("SELECT COUNT(*) FROM items WHERE " + expired) [] > 0L then
                w.Delete expired []

            w.Change "recent-changed" [ id ]
            objJ [ "itemId", str id; "lastUsedAt", str time ]

    let refreshAdded (db: Database) ct =
        let files =
            db.Read(fun d ->
                rows
                    d
                    "SELECT id,local_path,content_identity,availability FROM items WHERE source_id='added-files'"
                    []
                    (fun r -> r.GetString 0, r.GetString 1, r.GetString 2, r.GetString 3))

        let mutable issue = ""

        let updates =
            parallelMap
                6
                ct
                (fun (id, path, identity, status) ->
                    try
                        let info = stamp path

                        if info.Identity = identity && status = "available" then
                            None
                        else
                            Some(id, identity, status, Some info)
                    with
                    | :? FileNotFoundException
                    | :? DirectoryNotFoundException ->
                        if status = "missing" then
                            None
                        else
                            Some(id, identity, status, None)
                    | :? IOException as e ->
                        Interlocked.CompareExchange(&issue, e.Message, "") |> ignore
                        None
                    | :? UnauthorizedAccessException as e ->
                        Interlocked.CompareExchange(&issue, e.Message, "") |> ignore
                        None)
                files
            |> Array.choose id

        // An unreadable entry retains its previous availability and thumbnail.
        // Publish the rest, guarding against a newer add during the file walk.
        db.Write
            (fun w ->
                let ids = ResizeArray<string>()

                for id, identity, status, info in updates do
                    let sql = " WHERE id=$0 AND content_identity=$1 AND availability=$2"

                    match info with
                    | None -> exec w.Db ("UPDATE items SET availability='missing'" + sql) [ id; identity; status ]
                    | Some v ->
                        exec
                            w.Db
                            ("UPDATE items SET availability='available',size_bytes=$3,modified_at=$4,content_identity=$5"
                             + sql)
                            [ id; identity; status; v.Size; v.Iso; v.Identity ]

                    if count w.Db "SELECT changes()" [] > 0L then
                        ids.Add id
                        w.Invalidate "item_id=$0" [ id ]

                let status, kind =
                    if issue = "" then
                        "ready", "source-scanned"
                    else
                        "error", "source-scan-incomplete"

                let previous = lookup w.Db "SELECT status FROM sources WHERE id='added-files'" []
                w.Recount "added-files"
                exec w.Db "UPDATE sources SET status=$0,error=$1 WHERE id='added-files'" [ status; issue ]

                if ids.Count > 0 || previous <> status then
                    w.Change kind (Seq.append [ "added-files" ] ids)

                source w.Db "added-files")
            ct

    let publishScan sourceId (found: File array) issue (ct: CancellationToken) (w: Write) =
        source w.Db sourceId |> ignore
        let existing = Dictionary<string, string * string * string * string>()

        for key, id, mtime, identity, status in
            rows
                w.Db
                "SELECT path_key,id,modified_at,content_identity,availability FROM items WHERE source_id=$0"
                [ sourceId ]
                (fun r -> r.GetString 0, r.GetString 1, r.GetString 2, r.GetString 3, r.GetString 4) do
            existing[key] <- id, mtime, identity, status

        let changed = ResizeArray<string * File>()
        let seen = HashSet<string>()

        for f in found do
            if seen.Add f.Key then
                match existing.TryGetValue f.Key with
                | true, (_, iso, identity, "available") when iso = f.Info.Iso && identity = f.Info.Identity -> ()
                | true, (id, _, _, _) -> changed.Add(id, f)
                | _ -> changed.Add(uid (), f)
        // Batch FTS removal. Scanning the virtual table once per file makes a
        // large refresh quadratic and holds up unrelated SQLite writers.
        exec w.Db "CREATE TEMP TABLE IF NOT EXISTS dirty(id TEXT PRIMARY KEY,missing INTEGER); DELETE FROM dirty" []

        for id, _ in changed do
            exec w.Db "INSERT INTO dirty VALUES($0,0)" [ id ]

        if issue = "" then
            for KeyValue(key, (id, _, _, status)) in existing do
                if not (seen.Contains key) && status <> "missing" then
                    exec w.Db "INSERT INTO dirty VALUES($0,1)" [ id ]

        let ids = rows w.Db "SELECT id FROM dirty" [] (fun r -> r.GetString 0)

        if ids.Length > 0 then
            w.Invalidate "item_id IN (SELECT id FROM dirty)" []
            exec w.Db "UPDATE items SET availability='missing' WHERE id IN (SELECT id FROM dirty WHERE missing=1)" []
            exec w.Db "DELETE FROM items_fts WHERE item_id IN (SELECT id FROM dirty WHERE missing=0)" []

            for id, f in changed do
                ct.ThrowIfCancellationRequested()
                upsert w sourceId 0 id f

        let status, kind =
            if issue = "" then
                "ready", "source-scanned"
            else
                "error", "source-scan-incomplete"

        w.Recount sourceId
        exec w.Db "UPDATE sources SET status=$1,error=$2 WHERE id=$0" [ sourceId; status; issue ]
        w.Change kind (Seq.append [ sourceId ] ids)
        source w.Db sourceId

type private ScanState() =
    member val Pending: Task<J> option = None with get, set
    member val Sequence = 0L with get, set
    member val Coverage: Index.Coverage option = None with get, set
    member val Serial = new SemaphoreSlim(1, 1)
    member val Watch: IDisposable option = None with get, set
    member val Timer: Timer option = None with get, set
    member val Removed = false with get, set

    member this.Stop() =
        lock this (fun () ->
            this.Removed <- true
            this.Timer |> Option.iter (fun t -> t.Dispose())
            this.Watch |> Option.iter (fun w -> w.Dispose()))

type Library(db: Database, hub: WatchHub, stop: CancellationToken) as this =
    let scans = ConcurrentDictionary<string, ScanState>()
    let scanSlots = new SemaphoreSlim(4)

    let excluded =
        [ Path.GetDirectoryName db.Path; db.Cache ] |> List.map pathKey |> Set.ofList

    let state id =
        scans.GetOrAdd(id, fun _ -> ScanState())

    let removeState id =
        match scans.TryRemove(id: string) with
        | true, s -> s.Stop()
        | _ -> ()

    let rescan id =
        background (fun () -> this.Scan(id, stop))

    let listen (s: ScanState) root id =
        let changed path op =
            if
                op = "Overflow"
                || not (excluded |> Seq.exists (fun dir -> inside dir (pathKey path)))
            then
                lock s (fun () ->
                    if not s.Removed then
                        s.Sequence <- s.Sequence + 1L
                        s.Coverage <- None

                        match s.Timer with
                        | Some timer -> timer.Change(350, -1) |> ignore
                        | None -> s.Timer <- Some(new Timer((fun _ -> rescan id), null, 350, -1)))

        if lock s (fun () -> s.Watch.IsNone && not s.Removed) then
            try
                let registration = hub.Subscribe root true changed

                lock s (fun () ->
                    if s.Removed then
                        registration.Dispose()
                    else
                        s.Watch <- Some registration)
            with e ->
                eprintfn "Library watcher: %s" e.Message
        else
            hub.Repair root

    member _.Scan(id: string, ct: CancellationToken) : Task<J> =
        task {
            let s = state id
            // At most one follow-up scan per source. Concurrent callers share
            // the result, while a new event during a walk still schedules another pass.
            let pending =
                lock s (fun () ->
                    match s.Pending with
                    | Some job -> job
                    | None ->
                        let promise =
                            TaskCompletionSource<J>(TaskCreationOptions.RunContinuationsAsynchronously)

                        s.Pending <- Some promise.Task

                        background (fun () ->
                            task {
                                try
                                    do! s.Serial.WaitAsync(stop)

                                    try
                                        lock s (fun () -> s.Pending <- None)
                                        let! value = this.ScanOne(id, s, stop)
                                        promise.TrySetResult value |> ignore
                                    finally
                                        s.Serial.Release() |> ignore
                                with e ->
                                    promise.TrySetException e |> ignore
                            })

                        promise.Task)

            let! result = pending.WaitAsync(ct)
            return result.DeepClone()
        }

    member private _.ScanOne(id: string, s: ScanState, ct: CancellationToken) : Task<J> =
        task {
            try
                do! scanSlots.WaitAsync(ct)

                try
                    let root =
                        db.Read(fun d ->
                            source d id |> ignore
                            lookup d "SELECT root_locator FROM sources WHERE id=$0" [ id ])

                    if id = "added-files" then
                        return! Index.refreshAdded db ct
                    elif not (Directory.Exists root) then
                        lock s (fun () ->
                            s.Coverage <- None
                            s.Watch |> Option.iter (fun w -> w.Dispose())
                            s.Watch <- None)

                        return!
                            db.Write
                                (fun w ->
                                    exec
                                        w.Db
                                        "UPDATE sources SET status='offline',error='Folder is unavailable' WHERE id=$0"
                                        [ id ]

                                    w.Change "source-offline" [ id ]
                                    source w.Db id)
                                ct
                    else
                        listen s root id
                        let before = lock s (fun () -> s.Sequence)
                        let first = Index.walk root excluded ct

                        let current = lock s (fun () -> s.Sequence)
                        let found, issue, coverage =
                            if before <> current then
                                Index.walk root excluded ct
                            else
                                first

                        let! result = db.Write (Index.publishScan id found issue ct) ct
                        lock s (fun () ->
                            if current = s.Sequence then s.Coverage <- coverage)
                        return result
                finally
                    scanSlots.Release() |> ignore
            with
            | :? KeyNotFoundException as e ->
                removeState id
                return raise e
            | :? OperationCanceledException as e -> return raise e
            | e ->
                lock s (fun () -> s.Coverage <- None)
                do!
                    db.Write
                        (fun w ->
                            exec w.Db "UPDATE sources SET status='error',error=$0 WHERE id=$1" [ e.Message; id ]
                            w.Change "source-scan-failed" [ id ])
                        ct

                return raise e
        }

    // Only a complete folder scan can rule out unindexed ties. Added Files,
    // incomplete sources and unscanned subtrees must use the filesystem.
    member _.TryRelinkPaths(root, names, ct) =
        scans
        |> Seq.tryPick (fun (KeyValue(sourceId, s)) ->
            match lock s (fun () -> s.Coverage) with
            | Some coverage when inside coverage.Root root ->
                let paths = db.Read(fun d -> relinkPaths d sourceId names)
                let dirs = coverage.Directories |> Array.filter (fst >> inside root)

                let unchanged (dir, modified) =
                    let info = DirectoryInfo dir
                    modified <> DateTime.MinValue
                    && info.Exists
                    && info.LastWriteTimeUtc = modified
                    && not (info.Attributes.HasFlag FileAttributes.ReparsePoint)

                if
                    dirs.Length > 0
                    && (dirs |> parallelMap 4 ct unchanged |> Array.forall id)
                    && lock s (fun () ->
                        not s.Removed && (s.Coverage |> Option.exists (fun c -> obj.ReferenceEquals(c, coverage))))
                then
                    Some paths
                else
                    None
            | _ -> None)

    member _.Refresh(ct: CancellationToken) =
        task {
            let ids =
                db.Read(fun d -> rows d "SELECT id FROM sources WHERE enabled=1" [] (fun r -> r.GetString 0))

            let errors = ConcurrentQueue<string>()

            do!
                Parallel.ForEachAsync(
                    ids,
                    ParallelOptions(MaxDegreeOfParallelism = 4, CancellationToken = ct),
                    fun id token ->
                        ValueTask(
                            task {
                                try
                                    let! result = this.Scan(id, token)

                                    if id = "added-files" && field "status" result = "error" then
                                        errors.Enqueue(id + ": " + field "error" result)
                                with
                                | :? KeyNotFoundException -> ()
                                | e -> errors.Enqueue(id + ": " + e.Message)
                            }
                            :> Task
                        )
                )

            if not errors.IsEmpty then
                failwith (String.concat "; " errors)

            return db.Read snapshot
        }

    member _.Start() =
        background (fun () ->
            task {
                while not stop.IsCancellationRequested do
                    try
                        let! _ = this.Refresh stop
                        ()
                    with
                    | :? OperationCanceledException when stop.IsCancellationRequested -> ()
                    | e -> eprintfn "Library refresh: %s" e.Message

                    do! Task.Delay(30000, stop)
            })

    member _.AddSource(path, ct) =
        task {
            let root = canonical path

            if Set.contains (pathKey root) excluded || not (Directory.Exists root) then
                failwith "Choose a media folder outside the library data directories"

            let! value =
                db.Write
                    (fun w ->
                        let existing =
                            lookup w.Db "SELECT id FROM sources WHERE root_key=$0" [ pathKey root ]

                        if existing <> "" then
                            exec w.Db "UPDATE sources SET enabled=1 WHERE id=$0" [ existing ]
                            source w.Db existing
                        else
                            let id = uid ()

                            exec
                                w.Db
                                """INSERT INTO sources(id,provider_type,display_name,root_locator,root_key,status,capabilities_json)
                            VALUES($0,'local-folder',$1,$2,$3,'indexing',$4)"""
                                [ id; Path.GetFileName root; root; pathKey root; capabilities ]

                            w.Change "source-added" [ id ]
                            source w.Db id)
                    ct

            rescan (field "id" value)
            return value
        }

    member _.RemoveSource(id, ct) =
        task {
            if id = "" || id = "added-files" then
                failwith "Added Files cannot be removed"

            let! removed =
                db.Write
                    (fun w ->
                        if count w.Db "SELECT COUNT(*) FROM sources WHERE id=$0" [ id ] = 0L then
                            false
                        else
                            let ids =
                                rows w.Db "SELECT id FROM items WHERE source_id=$0" [ id ] (fun r -> r.GetString 0)

                            w.Delete "source_id=$0" [ id ]
                            exec w.Db "DELETE FROM sources WHERE id=$0" [ id ]
                            w.Change "source-removed" (Seq.append [ id ] ids)
                            true)
                    ct

            removeState id
            return flag removed
        }

    member _.AddPaths(values, drop, ct) =
        task {
            let paths = nodes values |> Array.map text

            let prepared =
                paths
                |> parallelMap 6 ct (fun raw ->
                    try
                        let path = canonical raw

                        if drop && Directory.Exists path then
                            Some(Choice1Of2 path)
                        else
                            Some(Choice2Of2(Index.describe "" path))
                    with _ ->
                        None)
                |> Array.choose id

            let dirs =
                prepared
                |> Array.choose (function
                    | Choice1Of2 dir -> Some dir
                    | _ -> None)

            let files =
                prepared
                |> Array.choose (function
                    | Choice2Of2 file -> Some file
                    | _ -> None)

            let sources = ResizeArray<J>()

            for dir in dirs do
                try
                    let! added = this.AddSource(dir, ct)
                    sources.Add added
                with _ ->
                    ct.ThrowIfCancellationRequested()

            let! added =
                if drop && files.Length = 0 then
                    Task.FromResult(arrayJ [])
                else
                    db.Write (Index.addFiles files) ct

            return
                if drop then
                    objJ [ "sources", arrayJ sources; "items", added ]
                else
                    added
        }

    member _.Activity(input, ct) =
        let path =
            if field "itemId" input = "" && field "localPath" input <> "" then
                canonical (field "localPath" input)
            else
                ""

        let info =
            if path = "" then
                None
            else
                try
                    Some(Index.describe "" path)
                with _ ->
                    None

        db.Write (Index.activity input path info) ct
