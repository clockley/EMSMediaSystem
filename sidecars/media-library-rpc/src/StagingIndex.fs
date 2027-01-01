module Media.StagingIndex

open System
open System.IO
open System.Text.Json
open System.Text.Json.Nodes
open System.Threading
open System.Threading.Tasks
open MediaChecks

type private Project =
    { Path: string
      LastOpenedMs: double
      SnapshotIds: Set<string>
      Unsaved: bool
      ArchiveGuid: string }

type private Snapshot =
    { ProjectGuids: Set<string>
      ProtectedBy: Set<string>
      LastPinnedMs: double }

type private Index =
    { Projects: Map<string, Project>
      Snapshots: Map<string, Snapshot>
      RecoveryRequired: bool
      RecoverySnapshotIds: Set<string> }

let private empty =
    { Projects = Map.empty
      Snapshots = Map.empty
      RecoveryRequired = false
      RecoverySnapshotIds = Set.empty }

let private snapshot id index =
    index.Snapshots.TryFind id
    |> Option.defaultValue { ProjectGuids = Set.empty; ProtectedBy = Set.empty; LastPinnedMs = 0.0 }

let private guid (value: string) =
    let id = value.Trim().ToLowerInvariant()
    match Guid.TryParseExact(id, "D") with
    | true, _ when id.Length = 36 && "12345".Contains(id[14]) && "89ab".Contains(id[19]) -> id
    | _ -> ""

let private digest (value: string) =
    let id = value.Trim().ToLowerInvariant()
    if Staging.isId id then id else ""

let private isTrue key input =
    match get key input with
    | null -> false
    | v -> v.GetValueKind() = JsonValueKind.True

let private number key input =
    match get key input with
    | null -> 0.0
    | v when v.GetValueKind() = JsonValueKind.Number ->
        let n = v.GetValue<double>()
        if Double.IsFinite n then n else 0.0
    | _ -> 0.0

let private stringValue (value: J) =
    if isNull value || value.GetValueKind() <> JsonValueKind.String then "" else value.GetValue<string>()

let private ids normalize values =
    values |> nodes |> Seq.map (stringValue >> normalize) |> Seq.filter ((<>) "") |> Set.ofSeq

let private entries normalize parse (value: J) =
    match value with
    | :? JsonObject as obj ->
        Map.ofSeq (seq {
            for KeyValue(key, item) in obj do
                let id = normalize key
                if id <> "" && item :? JsonObject then yield id, parse item
        })
    | _ -> Map.empty

// Project membership is authoritative. Rebuild the reverse links on load and
// commit so stale counts, protection and recovered IDs cannot outlive an owner.
let private rebuild index =
    let references =
        seq {
            for KeyValue(owner, project) in index.Projects do
                for id in project.SnapshotIds do yield id, owner
        }

    let snapshots =
        references
        |> Seq.groupBy fst
        |> Seq.map (fun (id, refs) ->
            let owners = refs |> Seq.map snd |> Set.ofSeq
            let previous = snapshot id index
            id, { previous with ProjectGuids = owners; ProtectedBy = Set.intersect owners previous.ProtectedBy })
        |> Map.ofSeq

    { index with
        Snapshots = snapshots
        RecoverySnapshotIds = index.RecoverySnapshotIds |> Set.filter (snapshots.ContainsKey >> not) }

let private parse raw =
    if number "schemaVersion" raw <> 1.0 then
        raise (InvalidDataException "Unsupported or invalid staging index metadata")

    let project item =
        { Path = stringField "path" item
          LastOpenedMs = number "lastOpenedMs" item
          SnapshotIds = get "snapshotIds" item |> ids digest
          Unsaved = isTrue "unsaved" item
          ArchiveGuid = stringField "archiveGuid" item |> guid }

    let metadata item =
        { ProjectGuids = Set.empty
          ProtectedBy = get "protectedBy" item |> ids guid
          LastPinnedMs = number "lastPinnedMs" item }

    rebuild
        { Projects = get "projects" raw |> entries guid project
          Snapshots = get "snapshots" raw |> entries digest metadata
          RecoveryRequired = isTrue "recoveryRequired" raw
          RecoverySnapshotIds = get "recoverySnapshotIds" raw |> ids digest }

// A single directory is active in the app. The staging lane serializes all
// accesses. Discard the cached value on an external edit or directory switch.
let mutable private cached: (string * Stamp * Index) option = None

let private remember file version index =
    cached <-
        if index.RecoveryRequired || version.Change = "" then None
        else Some(file, version, index)

let private writeIndex (writer: Utf8JsonWriter) index =
    let writeIds (name: string) (values: Set<string>) =
        writer.WriteStartArray(name)
        for value in values do writer.WriteStringValue(value)
        writer.WriteEndArray()

    writer.WriteStartObject()
    writer.WriteNumber("schemaVersion", 1)
    writer.WriteBoolean("recoveryRequired", index.RecoveryRequired)
    writeIds "recoverySnapshotIds" index.RecoverySnapshotIds
    writer.WriteStartObject("snapshots")
    for KeyValue(id, pin) in index.Snapshots do
        writer.WriteStartObject(id)
        writer.WriteNumber("refCount", pin.ProjectGuids.Count)
        writeIds "projectGuids" pin.ProjectGuids
        writeIds "protectedBy" pin.ProtectedBy
        writer.WriteNumber("lastPinnedMs", pin.LastPinnedMs)
        writer.WriteEndObject()
    writer.WriteEndObject()
    writer.WriteStartObject("projects")
    for KeyValue(owner, project) in index.Projects do
        writer.WriteStartObject(owner)
        writer.WriteString("path", project.Path)
        writer.WriteNumber("lastOpenedMs", project.LastOpenedMs)
        writeIds "snapshotIds" project.SnapshotIds
        if project.Unsaved then writer.WriteBoolean("unsaved", true)
        if project.ArchiveGuid <> "" then writer.WriteString("archiveGuid", project.ArchiveGuid)
        writer.WriteEndObject()
    writer.WriteEndObject()
    writer.WriteEndObject()

let private filePath dir = Path.Combine(dir, "staging-index.json")

let private save dir index (ct: CancellationToken) =
    let file = filePath dir
    let tmp = $"{file}.{Guid.NewGuid():N}.tmp"
    try
        do
            use stream = new FileStream(tmp, FileMode.CreateNew, FileAccess.Write, FileShare.None)
            use writer = new Utf8JsonWriter(stream, JsonWriterOptions(Indented = true))
            writeIndex writer index
            writer.Flush()
            stream.WriteByte(10uy)
        ct.ThrowIfCancellationRequested()
        File.Move(tmp, file, true)
        // Publish only after the rename. A failed write leaves the previous
        // immutable index in effect. A failed stamp just forces a reload.
        cached <- None
        try remember file (stamp file) index
        with
        | :? IOException
        | :? UnauthorizedAccessException -> ()
    finally
        try File.Delete tmp with _ -> ()

let private recover dir index =
    try
        let held =
            Directory.EnumerateFiles dir
            |> Seq.choose (Path.GetFileName >> Staging.snapshotId)
            |> Seq.filter (index.Snapshots.ContainsKey >> not)
            |> Set.ofSeq
        { index with
            RecoveryRequired = false
            RecoverySnapshotIds = Set.union held index.RecoverySnapshotIds }
    with
    | :? IOException
    | :? UnauthorizedAccessException ->
        // Retry the inventory on the next load. Until then no ID can be released.
        { index with RecoveryRequired = true }

let private load dir ct =
    let file = filePath dir
    let version =
        try Some(stamp file)
        with :? FileNotFoundException ->
            // stamp also rejects directories and special files.
            if File.Exists file || Directory.Exists file then reraise ()
            Directory.CreateDirectory(dir) |> ignore
            None

    match cached, version with
    | Some(path, known, index), Some current when path = file && known = current -> index
    | _, None ->
        cached <- None
        empty
    | _, Some current ->
        cached <- None
        let index =
            try
                use stream = readFile file
                parse (JsonNode.Parse stream)
            with
            | :? JsonException
            | :? InvalidDataException
            | :? ArgumentException
            | :? InvalidOperationException as e ->
                // Copy before replacement so interruption cannot leave a missing
                // index, which would make existing snapshots look like orphans.
                File.Copy(file, $"{file}.bak-{DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()}-{uid ()}")
                eprintfn "Preserving staged files after invalid staging index: %s" e.Message
                { empty with RecoveryRequired = true }

        if stamp file <> current then
            raise (IOException "Staging index changed while reading")
        if not index.RecoveryRequired then
            remember file current index
            index
        else
            let recovered = recover dir index
            save dir recovered ct
            recovered

let private eligible index id =
    not index.RecoveryRequired
    && not (index.RecoverySnapshotIds.Contains id)
    && not (index.Snapshots.ContainsKey id)

// Only a startup sweep can collect unrelated orphans. For normal edits, delete
// just the last references released by this commit, across all file extensions.
let private commit dir before after sweep ct =
    let index = rebuild after
    save dir index ct
    let released id = (sweep || before.Snapshots.ContainsKey id) && eligible index id
    if sweep || Seq.exists (eligible index) before.Snapshots.Keys then
        Staging.prune dir released sweep ct
    flag true

let private projectGuid input =
    let owner = stringField "projectGuid" input |> guid
    if owner = "" then invalidArg "projectGuid" "Invalid staging project GUID"
    owner

let private projectRecord input now snapshotIds archiveGuid =
    let path = stringField "projectPath" input
    { Path = path
      LastOpenedMs = now
      SnapshotIds = snapshotIds
      Unsaved = path = ""
      ArchiveGuid = archiveGuid }

let private registerId input id ct =
    let owner = projectGuid input
    let dir = Staging.stagingDir input
    let index = load dir ct
    let now = float (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds())
    let project =
        match index.Projects.TryFind owner with
        | Some previous when previous.Path <> "" ->
            // A pin may have started hashing before Save As committed. Only
            // reconciliation can change a saved owner's archive path.
            { previous with LastOpenedMs = now; SnapshotIds = previous.SnapshotIds.Add id }
        | Some previous -> projectRecord input now (previous.SnapshotIds.Add id) previous.ArchiveGuid
        | None -> projectRecord input now (Set.singleton id) ""

    // Adding one owner cannot release anything. Update the two links directly.
    let pin = snapshot id index
    let updated =
        { index with
            Projects = index.Projects.Add(owner, project)
            Snapshots = index.Snapshots.Add(id, { pin with ProjectGuids = pin.ProjectGuids.Add owner; LastPinnedMs = now })
            RecoverySnapshotIds = index.RecoverySnapshotIds.Remove id }
    save dir updated ct
    flag true

let register input ct =
    let id = stringField "snapshotId" input |> digest
    if id = "" then invalidArg "snapshotId" "Invalid staged snapshot ID"
    registerId input id ct

// No sweep can slip between verification/publication and the owner commit.
// A miss or a failed copy never registers a reference.
let withRegistration operation input ct =
    task {
        let destination = Staging.destination input
        let! result = operation destination ct
        if not (isNull result) && not (isNull (get "projectGuid" input)) then
            registerId input (snd destination) ct |> ignore
        return result
    }

let private protection input pins ct =
    task {
        match get "protectedSnapshotIds" input with
        | :? JsonArray as values -> return Some(ids digest values)
        | _ when not (isTrue "detectProtected" input) -> return None
        | _ ->
            // Each distinct original gets one bounded read. Missing or changed
            // originals protect both the playback pin and its rollback copy.
            let originals =
                pins
                |> Array.choose (fun (id, previous, source) ->
                    if id = "" || isNull source then None else Some(stringValue source, id, previous))
                |> Array.groupBy (fun (path, _, _) -> path)

            let check (path, references) =
                task {
                    let! actual =
                        try tryHash path (stamp path) ct
                        with _ -> Task.FromResult None

                    return seq {
                        for _, id, previous in references do
                            if actual <> Some id then
                                yield id
                                if previous <> "" then yield previous
                    }
                }

            let! results = mapBatch ct check originals
            return Some(results |> Seq.concat |> Set.ofSeq)
    }

let private parsePin pin =
    let id = digest (stringField "snapshotId" pin)
    let previous = digest (stringField "previousSnapshotId" pin)
    if id = "" && previous = "" then invalidArg "pins" "Invalid staging pin"
    id, previous, get "sourcePath" pin

let private parsePins input =
    match get "pins" input with
    | :? JsonArray as items -> items |> Seq.map parsePin |> Seq.toArray
    | _ -> invalidArg "pins" "Expected an array of staging pins"

let private pinIds pins =
    seq {
        for id, previous, _ in pins do
            if id <> "" then yield id
            if previous <> "" then yield previous
    } |> Set.ofSeq

let private prepareProject input ct =
    task {
        let owner = projectGuid input
        let pins = parsePins input
        let! protectedIds = protection input pins ct
        return input, owner, pinIds pins, protectedIds
    }

let private applyProject index (input, owner, snapshotIds, protectedIds: Set<string> option) =
    let now = float (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds())
    let project = projectRecord input now snapshotIds (stringField "archiveGuid" input |> guid)

    // A replacement archive may use the same snapshots as the previous
    // file at this path. Transfer ownership before checking for releases.
    let retained =
        if isTrue "replaceAtPath" input && project.Path <> "" then
            index.Projects |> Map.filter (fun _ old -> old.Path <> project.Path)
        else index.Projects

    let projects =
        if snapshotIds.IsEmpty then retained.Remove owner
        else retained.Add(owner, project)

    let mutable snapshots = index.Snapshots
    for id in snapshotIds do
        let pin = snapshot id index
        let protection =
            match protectedIds with
            | None -> pin.ProtectedBy
            | Some ids when ids.Contains id -> pin.ProtectedBy.Add owner
            | Some _ -> pin.ProtectedBy.Remove owner

        let pinned = if pin.LastPinnedMs = 0.0 then now else pin.LastPinnedMs
        snapshots <- snapshots.Add(id, { pin with ProtectedBy = protection; LastPinnedMs = pinned })
    { index with Projects = projects; Snapshots = snapshots }

let private withoutUnsaved index =
    { index with Projects = index.Projects |> Map.filter (fun _ project -> not project.Unsaved) }

let reconcile input ct =
    task {
        let dir = Staging.stagingDir input
        let! project = prepareProject input ct
        let index = load dir ct
        return commit dir index (applyProject index project) false ct
    }

let private verifiedArchives input =
    match get "archives" input with
    | :? JsonArray as archives ->
        for archive in archives do
            if stringField "projectPath" archive = "" then invalidArg "archives" "Missing archive path"
        archives
    | _ -> invalidArg "archives" "Expected an array of verified archives"

// Prepare every verified archive before dropping a single reference. In
// particular the autosave and a named project can exchange ownership at quit.
let releaseUnsaved input ct =
    task {
        let dir = Staging.stagingDir input
        let projects = ResizeArray<_>()
        for archive in verifiedArchives input do
            let! project = prepareProject archive ct
            projects.Add project

        let index = load dir ct
        let updated = projects |> Seq.fold applyProject index |> withoutUnsaved
        if projects.Count = 0 && updated.Projects.Count = index.Projects.Count then
            return flag true
        else
            return commit dir index updated false ct
    }

// Archive validation belongs to the project reader. Only ask for distinct
// paths and apply its observations to matching paths in the current index.
let projectPaths input ct =
    let index = load (Staging.stagingDir input) ct
    index.Projects.Values
    |> Seq.choose (fun project -> if project.Unsaved || project.Path = "" then None else Some project.Path)
    |> Seq.distinct
    |> strings

let maintain input ct =
    let dir = Staging.stagingDir input
    let index = load dir ct
    let archives = verifiedArchives input
    let checkedPaths =
        archives |> Seq.map (stringField "projectPath") |> Set.ofSeq
    let autosaves =
        index.Projects
        |> Map.toSeq
        |> Seq.choose (fun (owner, project) ->
            if project.ArchiveGuid <> "" then Some(project.Path, owner) else None)
        |> Map.ofSeq

    // A replacement can reuse the previous archive's only copy. Resolve all
    // checked paths together, including swapped paths, before orphan cleanup.
    let mutable projects =
        index.Projects
        |> Map.filter (fun _ project ->
            if project.Unsaved then not (isTrue "releaseUnsaved" input)
            elif project.Path = "" then not project.SnapshotIds.IsEmpty
            else not (checkedPaths.Contains project.Path))

    for archive in archives do
        if not (isTrue "notFile" archive) then
            let actual = projectGuid archive
            let path = stringField "projectPath" archive
            let slot = guid (stringField "autosaveGuid" archive)
            let owner = if slot <> "" then slot else autosaves.TryFind path |> Option.defaultValue actual
            let snapshotIds = parsePins archive |> pinIds

            // Keep extra session pins for unchanged archives. Startup may
            // encounter a copy with the same GUID at a second path as well.
            let previous =
                match projects.TryFind owner with
                | Some project -> Some project
                | _ ->
                    index.Projects.TryFind owner
                    |> Option.filter (fun project ->
                        project.Path = path && (project.ArchiveGuid = "" || project.ArchiveGuid = actual))

            match previous with
            | Some project ->
                let saved = if project.Unsaved then { project with Path = path; Unsaved = false } else project
                projects <- projects.Add(owner, { saved with SnapshotIds = Set.union saved.SnapshotIds snapshotIds })
            | None when not snapshotIds.IsEmpty ->
                let archiveGuid = if owner = actual then "" else actual
                let project = projectRecord archive (float (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds())) snapshotIds archiveGuid
                projects <- projects.Add(owner, project)
            | _ -> ()

    commit dir index { index with Projects = projects } true ct

// Explicit file cleanup is also subject to the committed index and all holds.
let delete input ct =
    let requested =
        get "snapshotIds" input |> nodes
        |> Seq.map (fun value ->
            let id = stringValue value
            if not (Staging.isId id) then invalidArg "snapshotIds" "Invalid staged snapshot ID"
            id.ToLowerInvariant())
        |> Set.ofSeq

    let dir = Staging.stagingDir input
    let index = load dir ct
    Staging.prune dir (fun id -> requested.Contains id && eligible index id) (isTrue "removeProbes" input) ct
    flag true
