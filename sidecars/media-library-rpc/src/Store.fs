namespace Media

open System
open System.IO
open System.Collections.Generic
open System.Text.Json.Nodes
open System.Threading
open System.Threading.Tasks
open Microsoft.Data.Sqlite

module Store =
    type Db =
        { Conn: SqliteConnection
          Tx: SqliteTransaction }

    let command (db: Db) (sql: string) (args: obj list) =
        let cmd = db.Conn.CreateCommand()
        cmd.Transaction <- db.Tx
        cmd.CommandText <- sql

        args
        |> List.iteri (fun i v -> cmd.Parameters.AddWithValue("$" + string i, v) |> ignore)

        cmd

    let exec db sql args =
        use cmd = command db sql args
        cmd.ExecuteNonQuery() |> ignore

    let rows db sql args read =
        use cmd = command db sql args
        use r = cmd.ExecuteReader()

        [| while r.Read() do
               yield read r |]

    let scalar db sql args =
        use cmd = command db sql args
        cmd.ExecuteScalar()

    let lookup db sql args = Convert.ToString(scalar db sql args)
    let count db sql args = Convert.ToInt64(scalar db sql args)

    let revision db =
        count db "SELECT IFNULL(MAX(revision),0) FROM change_journal" []

    let optional (r: SqliteDataReader) i =
        if r.IsDBNull i then null else str (r.GetString i)

    let capabilities = """["browse","search","read","thumbnail","watch"]"""

    let schema =
        """
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=NORMAL;
        PRAGMA busy_timeout=5000;
        CREATE TABLE IF NOT EXISTS sources (
            id TEXT PRIMARY KEY, provider_type TEXT NOT NULL, display_name TEXT NOT NULL,
            root_locator TEXT NOT NULL DEFAULT '', root_key TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1,
            status TEXT NOT NULL DEFAULT 'ready', capabilities_json TEXT NOT NULL DEFAULT '[]',
            last_sync_at TEXT, item_count INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT ''
        );
        CREATE UNIQUE INDEX IF NOT EXISTS sources_root_key ON sources(root_key) WHERE root_key <> '';
        CREATE TABLE IF NOT EXISTS items (
            id TEXT PRIMARY KEY, source_id TEXT NOT NULL, provider_item_id TEXT NOT NULL DEFAULT '', parent_id TEXT NOT NULL DEFAULT '',
            kind TEXT NOT NULL, display_name TEXT NOT NULL, file_name TEXT NOT NULL, mime_type TEXT NOT NULL,
            size_bytes INTEGER NOT NULL DEFAULT 0, modified_at TEXT NOT NULL, content_identity TEXT NOT NULL,
            availability TEXT NOT NULL DEFAULT 'available', local_path TEXT NOT NULL, path_key TEXT NOT NULL,
            transient INTEGER NOT NULL DEFAULT 0
        );
        CREATE UNIQUE INDEX IF NOT EXISTS items_source_path ON items(source_id, path_key);
        CREATE INDEX IF NOT EXISTS items_source_parent ON items(source_id, parent_id);
        CREATE INDEX IF NOT EXISTS items_relink ON items(source_id, file_name COLLATE NOCASE)
            WHERE availability='available';
        CREATE INDEX IF NOT EXISTS items_kind ON items(kind);
        CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(item_id UNINDEXED, display_name, file_name, parent_id, tokenize='unicode61');
        CREATE TABLE IF NOT EXISTS recent_activity (
            item_id TEXT PRIMARY KEY, action_kind TEXT NOT NULL, project_id TEXT NOT NULL DEFAULT '',
            last_used_at TEXT NOT NULL, retention_state TEXT NOT NULL DEFAULT 'transient'
        );
        CREATE TABLE IF NOT EXISTS thumbnails (
            item_id TEXT NOT NULL, size_class INTEGER NOT NULL, cache_path TEXT NOT NULL,
            generation_version INTEGER NOT NULL DEFAULT 1, source_fingerprint TEXT NOT NULL,
            created_at TEXT NOT NULL, PRIMARY KEY(item_id, size_class)
        );
        CREATE TABLE IF NOT EXISTS change_journal (
            revision INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, ids_json TEXT NOT NULL, created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS items_path ON items(path_key);
        CREATE INDEX IF NOT EXISTS thumbnails_path ON thumbnails(cache_path);
        """

    let sourceSelect =
        "SELECT id,provider_type,display_name,root_locator,enabled,status,capabilities_json,last_sync_at,item_count,error FROM sources "

    let sourceRow (r: SqliteDataReader) =
        let root = r.GetString 3

        objJ
            [ "id", str (r.GetString 0)
              "providerType", str (r.GetString 1)
              "displayName", str (r.GetString 2)
              "enabled", flag (r.GetBoolean 4)
              "status", str (r.GetString 5)
              "capabilities", J.Parse(r.GetString 6)
              "lastSyncAt", optional r 7
              "itemCount", big (r.GetInt64 8)
              "error", str (r.GetString 9)
              "rootLabel", str (if root = "" then r.GetString 2 else Path.GetFileName root) ]

    let source db id =
        match rows db (sourceSelect + "WHERE id=$0") [ id ] sourceRow with
        | [| s |] -> s
        | _ -> raise (KeyNotFoundException("Media source no longer exists"))

    let snapshot db =
        let sources =
            rows
                db
                (sourceSelect
                 + "WHERE enabled=1 ORDER BY id!='added-files',display_name COLLATE NOCASE")
                []
                sourceRow

        let counts =
            objJ [ for k in [ "image"; "audio"; "video"; "presentation" ] -> k, num 0 ]

        let mutable total = 0L

        for kind, n in
            rows db "SELECT kind,count(*) FROM items WHERE transient=0 GROUP BY kind" [] (fun r ->
                r.GetString 0, r.GetInt64 1) do
            counts[kind] <- big n
            total <- total + n

        counts["all"] <- big total
        objJ [ "revision", big (revision db); "sources", arrayJ sources; "counts", counts ]

    let changes db cursor =
        let batch =
            rows
                db
                "SELECT revision,kind,ids_json FROM change_journal WHERE revision>$0 ORDER BY revision LIMIT 1000"
                [ cursor ]
                (fun r ->
                    objJ
                        [ "revision", big (r.GetInt64 0)
                          "kind", str (r.GetString 1)
                          "ids", J.Parse(r.GetString 2) ])

        let first = count db "SELECT IFNULL(MIN(revision),0) FROM change_journal" []

        let last =
            if batch.Length = 0 then
                cursor
            else
                get "revision" (Array.last batch) |> asInt64

        objJ
            [ "revision", big last
              "currentRevision", big (revision db)
              "changes", arrayJ batch
              "compacted", flag (first > 0L && cursor < first - 1L) ]

    let availability =
        "CASE WHEN s.status='offline' THEN 'source-offline' ELSE i.availability END"

    let select =
        "SELECT i.id,i.source_id,i.provider_item_id,i.parent_id,i.kind,i.display_name,i.file_name,i.mime_type,i.size_bytes,i.modified_at,"
        + availability
        + ",COALESCE(s.display_name,'Recent'),i.local_path,i.content_identity,r.last_used_at"

    let join =
        " FROM items i LEFT JOIN sources s ON s.id=i.source_id LEFT JOIN recent_activity r ON r.item_id=i.id "

    let itemRow (r: SqliteDataReader) =
        objJ
            [ "id", str (r.GetString 0)
              "sourceId", str (r.GetString 1)
              "providerItemId", str (r.GetString 2)
              "parentId", str (r.GetString 3)
              "kind", str (r.GetString 4)
              "displayName", str (r.GetString 5)
              "fileName", str (r.GetString 6)
              "mimeType", str (r.GetString 7)
              "size", big (r.GetInt64 8)
              "modifiedAt", str (r.GetString 9)
              "availability", str (r.GetString 10)
              "sourceName", str (r.GetString 11)
              "localPath", str (r.GetString 12)
              "contentIdentity", str (r.GetString 13)
              "recentAt", optional r 14 ]

    let item db id =
        rows db (select + join + "WHERE i.id=$0") [ id ] itemRow
        |> Array.tryHead
        |> Option.defaultValue null

    let relinkPaths db sourceId names =
        rows
            db
            """SELECT local_path FROM items
               WHERE source_id=$0 AND availability='available'
               AND file_name COLLATE NOCASE IN (SELECT value FROM json_each($1))"""
            [ sourceId; (strings names).ToJsonString() ]
            (fun r -> r.GetString 0)

    let query db input =
        let sourceId, parent, sort =
            field "sourceId" input, field "parentId" input, field "sort" input

        let offset = max 0 (integer "offset" 0 input)
        let size = integer "limit" 60 input
        let limit = if size <= 0 then 60 else min 200 size
        let args = ResizeArray<obj>()

        let bind v =
            args.Add v
            "$" + string (args.Count - 1)

        let filters = ResizeArray<string>()

        if sourceId = "recent" then
            filters.Add("r.item_id IS NOT NULL")
        else
            filters.Add("i.transient=0")

            if sourceId <> "" && sourceId <> "all" then
                filters.Add("i.source_id=" + bind sourceId)

        if parent <> "" then
            // SQLite LIKE folds ASCII case even on case-sensitive filesystems.
            // Compare the directory and the literal subtree prefix as text.
            let exact = bind parent
            let prefix = bind (parent + "/")
            filters.Add($"(i.parent_id={exact} OR substr(i.parent_id,1,length({prefix}))={prefix})")

        let kinds = nodes (get "kinds" input) |> Array.map (text >> box >> bind)

        if kinds.Length > 0 then
            filters.Add("i.kind IN (" + String.concat "," kinds + ")")

        let status = field "availability" input

        if status <> "" then
            filters.Add("(" + availability + ")=" + bind status)

        let q = (field "query" input).Trim()

        if q <> "" then
            let terms =
                q
                    .Substring(0, min 300 q.Length)
                    .Split((null: char array), StringSplitOptions.RemoveEmptyEntries)
                |> Array.filter (Seq.exists Char.IsLetterOrDigit)
                |> Array.map (fun word -> "\"" + word.Replace("\"", "\"\"") + "\"*")

            if terms.Length = 0 then
                filters.Add "0"
            else
                filters.Add(
                    "i.id IN (SELECT item_id FROM items_fts WHERE items_fts MATCH "
                    + bind (String.concat " AND " terms)
                    + ")"
                )

        let order =
            if sort = "recent" || sourceId = "recent" then
                "r.last_used_at DESC"
            elif sort = "modified" then
                "i.modified_at DESC"
            else
                "i.display_name COLLATE NOCASE"

        let condition = join + "WHERE " + String.concat " AND " filters
        let args = List.ofSeq args
        let total = count db ("SELECT COUNT(*)" + condition) args

        let values =
            rows db (select + condition + $" ORDER BY {order},i.id LIMIT {limit} OFFSET {offset}") args itemRow

        objJ
            [ "revision", big (revision db)
              "items", arrayJ values
              "total", big total
              "offset", num offset
              "limit", num limit
              "hasMore", flag (int64 offset + int64 values.Length < total) ]

    let folders db sourceId (parent: string) =
        let parent = parent.Replace('\\', '/').Trim('/')
        let prefix = if parent = "" then "" else parent + "/"

        rows
            db
            "SELECT parent_id,COUNT(*) FROM items WHERE source_id=$0 AND parent_id<>'' GROUP BY parent_id"
            [ sourceId ]
            (fun r -> r.GetString 0, r.GetInt32 1)
        |> Array.choose (fun (path, n) ->
            if path.StartsWith(prefix, StringComparison.Ordinal) then
                Some(path.Substring(prefix.Length).Split('/')[0], n)
            else
                None)
        |> Array.groupBy fst
        |> Array.sortBy (fun (name, _) -> name.ToLowerInvariant())
        |> Array.map (fun (name, items) ->
            objJ
                [ "id", str (prefix + name)
                  "name", str name
                  "itemCount", num (Array.sumBy snd items) ])
        |> arrayJ

    // Accumulate notifications and files to unlink only after COMMIT.
    type Write(db: Db) =
        let obsolete = ResizeArray<string>()
        let published = ResizeArray<string>()
        let events = ResizeArray<J>()
        member _.Db = db
        member _.Events = events
        member _.Obsolete = obsolete

        // A file rename and a SQLite commit are separate operations. Record
        // only files installed by this transaction, never another writer's hit.
        member _.Publish(temp, output) =
            File.Move(temp, output, true)
            published.Add output

        member _.RollbackFiles() =
            for file in published do
                try
                    File.Delete file
                with _ ->
                    ()

        member _.Change kind ids =
            let values = strings ids

            exec
                db
                "INSERT INTO change_journal(kind,ids_json,created_at) VALUES($0,$1,$2)"
                [ kind; values.ToJsonString(); now () ]

            let rev = count db "SELECT last_insert_rowid()" []
            exec db "DELETE FROM change_journal WHERE revision<=$0" [ rev - 2000L ]
            events.Add(objJ [ "kind", str kind; "ids", values; "revision", big rev ])

        member _.Invalidate predicate args =
            let filter = " FROM thumbnails WHERE " + predicate
            obsolete.AddRange(rows db ("SELECT cache_path" + filter) args (fun r -> r.GetString 0))
            exec db ("DELETE" + filter) args

        member this.Delete predicate args =
            let filter = "item_id IN (SELECT id FROM items WHERE " + predicate + ")"
            this.Invalidate filter args
            exec db ("DELETE FROM recent_activity WHERE " + filter) args
            exec db ("DELETE FROM items_fts WHERE " + filter) args
            exec db ("DELETE FROM items WHERE " + predicate) args

        member _.Recount id =
            exec
                db
                "UPDATE sources SET item_count=(SELECT count(*) FROM items WHERE source_id=$0),last_sync_at=$1 WHERE id=$0"
                [ id; now () ]

    type Database(path: string, cache: string, notify: string -> J -> unit) =
        let cs =
            SqliteConnectionStringBuilder(DataSource = path, DefaultTimeout = 3).ToString()

        let writes = new SemaphoreSlim(1, 1)

        let connect () =
            let db = new SqliteConnection(cs)
            db.Open()
            db

        member _.Path = path
        member _.Cache = cache

        member _.Read work =
            use db = connect ()
            use tx = db.BeginTransaction(deferred = true)
            let result = work { Conn = db; Tx = tx }
            tx.Commit()
            result

        member _.Write (work: Write -> 'T) (ct: CancellationToken) =
            task {
                do! writes.WaitAsync(ct)

                try
                    use db = connect ()
                    use tx = db.BeginTransaction()
                    let w = Write { Conn = db; Tx = tx }

                    let result =
                        try
                            let value = work w
                            ct.ThrowIfCancellationRequested()
                            tx.Commit()
                            value
                        with _ ->
                            // Still under the writer semaphore, so another
                            // request cannot republish the same path mid-cleanup.
                            w.RollbackFiles()
                            reraise ()

                    for change in w.Events do
                        notify "media-library.changed" change

                    for file in Seq.distinct w.Obsolete do
                        try
                            if
                                inside cache file
                                && count
                                    { Conn = db; Tx = null }
                                    "SELECT COUNT(*) FROM thumbnails WHERE cache_path=$0"
                                    [ file ] = 0L
                            then
                                File.Delete file
                        with _ ->
                            ()

                    return result
                finally
                    writes.Release() |> ignore
            }

        member this.Initialize ct =
            task {
                Directory.CreateDirectory(Path.GetDirectoryName path) |> ignore
                Directory.CreateDirectory cache |> ignore
                use db = connect ()
                exec { Conn = db; Tx = null } schema []

                return!
                    this.Write
                        (fun w ->
                            exec
                                w.Db
                                "INSERT OR IGNORE INTO sources(id,provider_type,display_name,capabilities_json) VALUES('added-files','local-files','Added Files',$0)"
                                [ capabilities ]

                            w.Invalidate "item_id IN (SELECT id FROM items WHERE kind='video')" []
                            snapshot w.Db)
                        ct
            }
