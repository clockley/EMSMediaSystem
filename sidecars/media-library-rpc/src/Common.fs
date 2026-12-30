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
          Modified: DateTime }

        member s.Millis = DateTimeOffset(s.Modified).ToUnixTimeMilliseconds()
        member s.Identity = $"{s.Size}:{s.Millis}"
        member s.Iso = s.Modified.ToString("O")

    // A FIFO has no distinct FileAttributes value on Linux. Check the file
    // type and use O_NONBLOCK when opening so replacement cannot stall a reader.
    [<DllImport("libc", SetLastError = true)>]
    extern int private statx(int dirfd, string path, int flags, uint32 mask, [<Out>] byte[] info)

    [<DllImport("libc", SetLastError = true, EntryPoint = "open")>]
    extern int private openReadNative(string path, int flags)

    let private regular fd path flags =
        if not (OperatingSystem.IsLinux()) then
            true
        else
            let data = Array.zeroCreate<byte> 256

            if statx (fd, path, flags, 1u, data) <> 0 then
                match Marshal.GetLastPInvokeError() with
                | 2
                | 20 -> raise (FileNotFoundException(path))
                | e -> raise (IOException($"Cannot stat {path} (errno {e})"))

            (BitConverter.ToUInt16(data, 28) &&& 0xf000us) = 0x8000us

    let directoryId (path: string) =
        if OperatingSystem.IsLinux() then
            let data = Array.zeroCreate<byte> 256

            if statx (-100, path, 0, 0x100u, data) <> 0 then
                raise (DirectoryNotFoundException path)

            BitConverter.ToInt64(data, 32) // stx_ino
        else
            Directory.GetCreationTimeUtc(path).Ticks

    let stamp (path: string) =
        let file = FileInfo path

        if not (regular -100 path 0) || file.Attributes.HasFlag(FileAttributes.Directory) then
            raise (FileNotFoundException("Not a regular file", path))

        { Size = file.Length
          Modified = file.LastWriteTimeUtc }

    let readFile (path: string) =
        if OperatingSystem.IsLinux() then
            let fd = openReadNative (path, 0x80800)

            if fd < 0 then
                raise (IOException($"Cannot open {path} (errno {Marshal.GetLastPInvokeError()})"))

            let handle = new SafeFileHandle(nativeint fd, true)

            try
                if not (regular fd "" 0x1000) then
                    raise (IOException("Not a regular file"))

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
