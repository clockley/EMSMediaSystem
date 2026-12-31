namespace Media

open System
open System.IO
open System.IO.Hashing
open System.Runtime.InteropServices
open System.Text.Json.Nodes
open System.Threading
open System.Threading.Tasks
open Microsoft.Win32.SafeHandles

[<AutoOpen>]
module Common =
    type J = JsonNode
    let str (s: string) : J = JsonValue.Create(s)
    let num (n: int) : J = JsonValue.Create(n)
    let big (n: int64) : J = JsonValue.Create(n)
    let flag (b: bool) : J = JsonValue.Create(b)

    let objJ (pairs: (string * J) list) : J =
        let result = JsonObject()

        for k, v in pairs do
            result[k] <- v

        result

    let arrayJ (items: J seq) : J = JsonArray(Seq.toArray items)
    let strings values = values |> Seq.map str |> arrayJ

    let error code message =
        objJ [ "ok", flag false; "code", str code; "message", str message ]

    let get (name: string) (value: J) =
        match value with
        | :? JsonObject -> value[name]
        | _ -> null

    let text (value: J) =
        if isNull value then "" else value.ToString()

    let field name value = get name value |> text

    let nodes (value: J) =
        match value with
        | :? JsonArray as a -> Seq.toArray a
        | _ -> [||]

    let at (idx: int) (value: J) =
        match value with
        | :? JsonArray as a -> if a.Count > idx then a[idx] else null
        | _ -> if idx = 0 then value else null

    let asInt64 (v: J) =
        match Int64.TryParse(text v) with
        | true, n -> n
        | _ -> 0L

    let integer key defaultValue node =
        match Int32.TryParse(field key node) with
        | true, n -> n
        | _ -> defaultValue

    let now () = DateTime.UtcNow.ToString("O")
    let uid () = Guid.NewGuid().ToString()

    let canonical (p: string) =
        if String.IsNullOrWhiteSpace p then
            invalidArg "path" "path is required"

        Path.TrimEndingDirectorySeparator(Path.GetFullPath p)

    let pathKey (p: string) =
        if OperatingSystem.IsWindows() then
            p.ToLowerInvariant()
        else
            p

    let inside root path =
        let rel = Path.GetRelativePath(root, path)

        not (
            Path.IsPathRooted rel
            || rel = ".."
            || rel.StartsWith(".." + string Path.DirectorySeparatorChar)
        )

    let background (work: unit -> Task) =
        Task.Run(
            Func<Task>(fun () ->
                task {
                    try
                        do! work ()
                    with
                    | :? OperationCanceledException -> ()
                    | e -> eprintfn "media background job: %s" e.Message
                })
        )
        |> ignore

    let parallelMap limit (ct: CancellationToken) f (values: 'a array) =
        let results = Array.zeroCreate values.Length

        Parallel.For(
            0,
            values.Length,
            ParallelOptions(MaxDegreeOfParallelism = limit, CancellationToken = ct),
            fun i -> results[i] <- f values[i]
        )
        |> ignore

        results

    type Stamp =
        { Size: int64
          Modified: DateTime
          MtimeMs: double
          Change: string }

        member s.Millis = DateTimeOffset(s.Modified).ToUnixTimeMilliseconds()
        member s.Identity = $"{s.Size}:{s.Modified.Ticks}:{s.Change}"
        member s.Iso = s.Modified.ToString("O")

    // A FIFO has no distinct FileAttributes value on Linux. Check the file
    // type and use O_NONBLOCK when opening so replacement cannot stall a reader.
    [<DllImport("libc", SetLastError = true)>]
    extern int private statx(int dirfd, string path, int flags, uint32 mask, [<Out>] byte[] info)

    [<DllImport("libc", SetLastError = true, EntryPoint = "open")>]
    extern int private openReadNative(string path, int flags)

    // On Windows, LastWriteTime can be restored by a copy operation.
    // FILE_BASIC_INFO also exposes ChangeTime. Request metadata access only,
    // so the handle is compatible with files currently open in an editor.
    [<DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)>]
    extern SafeFileHandle private CreateFileW(
        string name,
        uint32 access,
        uint32 share,
        nativeint security,
        uint32 operation,
        uint32 attributes,
        nativeint templateFile
    )

    [<DllImport("kernel32.dll", SetLastError = true)>]
    extern bool private GetFileInformationByHandleEx(
        SafeFileHandle file,
        int infoClass,
        [<Out>] byte[] info,
        uint32 length
    )

    let private windowsChange path =
        use handle = CreateFileW(path, 0u, 7u, 0n, 3u, 0u, 0n)
        let info = Array.zeroCreate<byte> 40

        if not handle.IsInvalid && GetFileInformationByHandleEx(handle, 0, info, 40u) then
            $"{BitConverter.ToInt64(info, 0)}:{BitConverter.ToInt64(info, 24)}"
        else
            ""

    // Check file type before opening and again on the open descriptor.
    // Neither a FIFO nor a replacement FIFO may strand a reader.
    let private linuxRegular fd path flags =
        let data = Array.zeroCreate<byte> 256
        // STATX_BASIC_STATS includes mode, inode and nanosecond change time.
        if statx (fd, path, flags, 0x7ffu, data) <> 0 then
            match Marshal.GetLastPInvokeError() with
            | 2
            | 20 -> raise (FileNotFoundException(path))
            | e -> raise (IOException($"Cannot stat {path} (errno {e})"))

        if (BitConverter.ToUInt16(data, 28) &&& 0xf000us) <> 0x8000us then
            raise (FileNotFoundException("Not a regular file", path))

        data

    let directoryId (path: string) =
        if OperatingSystem.IsLinux() then
            let data = Array.zeroCreate<byte> 256

            if statx (-100, path, 0, 0x100u, data) <> 0 then
                raise (DirectoryNotFoundException path)

            BitConverter.ToInt64(data, 32) // stx_ino
        else
            Directory.GetCreationTimeUtc(path).Ticks

    let stamp (path: string) =
        // Native APIs otherwise truncate a path at an embedded NUL.
        if path.Contains('\000') then invalidArg "path" "Invalid file path"
        if OperatingSystem.IsLinux() then
            let data = linuxRegular -100 path 0

            let seconds = BitConverter.ToInt64(data, 112)
            let nanos = BitConverter.ToUInt32(data, 120)
            let modified = DateTimeOffset.FromUnixTimeSeconds(seconds).UtcDateTime

            { Size = BitConverter.ToInt64(data, 40)
              Modified = modified.AddTicks(int64 (nanos / 100u))
              MtimeMs = float seconds * 1000.0 + float nanos / 1e6
              Change =
                $"{BitConverter.ToInt64(data, 32)}:{BitConverter.ToInt64(data, 96)}:{BitConverter.ToUInt32(data, 104)}" }
        else
            let file = FileInfo path

            if file.Attributes.HasFlag(FileAttributes.Directory) then
                raise (FileNotFoundException("Not a regular file", path))

            { Size = file.Length
              Modified = file.LastWriteTimeUtc
              MtimeMs = (file.LastWriteTimeUtc - DateTime.UnixEpoch).TotalMilliseconds
              Change =
                if OperatingSystem.IsWindows() then
                    windowsChange path
                else
                    "" }

    let readFile (path: string) =
        if path.Contains('\000') then invalidArg "path" "Invalid file path"
        if OperatingSystem.IsLinux() then
            let fd = openReadNative (path, 0x80800)

            if fd < 0 then
                raise (IOException($"Cannot open {path} (errno {Marshal.GetLastPInvokeError()})"))

            let handle = new SafeFileHandle(nativeint fd, true)

            try
                linuxRegular fd "" 0x1000 |> ignore

                new FileStream(handle, FileAccess.Read, 65536, false)
            with _ ->
                handle.Dispose()
                reraise ()
        else
            new FileStream(
                path,
                FileMode.Open,
                FileAccess.Read,
                FileShare.ReadWrite ||| FileShare.Delete,
                65536,
                FileOptions.Asynchronous ||| FileOptions.SequentialScan
            )

    let hashFile (path: string) (ct: CancellationToken) =
        task {
            use file = readFile path
            let hash = XxHash3()
            do! hash.AppendAsync(file, ct)
            return hash.GetCurrentHashAsUInt64().ToString("x16")
        }

    // A rename can leave the open stream reading the old inode. Only bind
    // the digest to a pathname if it still has the version we observed.
    let hashVersion path expected ct =
        task {
            let! digest = hashFile path ct
            if stamp path <> expected then
                raise (IOException("Media source changed while hashing"))
            return digest
        }

    let classify (path: string) =
        match Path.GetExtension(path).ToLowerInvariant() with
        | ".bmp" -> Some("image", "image/bmp")
        | ".gif" -> Some("image", "image/gif")
        | ".heic" -> Some("image", "image/heic")
        | ".jpeg" -> Some("image", "image/jpeg")
        | ".jpg" -> Some("image", "image/jpeg")
        | ".png" -> Some("image", "image/png")
        | ".svg" -> Some("image", "image/svg+xml")
        | ".tif" -> Some("image", "image/tiff")
        | ".tiff" -> Some("image", "image/tiff")
        | ".webp" -> Some("image", "image/webp")
        | ".avi" -> Some("video", "video/x-msvideo")
        | ".m4v" -> Some("video", "video/x-m4v")
        | ".mkv" -> Some("video", "video/x-matroska")
        | ".mov" -> Some("video", "video/quicktime")
        | ".mp4" -> Some("video", "video/mp4")
        | ".mpeg" -> Some("video", "video/mpeg")
        | ".mpg" -> Some("video", "video/mpeg")
        | ".ogv" -> Some("video", "video/ogg")
        | ".webm" -> Some("video", "video/webm")
        | ".wmv" -> Some("video", "video/x-ms-wmv")
        | ".aac" -> Some("audio", "audio/aac")
        | ".flac" -> Some("audio", "audio/flac")
        | ".m4a" -> Some("audio", "audio/mp4")
        | ".mp3" -> Some("audio", "audio/mpeg")
        | ".oga" -> Some("audio", "audio/ogg")
        | ".ogg" -> Some("audio", "audio/ogg")
        | ".opus" -> Some("audio", "audio/opus")
        | ".wav" -> Some("audio", "audio/wav")
        | ".wma" -> Some("audio", "audio/x-ms-wma")
        | ".pptx" -> Some("presentation", "application/vnd.openxmlformats-officedocument.presentationml.presentation")
        | ".ppt" -> Some("presentation", "application/vnd.ms-powerpoint")
        | _ -> None
