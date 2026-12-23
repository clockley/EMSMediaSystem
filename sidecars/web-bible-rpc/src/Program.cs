using Ems.Keyring;
using System.Buffers;
using System.Globalization;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using WebBibleRpc;

CultureInfo.CurrentCulture = CultureInfo.InvariantCulture;
bool allowLoopback = args.Contains("--allow-loopback-http");
var credentials = new CredentialStore(Environment.GetEnvironmentVariable("EMS_BIBLE_PROFILE_DIR"),
    allowLoopback, NativeKeyring.Create());
if (args is ["--signing-public-key"])
{
    try
    {
        using var key = credentials.OpenSigningKey();
        Console.WriteLine(RequestSigner.PublicKeyId(key));
    }
    catch (RpcError error)
    {
        Console.Error.WriteLine(error.Message);
        Environment.ExitCode = 1;
    }
    return;
}
using var provider = new ApiBibleProvider(allowLoopback, credentials);
var server = new RpcServer(credentials, provider);
using var input = Console.OpenStandardInput();
using var output = Console.OpenStandardOutput();
try { await server.Run(input, output); }
catch (IOException) { /* The parent closed its pipe. */ }

namespace WebBibleRpc
{
    internal sealed partial class RpcServer
    {
        // Keep raw UTF-8 lines out of immutable strings. Dispatch in order so configuration
        // changes, reads and usage reports never race each other.
        public async Task Run(Stream input, Stream output)
        {
            const int maxRequestBytes = 64 * 1024;
            byte[] buffer = new byte[8192];
            var line = new ArrayBufferWriter<byte>(8192);
            var response = new ArrayBufferWriter<byte>(8192);
            bool oversized = false;
            try
            {
                while (true)
                {
                    int count = await input.ReadAsync(buffer);
                    int start = 0;
                    do
                    {
                        int end = Array.IndexOf(buffer, (byte)'\n', start, count - start);
                        int length = (end < 0 ? count : end) - start;
                        oversized |= line.WrittenCount + length > maxRequestBytes;
                        if (!oversized) line.Write(buffer.AsSpan(start, length));
                        CryptographicOperations.ZeroMemory(buffer.AsSpan(start, length));
                        if (end < 0 && count != 0) break;
                        if (oversized || line.WrittenSpan.IndexOfAnyExcept(" \t\r"u8) >= 0)
                        {
                            if (oversized)
                                response.Write("""{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Request too large"}}"""u8);
                            else
                                await Respond(line.WrittenMemory, response);
                            response.Write("\n"u8);
                            await output.WriteAsync(response.WrittenMemory);
                            await output.FlushAsync();
                            response.Clear();
                            if (response.Capacity > 256 * 1024) response = new(8192);
                        }
                        oversized = false;
                        line.Clear();
                        start = end + 1;
                    } while (start < count);
                    if (count == 0) break;
                }
            }
            finally
            {
                line.Clear();
                response.Clear();
                CryptographicOperations.ZeroMemory(buffer);
            }
        }

        private async Task Respond(ReadOnlyMemory<byte> line, ArrayBufferWriter<byte> response)
        {
            JsonDocument? document = null;
            JsonElement id = default;
            object? result = null;
            RpcError? error = null;
            try
            {
                document = JsonDocument.Parse(line);
                var request = document.RootElement;
                var method = request.Field("method").StringValue();
                var protocol = request.Field("jsonrpc");
                if (method == null || (!protocol.IsMissing() && protocol.ValueKind != JsonValueKind.String))
                    throw new JsonException();
                var requestId = request.Field("id");
                if (requestId.ValueKind is not (JsonValueKind.Undefined or JsonValueKind.Null or
                    JsonValueKind.Number or JsonValueKind.String)) throw new RpcError(-32600, "Invalid request ID.");
                // JsonDocument defers decoding escaped strings. Validate before
                // dispatch so a malformed ID cannot throw during response writing.
                if (requestId.ValueKind == JsonValueKind.String)
                {
                    try { _ = requestId.GetString(); }
                    catch (InvalidOperationException) { throw new RpcError(-32600, "Invalid request ID."); }
                }
                id = requestId;
                result = await Dispatch(method, request.Field("params"));
            }
            catch (JsonException) { error = new(-32700, "Parse error"); }
            catch (RpcError e) { error = e; }
            catch (Exception) { error = RpcError.Runtime("Web Bible request failed."); }

            using (document)
            using (result as IDisposable)
            using (var writer = new Utf8JsonWriter(response))
            {
                writer.WriteStartObject();
                writer.WriteString("jsonrpc", "2.0");
                writer.WritePropertyName("id");
                if (id.IsMissing()) writer.WriteNullValue();
                else id.WriteTo(writer);
                if (error != null)
                {
                    writer.WriteStartObject("error");
                    writer.WriteNumber("code", error.Code);
                    writer.WriteString("message", error.Message);
                    writer.WriteEndObject();
                }
                else
                {
                    writer.WritePropertyName("result");
                    if (result == null) writer.WriteNullValue();
                    else JsonSerializer.Serialize(writer, result, result.GetType(), WireJson.Default);
                }
                writer.WriteEndObject();
            }
        }
    }
}
