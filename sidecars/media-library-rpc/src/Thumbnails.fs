namespace Media

open System
open System.IO
open System.Runtime.InteropServices
open System.Security.Cryptography
open System.Text
open System.Threading
open SkiaSharp
open BitMiracle.LibTiff.Classic
open Store

module Thumbnails =
    // Bound native raster memory independently of cache lookups and video work.
    let private decoders =
        new SemaphoreSlim(Math.Clamp(Environment.ProcessorCount, 2, 4))

    let size input =
        let n = integer "size" 512 input
        if n <= 0 then 512 else Math.Clamp(n, 64, 1024)

    let private dimensions width height =
        if width <= 0 || height <= 0 || int64 width * int64 height > 64000000L then
            failwith "Invalid or oversized image"

    let private decode path mime =
        use stream = readFile path

        if mime = "image/tiff" then
            use tif = Tiff.ClientOpen(path, "r", stream, new TiffStream())

            if isNull tif then
                failwith "Invalid TIFF"

            let width = ((tif.GetField TiffTag.IMAGEWIDTH)[0]).ToInt()
            let height = ((tif.GetField TiffTag.IMAGELENGTH)[0]).ToInt()
            dimensions width height
            let pixels = Array.zeroCreate<int> (width * height)

            if not (tif.ReadRGBAImageOriented(width, height, pixels, Orientation.TOPLEFT)) then
                failwith "Invalid TIFF raster"

            let bitmap = new SKBitmap(width, height, SKColorType.Rgba8888, SKAlphaType.Premul)
            Marshal.Copy(pixels, 0, bitmap.GetPixels(), pixels.Length)
            bitmap
        else
            use codec = SKCodec.Create(stream)

            if isNull codec then
                failwith "Unsupported image"

            dimensions codec.Info.Width codec.Info.Height
            SKBitmap.Decode codec

    let private render path mime width output =
        use file = new FileStream(output, FileMode.CreateNew, FileAccess.Write)

        if mime = "image/svg+xml" then
            use source = readFile path
            source.CopyTo file
        else
            use original = decode path mime

            if isNull original then
                failwith "Image decode failed"

            let ratio = min 1.0 (float width / float (max original.Width original.Height))
            let scale v = max 1 (int (float v * ratio))

            use bitmap =
                original.Resize(
                    SKImageInfo(scale original.Width, scale original.Height),
                    SKSamplingOptions(SKCubicResampler.Mitchell)
                )

            use image = SKImage.FromBitmap bitmap
            use data = image.Encode(SKEncodedImageFormat.Jpeg, 88)
            data.SaveTo file

    let generate (database: Database) (posters: Posters) input (ct: CancellationToken) =
        task {
            let id, width = field "itemId" input, size input
            let original = database.Read(fun db -> item db id)

            let unavailable () =
                error "unavailable" "Media file is unavailable"

            let version = field "contentIdentity" original

            let current db =
                count
                    db
                    """SELECT COUNT(*) FROM items i LEFT JOIN sources s ON s.id=i.source_id
                WHERE i.id=$0 AND i.content_identity=$1 AND i.availability='available' AND COALESCE(s.status,'')<>'offline'"""
                    [ id; version ] = 1L

            let path = field "localPath" original

            if field "availability" original <> "available" then
                return unavailable ()
            elif field "kind" original = "video" then
                let! result = posters.Generate path width (asInt64 (get "deadlineMs" input)) ct

                if not (database.Read current) then
                    return unavailable ()
                else
                    return result
            elif field "kind" original <> "image" then
                return error "not_supported" "Unsupported thumbnail type"
            else
                let mime = field "mimeType" original
                let key = String.concat "\u0000" [ id; version; string width ]
                let digest = Encoding.UTF8.GetBytes key |> SHA256.HashData |> Convert.ToHexString
                let suffix = if mime = "image/svg+xml" then ".svg" else ".jpg"
                let output = Path.Combine(database.Cache, digest.ToLowerInvariant() + suffix)
                let temp = output + "." + uid ()

                try
                    try
                        let existing = File.Exists output

                        let cached =
                            existing
                            && database.Read(fun db ->
                                current db
                                && lookup
                                    db
                                    "SELECT cache_path FROM thumbnails WHERE item_id=$0 AND size_class=$1 AND source_fingerprint=$2"
                                    [ id; width; version ] = output)

                        if not existing then
                            do! decoders.WaitAsync ct

                            try
                                if not (File.Exists output) then
                                    render path mime width temp
                            finally
                                decoders.Release() |> ignore

                        let! ok =
                            if cached then
                                System.Threading.Tasks.Task.FromResult(true)
                            else
                                database.Write
                                    (fun w ->
                                        if not (current w.Db) then
                                            false
                                        else
                                            if File.Exists temp then
                                                File.Move(temp, output, true)

                                            w.Invalidate
                                                "item_id=$0 AND size_class=$1 AND cache_path<>$2"
                                                [ id; width; output ]

                                            exec
                                                w.Db
                                                """INSERT OR IGNORE INTO thumbnails(item_id,size_class,cache_path,generation_version,source_fingerprint,created_at)
                                          VALUES($0,$1,$2,1,$3,$4)"""
                                                [ id; width; output; version; now () ]

                                            true)
                                    ct

                        if ok then
                            return objJ [ "ok", flag true; "output", str output; "mtime", big (stamp output).Millis ]
                        else
                            return unavailable ()
                    with e ->
                        return error "decode_failed" e.Message
                finally
                    try
                        File.Delete temp
                    with _ ->
                        ()
        }
