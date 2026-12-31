module Media.Staging

open System
open System.Collections.Generic
open System.IO
open System.Runtime.InteropServices
open System.Text.Json.Nodes
open System.Threading
open Microsoft.Win32.SafeHandles

let private invalidNameChars = Path.GetInvalidFileNameChars()

let private isId (value: string) =
    value.Length = 16 && Seq.forall Char.IsAsciiHexDigit value

// Match staging-index.mjs. A snapshot is a digest with at most one extension.
// Never accept a destination path, an index file, or a partial copy.
let private snapshotId (name: string) =
    if name.Length < 16 || name.IndexOfAny(invalidNameChars) >= 0 then
        None
    elif name.Length <> 16 && (name.Length < 18 || name[16] <> '.' || name.IndexOf('.', 17) >= 0) then
        None
    else
        let id = name.Substring(0, 16)
        if isId id then Some(id.ToLowerInvariant()) else None

let private stagingDir input = canonical (MediaChecks.stringField "stagingDir" input)

let private destination input =
    let name = MediaChecks.stringField "fileName" input
    match snapshotId name with
    | None -> invalidArg "fileName" "Invalid staged snapshot name"
    | Some id -> Path.Combine(stagingDir input, name), id

let private existing (path: string) =
    try
        if File.GetAttributes(path).HasFlag(FileAttributes.ReparsePoint) then None
        else Some(stamp path)
    with _ ->
        None

// The ordered staging lane owns this cache. A competing file must not
// become trusted on a later lookup just because it now exists. Recheck
// the staged bytes on first reuse or after the file identity changes.
let private verified = Dictionary<string, Stamp>()

let private matches path id info ct =
    task {
        match verified.TryGetValue path with
        | true, known when known = info -> return true
        | _ ->
            let! digest = hashVersion path info ct
            if digest = id then
                if verified.Count >= 4096 then verified.Clear()
                verified[path] <- info
            return digest = id
    }

let stat input ct =
    task {
        let path, id = destination input
        match existing path with
        | None -> return null
        | Some info ->
            try
                let! valid = matches path id info ct
                if not valid then
                    return null
                else
                    return objJ [
                        "stagedPath", str path
                        "info", objJ [ "size", big info.Size; "mtimeMs", JsonValue.Create(info.MtimeMs) ]
                    ]
            with
            // Loss of the staged copy during verification must still allow
            // the normal linked-source fallback. Propagate cancellation.
            | :? IOException
            | :? UnauthorizedAccessException -> return null
    }

// Match Node's COPYFILE_FICLONE. Some ZFS mounts decline the ioctl but
// support in-kernel copies. Explicit offsets leave both streams at zero
// for the portable fallback if the filesystem declines a range.
[<DllImport("libc")>]
extern int private ioctl(SafeFileHandle destination, unativeint request, SafeFileHandle source)

[<DllImport("libc")>]
extern nativeint private copy_file_range(
    SafeFileHandle src, int64& srcOffset, SafeFileHandle dst, int64& dstOffset, unativeint count, uint32 flags
)

let private copyLinux (src: FileStream) (dst: FileStream) (ct: CancellationToken) =
    if ioctl(dst.SafeFileHandle, 0x40049409un, src.SafeFileHandle) = 0 then // FICLONE
        true
    else
        let size = src.Length
        let mutable srcOffset = 0L
        let mutable dstOffset = 0L
        let mutable supported = true
        while supported && srcOffset < size do
            ct.ThrowIfCancellationRequested()
            let count = min (size - srcOffset) (64L * 1024L * 1024L)
            supported <-
                copy_file_range(src.SafeFileHandle, &srcOffset, dst.SafeFileHandle, &dstOffset, unativeint count, 0u) > 0n
        if not supported && dstOffset > 0L then dst.SetLength(0L)
        supported

let private copy source target (ct: CancellationToken) =
    task {
        use src = readFile source
        use dst = new FileStream(target, FileMode.CreateNew, FileAccess.Write, FileShare.None, 65536, true)
        if not (OperatingSystem.IsLinux() && copyLinux src dst ct) then
            do! src.CopyToAsync(dst, ct)
    }

let private remove path =
    verified.Remove path |> ignore
    try File.Delete path
    with e -> eprintfn "Failed to remove staged file %s: %s" path e.Message

let private probePrefix = ".ems-reflink-probe"

let probe input ct =
    task {
        let name = Path.Combine(stagingDir input, $"{probePrefix}-{Guid.NewGuid():N}")
        let src, dst = name + "-src", name + "-dst"
        try
            File.WriteAllText(src, "x")
            do! copy src dst ct
            return flag true
        finally
            remove src
            remove dst
    }

let ensure input (ct: CancellationToken) =
    task {
        let path, id = destination input
        let verify info =
            task {
                let! valid = matches path id info ct
                if not valid then failwith "Conflicting staged snapshot has different contents"
            }
        match existing path with
        | Some info -> do! verify info
        | None ->
            let source = MediaChecks.stringField "sourcePath" input
            if String.IsNullOrWhiteSpace source || source.Contains('\000') then
                invalidArg "sourcePath" "Invalid media source path"
            let dir = Path.GetDirectoryName path
            Directory.CreateDirectory(dir) |> ignore
            let tmp = Path.Combine(dir, $".ems-stage-{Guid.NewGuid():N}.tmp")
            try
                do! copy source tmp ct
                let! digest = hashVersion tmp (stamp tmp) ct
                if digest <> id then
                    failwith "Media source changed while its staged snapshot was being created"
                ct.ThrowIfCancellationRequested()
                try
                    File.Move(tmp, path, false)
                with :? IOException as error ->
                    // A second publisher may have won the rename. Its name
                    // alone cannot establish that it published our bytes.
                    match existing path with
                    | None -> raise error
                    | Some info -> do! verify info
            finally
                remove tmp
        return str path
    }

// Only the JS index decides eligibility. Scan once for all extensions of
// those IDs and never descend into directories.
let delete input (ct: CancellationToken) =
    let ids = HashSet<string>(StringComparer.OrdinalIgnoreCase)
    for node in get "snapshotIds" input |> nodes do
        let id = if isNull node then "" else node.GetValue<string>()
        if not (isId id) then invalidArg "snapshotIds" "Invalid staged snapshot ID"
        ids.Add id |> ignore

    let probes = field "removeProbes" input = "true"
    let dir = stagingDir input
    try
        for path in Directory.EnumerateFiles dir do
            ct.ThrowIfCancellationRequested()
            let name = Path.GetFileName path
            if (probes && name.StartsWith(probePrefix, StringComparison.Ordinal))
               || (snapshotId name |> Option.exists ids.Contains) then
                remove path
    with :? DirectoryNotFoundException -> ()
    flag true
