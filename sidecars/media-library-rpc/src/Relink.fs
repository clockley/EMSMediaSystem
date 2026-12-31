module Media.Relink

open System
open System.Collections.Concurrent
open System.IO
open System.IO.Enumeration
open System.Threading
open System.Threading.Tasks
open MediaChecks

type private Target =
    { Item: J
      Name: string
      Size: double option
      Hash: string option }

type private Candidate =
    { Path: string
      Name: string
      Info: Stamp
      Hash: string option }

let private target item =
    let name =
        [ "originalName"; "originalPath"; "path"; "name" ]
        |> List.map (fun key -> stringField key item)
        |> List.tryFind ((<>) "")
        |> Option.defaultValue ""

    let separator = name.LastIndexOfAny [| '/'; '\\' |]

    { Item = item
      Name = if separator = name.Length - 1 then name else name.Substring(separator + 1)
      Size = expectedSize item
      Hash = storedHash item }

let private key (name: string) = name.ToLowerInvariant()

let private tryIndex (library: Library option) root names (ct: CancellationToken) =
    // SQLite NOCASE folds ASCII only. The regular walk also covers arbitrary
    // extensions and dotfiles that are deliberately absent from the index.
    let indexedName (name: string) =
        not (name.StartsWith(".")) && (classify name).IsSome && Seq.forall Char.IsAscii name

    let eligible path =
        let parts = Path.GetRelativePath(root, path).Split(Path.DirectorySeparatorChar)
        inside root path && not (Array.exists Index.relinkSkipDirs.Contains parts)

    match library with
    | Some service when Array.forall indexedName names ->
        try
            service.TryRelinkPaths(root, names, ct) |> Option.map (Array.filter eligible)
        with
        | :? OperationCanceledException -> reraise ()
        | _ -> None
    | _ -> None

// Stream one directory per worker. Only retain subdirectories and matching
// names. Relink has no library extension, hidden-file, depth or file count cap.
let private walk root wanted progress (ct: CancellationToken) =
    let found = ConcurrentQueue<string>()
    let options = EnumerationOptions(AttributesToSkip = FileAttributes.ReparsePoint, IgnoreInaccessible = true)
    let mutable scanned = 0
    let mutable dirs = [| root |]

    while dirs.Length > 0 do
        let next = ConcurrentQueue<string>()

        let visit dir =
            try
                let entries =
                    FileSystemEnumerable<struct (bool * string)>(
                        dir,
                        (fun entry -> struct (entry.IsDirectory, entry.FileName.ToString())),
                        options
                    )

                for struct (isDirectory, name) in entries do
                    ct.ThrowIfCancellationRequested()
                    if isDirectory then
                        if not (Index.relinkSkipDirs.Contains name) then
                            next.Enqueue(Path.Combine(dir, name))
                    else
                        let count = Interlocked.Increment(&scanned)
                        if count % 100 = 0 then progress count
                        if wanted (key name) then found.Enqueue(Path.Combine(dir, name))
            with
            | :? UnauthorizedAccessException
            | :? IOException -> ()

        parallelMap 4 ct visit dirs |> ignore
        dirs <- next.ToArray()

    progress scanned
    found.ToArray()

let private sizeMatches (target: Target) (info: Stamp) =
    target.Size |> Option.forall ((=) (float info.Size))

let private resolve (target: Target) (candidates: Candidate array) =
    let item = target.Item
    let index = get "index" item
    let index = if isNull index then null else index.DeepClone()

    let unresolved reason =
        let name = if target.Name = "" then "Unknown file" else target.Name
        objJ [ "index", index; "name", str name; "reason", str reason ]

    // Size and hash are mandatory when present, so exact spelling is the
    // only score difference between surviving paths for a given item.
    let valid =
        candidates
        |> Array.filter (fun f ->
            sizeMatches target f.Info && (target.Hash.IsNone || target.Hash = f.Hash))

    let exact = valid |> Array.filter (fun f -> f.Name = target.Name)
    let best = if exact.Length = 0 then valid else exact

    match best with
    | [||] -> Choice2Of2(unresolved (if candidates.Length = 0 then "not-found" else "metadata-mismatch"))
    | [| file |] ->
        let result = objJ ([ "index", index; "path", str file.Path ] @ metadata file.Info)
        if not (isNull (get "originalPath" item)) then
            result["originalPath"] <- (get "originalPath" item).DeepClone()
        match target.Hash with
        | Some digest ->
            for k, value in hashFields digest do result[k] <- value
        | None -> ()
        Choice1Of2 result
    | _ ->
        let problem = unresolved "ambiguous"
        problem["candidateCount"] <- num valid.Length
        Choice2Of2 problem

let find library input progress (ct: CancellationToken) =
    task {
        let root = stringField "searchRoot" input
        let targets = get "missingItems" input |> nodes |> Array.map target
        let matches, unresolved = ResizeArray<J>(), ResizeArray<J>()

        if not (String.IsNullOrWhiteSpace root) && targets.Length > 0 then
            let root = canonical root
            let groups = targets |> Array.groupBy (fun t -> key t.Name) |> dict
            let names = groups.Keys |> Seq.filter ((<>) "") |> Seq.toArray

            let paths =
                match tryIndex library root names ct with
                | Some paths ->
                    progress 0
                    paths
                | None -> walk root groups.ContainsKey progress ct

            // Read current metadata, never the size or timestamp in SQLite.
            // At most one digest per candidate even if several cues need it.
            let inspect path =
                task {
                    try
                        let name = Path.GetFileName(path: string)
                        if (File.GetAttributes path).HasFlag FileAttributes.ReparsePoint then
                            return None
                        else
                            let info = stamp path
                            let needsHash = groups[key name] |> Array.exists (fun t -> t.Hash.IsSome && sizeMatches t info)
                            let! digest = if needsHash then tryHash path info ct else Task.FromResult None
                            return Some { Path = path; Name = name; Info = info; Hash = digest }
                    with
                    | :? OperationCanceledException as e -> return raise e
                    | _ -> return None
                }

            let! inspected = mapBatch ct inspect paths
            let byName = inspected |> Array.choose id |> Array.groupBy (fun f -> key f.Name) |> dict

            for target in targets do
                ct.ThrowIfCancellationRequested()
                let candidates =
                    match byName.TryGetValue(key target.Name) with
                    | true, paths -> paths
                    | _ -> [||]

                match resolve target candidates with
                | Choice1Of2 matched -> matches.Add matched
                | Choice2Of2 problem -> unresolved.Add problem

        return objJ [ "matches", arrayJ matches; "unresolved", arrayJ unresolved ]
    }
