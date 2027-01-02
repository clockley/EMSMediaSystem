module Media.MediaChecks

open System
open System.Collections.Concurrent
open System.Globalization
open System.Text.Json
open System.Text.Json.Nodes
open System.Threading
open System.Threading.Tasks

let algorithm = "xxh3-64"

let stringField key input =
    match get key input with
    | null -> ""
    | v when v.GetValueKind() = JsonValueKind.String -> v.GetValue<string>()
    | _ -> ""

let storedHash item =
    let digest = stringField "fileHash" item

    if
        stringField "fileHashAlg" item = algorithm
        && digest.Length = 16
        && Seq.forall Char.IsAsciiHexDigit digest
    then
        Some(digest.ToLowerInvariant())
    else
        None

let expectedSize item =
    match get "sizeBytes" item with
    | null -> None
    | v when v.GetValueKind() = JsonValueKind.Number ->
        let size = v.GetValue<double>()
        if Double.IsFinite size then Some size else None
    | _ -> None

// Project timestamps come from Node's Stats.mtime.toISOString(), which
// rounds the fractional millisecond and always emits three decimal places.
let modifiedTime (info: Stamp) =
    DateTimeOffset.FromUnixTimeMilliseconds(int64 (Math.Floor(info.MtimeMs + 0.5)))
        .UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture)

let metadata (info: Stamp) =
    [ "sizeBytes", big info.Size; "modifiedTime", str (modifiedTime info) ]

let hashFields digest =
    [ "fileHash", str digest; "fileHashAlg", str algorithm ]

let tryHash path info ct =
    task {
        try
            let! digest = hashVersion path info ct
            return Some digest
        with
        | :? OperationCanceledException as e -> return raise e
        | _ -> return None
    }

// Repeated cues referring to the same version of a file share a single read.
// Never cache a digest across requests.
let private batchHasher (ct: CancellationToken) =
    let hashes = ConcurrentDictionary<string * Stamp, Lazy<Task<string option>>>()
    fun path info -> hashes.GetOrAdd((pathKey path, info), fun _ -> lazy (tryHash path info ct)).Value

let mapBatch (ct: CancellationToken) (work: 'a -> Task<'b>) (items: 'a array) =
    task {
        let results = Array.zeroCreate<'b> items.Length

        do!
            Parallel.ForAsync(
                0,
                items.Length,
                ParallelOptions(MaxDegreeOfParallelism = 3, CancellationToken = ct),
                fun i _ ->
                    ValueTask(
                        task {
                            let! result = work items[i]
                            results[i] <- result
                        }
                    )
            )

        return results
    }

let private hasPrefix prefixes (path: string) =
    prefixes |> List.exists (fun p -> path.StartsWith(p, StringComparison.OrdinalIgnoreCase))

// Mirror the remote and virtual schemes in app-media-utils.mjs. Return
// the unmodified path so Electron can match the result to its queue entry.
let private skipsFileCheck (path: string) =
    hasPrefix
        [ "http:"; "https:"; "m3u8:"; "mpd:"; "rtsp:"; "rtmp:"; "blob:"
          "bible://"; "song://"; "deck://" ]
        (path.Trim())

// Electron resolves URLs and keeps the original queue entries. Only check
// the current filesystem, even for paths outside the indexed library.
let pathsExist input ct =
    let check (value: J) =
        try
            let file = value.GetValue<string>()
            if String.IsNullOrWhiteSpace file then
                flag false
            else
                stamp file |> ignore
                flag true
        with _ ->
            flag false

    get "paths" input |> nodes |> parallelMap 3 ct check |> arrayJ

let private localFile key item (path: string) =
    try
        let file =
            match get key item with
            | null -> path.Trim()
            | _ -> stringField key item

        if path = "" || String.IsNullOrWhiteSpace file || hasPrefix [ "ems-media://"; "file://" ] file then
            None
        else
            Some(file, stamp file)
    with _ ->
        None

let baselines input ct =
    task {
        let hash = batchHasher ct

        let check entry =
            task {
                let path = stringField "path" entry

                let source =
                    if skipsFileCheck path then
                        None
                    else
                        localFile "fsPath" entry path

                let result = objJ [ "path", str path; "baseline", null ]

                match source with
                | None -> ()
                | Some(file, info) ->
                    let! digest = hash file info

                    match digest with
                    | Some value -> result["baseline"] <- objJ (metadata info @ hashFields value)
                    | None -> ()

                return result
            }

        let! results = get "entries" input |> nodes |> mapBatch ct check
        return arrayJ results
    }

let preflight input ct =
    let hash = batchHasher ct

    let rec check retry item =
        let path = stringField "path" item
        let result status = objJ [ "path", str path; "status", str status ]

        if skipsFileCheck path then
            Task.FromResult(result "ok")
        else
            match localFile "resolvedFsPath" item path with
            | None -> Task.FromResult(result "missing")
            | Some(file, info) ->
                let modified = modifiedTime info

                let report status =
                    let value = result status
                    value["currentSizeBytes"] <- big info.Size
                    value["currentModifiedTime"] <- str modified
                    value["currentMtimeMs"] <- JsonValue.Create(info.MtimeMs)
                    value

                let changed confirmed =
                    let value = report "changed"
                    value["confirmedByHash"] <- flag confirmed
                    value

                match expectedSize item, stringField "modifiedTime" item, storedHash item with
                | None, "", None -> Task.FromResult(report "unverifiable")
                | Some n, _, _ when n <> float info.Size -> Task.FromResult(changed false)
                // A watch may already have observed new bytes with the same
                // timestamp and size. Only trust a complete, undisputed pin.
                | Some _, time, Some _ when retry && time = modified && field "verifyHash" item <> "true" ->
                    Task.FromResult(report "ok")
                | _, time, None when time = modified -> Task.FromResult(report "ok")
                | _, "", None -> Task.FromResult(report "ok")
                | _, _, None -> Task.FromResult(changed false)
                | _, _, Some expected ->
                    task {
                        let! digest = hash file info

                        match digest with
                        // Re-read the path once after a replacement or removal.
                        // An unreadable file cannot confirm a mismatch by hash.
                        | None when retry -> return! check false item
                        | None -> return changed false
                        | Some computed ->
                            let value = if computed = expected then report "ok" else changed true
                            value["currentFileHash"] <- str computed
                            value["currentFileHashAlg"] <- str algorithm
                            return value
                    }

    task {
        let! results = get "items" input |> nodes |> mapBatch ct (check true)
        return arrayJ results
    }
