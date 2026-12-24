using System.Buffers;
using System.Diagnostics;
using System.Net;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace WebBibleRpc;

internal sealed class WorkerClient(bool allowLoopback, CredentialStore credentials,
    ProofOfWork work, HttpMessageHandler handler) : IDisposable
{
    public WorkerClient(bool allowLoopback, CredentialStore credentials)
        : this(allowLoopback, credentials, new(), new SocketsHttpHandler
        {
            AllowAutoRedirect = false,
            UseCookies = false,
            MaxResponseDrainSize = 0
        }) { }

    private string? access;

    public void SetAccess(string? grant)
    {
        if (grant != null && (grant.Length is 0 or > 2048 ||
            !grant.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '-' or '.')))
            throw RpcError.Invalid("Invalid Web Bible access grant.");
        access = grant;
    }

    public void ClearProofs() => work.Clear();
    private readonly RequestSigner signer = new(credentials, allowLoopback);
    private const int EnrollmentLimit = 4096;
    private const int DeviceListLimit = 64 * 1024;
    private const string AuthenticationError = "Bible Worker authorization expired or was rejected; automatic reconnect is required.";
    private const string RemovedDeviceError = "This computer was removed from your EMS account.";
    private const string SeatLimitError = "Your plan's device limit is full. Remove an unused computer in Preferences.";
    private readonly HttpClient client = new(handler);

    public void Dispose()
    {
        client.Dispose();
        signer.Dispose();
        work.Dispose();
    }

    public async Task<Credential> Enroll(JsonElement options)
    {
        var invalid = RpcError.Invalid("Invalid enrollment options; expected {origin, token?, deviceId?}.");
        if (options.ValueKind != JsonValueKind.Object) throw invalid;
        var keys = new HashSet<string>();
        foreach (var property in options.EnumerateObject())
            if (property.Name is not ("origin" or "token" or "deviceId") || !keys.Add(property.Name)) throw invalid;

        string origin;
        try { origin = Validation.Origin(options.Field("origin").StringValue(), allowLoopback, strict: true); }
        catch (RpcError) { throw invalid; }

        string? device = null;
        if (keys.Contains("token") || keys.Contains("deviceId"))
            device = Validation.DeviceId(options.Field("deviceId").StringValue()) ?? throw invalid;

        using var renewal = device == null ? null : new Credential(origin, SecretToken.Read(options.Field("token"), invalid), device);
        return await Send(origin, renewal, "enroll", new(), root =>
        {
            var bad = InvalidResponse(true);
            if (root.ValueKind != JsonValueKind.Object) throw bad;
            var seen = new HashSet<string>();
            foreach (var property in root.EnumerateObject())
                if (!seen.Add(property.Name)) throw bad;

            string id = Validation.DeviceId(root.Field("deviceId").StringValue()) ?? throw bad;
            long expires = root.GetProperty("expiresAt").GetInt64();
            if (root.Field("tokenType").StringValue() != "Bearer" || device != null && device != id ||
                expires <= DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() || expires > 9_007_199_254_740_991)
                throw bad;
            return new Credential(origin, SecretToken.Read(root.Field("accessToken"), bad), id, "Bearer", expires);
        });
    }

    public Task<AccountDevicesResult> ListDevices(string origin, CancellationToken cancellation = default)
    {
        string validated = Validation.Origin(origin, allowLoopback, strict: true);
        return Send(validated, null, "devices", new(), ParseAccountDevices, cancellation);
    }

    public Task<AccountDevicesResult> RemoveDevice(string origin, string deviceId, CancellationToken cancellation = default)
    {
        string validated = Validation.Origin(origin, allowLoopback, strict: true);
        string normalized = Validation.DeviceId(deviceId) ?? throw RpcError.Invalid("Invalid EMS device ID.");
        return Send(validated, null, "devices/remove", new(DeviceId: normalized), root =>
        {
            var result = ParseAccountDevices(root);
            if (result.Removed != true || result.RemovedCurrent == null ||
                result.Devices.Any(d => d.DeviceId == normalized || result.RemovedCurrent == true && d.Current))
                throw InvalidResponse(false);
            return result;
        }, cancellation);
    }

    private static AccountDevicesResult ParseAccountDevices(JsonElement root)
    {
        var bad = InvalidResponse(false);
        if (root.ValueKind != JsonValueKind.Object) throw bad;
        int seats = root.GetProperty("seats").GetInt32();
        int removalsUsed = root.GetProperty("removalsUsed").GetInt32();
        int removalsLimit = root.GetProperty("removalsLimit").GetInt32();
        int removalWindowDays = root.GetProperty("removalWindowDays").GetInt32();
        if (seats < 1 || removalsUsed < 0 || removalsLimit < 0 || removalWindowDays < 1) throw bad;
        long? nextRemovalAt = null;
        if (root.TryGetProperty("nextRemovalAt", out var nextProp) && nextProp.ValueKind != JsonValueKind.Null)
        {
            if (nextProp.ValueKind != JsonValueKind.Number) throw bad;
            nextRemovalAt = nextProp.GetInt64();
        }
        var devicesElement = root.GetProperty("devices");
        if (devicesElement.ValueKind != JsonValueKind.Array) throw bad;
        var devices = new List<AccountDevice>();
        foreach (var item in devicesElement.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object) throw bad;
            string deviceId = Validation.DeviceId(item.Field("deviceId").StringValue()) ?? throw bad;
            long firstSeen = item.GetProperty("firstSeen").GetInt64();
            long lastSeen = item.GetProperty("lastSeen").GetInt64();
            string country = item.Field("country").StringValue() ?? throw bad;
            bool current = item.GetProperty("current").GetBoolean();
            devices.Add(new(deviceId, firstSeen, lastSeen, country, current));
        }
        bool? removed = root.TryGetProperty("removed", out var removedProp) ? removedProp.GetBoolean() : null;
        bool? removedCurrent = root.TryGetProperty("removedCurrent", out var currentProp) ? currentProp.GetBoolean() : null;
        return new(seats, removalsUsed, removalsLimit, removalWindowDays, nextRemovalAt, [.. devices], removed, removedCurrent);
    }

    public Task<T> Post<T>(Credential credentials, string operation, WorkerRequest body, Func<JsonElement, T> parse,
        CancellationToken cancellation = default) =>
        Send(credentials.Origin, credentials, operation, body, parse, cancellation);

    private static RpcError InvalidResponse(bool enrollment) => RpcError.Runtime(enrollment
        ? "Invalid enrollment response from Bible Worker." : "Invalid response from Bible Worker.");

    private async Task<(HttpResponseMessage, string)> SendWithProof(string origin, Credential? auth,
        string operation, byte[] payload, CancellationTokenSource timeout)
    {
        var scope = operation == "enroll" && auth != null ? "renew" : operation;
        var device = auth?.DeviceId ?? "";
        var ct = timeout.Token;
        var remaining = TimeSpan.FromSeconds(12);
        var solution = await work.Take(origin, device, scope, ct);
        for (int attempt = 0; ; attempt++)
        {
            var started = Stopwatch.GetTimestamp();
            timeout.CancelAfter(remaining);
            using var request = new HttpRequestMessage(HttpMethod.Post, $"{origin}/v1/{operation}");
            if (origin != Validation.DefaultOrigin && !(allowLoopback && request.RequestUri!.IsLoopback))
                throw RpcError.Invalid("Invalid Web Bible service address.");
            request.Content = new ByteArrayContent(payload);
            request.Content.Headers.ContentType = new("application/json");
            request.Headers.Accept.Add(new("application/json"));
            request.Headers.UserAgent.ParseAdd("EMS-WebBible-Sidecar/1.0 (+https://ems.church)");
            request.Headers.CacheControl = new() { NoStore = true };
            if (auth != null)
            {
                request.Headers.Add("X-EMS-Device", auth.DeviceId);
                request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", Encoding.ASCII.GetString(auth.Token.Bytes));
            }
            if (operation != "view" && access != null)
                request.Headers.Add("X-EMS-Access", access);
            if (solution != null) request.Headers.Add("X-EMS-Altcha", solution);
            var keyId = signer.Sign(request, payload);
            var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct);
            if (response.StatusCode != HttpStatusCode.PreconditionRequired || scope == "view") return (response, keyId);
            // Re-sign the retry with a new nonce. Never retry a completed operation
            // or loop on invalid challenges. All attempts share one HTTP deadline.
            using (response)
            {
                if (attempt >= 2 || !work.Prepare(response, origin, keyId, device, scope))
                    throw RpcError.Runtime("Bible Worker could not verify this request. Please try again.");
            }
            // Pause the shared HTTP budget during local solving. The caller's
            // cancellation token and the challenge expiry still apply.
            timeout.CancelAfter(Timeout.InfiniteTimeSpan);
            remaining -= Stopwatch.GetElapsedTime(started);
            if (remaining <= TimeSpan.Zero)
            {
                work.Discard(origin, device, scope);
                throw new OperationCanceledException(ct);
            }
            solution = await work.Take(origin, device, scope, ct);
            if (solution == null) throw RpcError.Runtime("Bible Worker verification timed out. Please try again.");
        }
    }

    private async Task<T> Send<T>(string origin, Credential? auth, string operation, WorkerRequest body,
        Func<JsonElement, T> parse, CancellationToken cancellation = default)
    {
        bool enrollment = operation == "enroll";
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
        var ct = timeout.Token;
        byte[] payload = JsonSerializer.SerializeToUtf8Bytes(body, WireJson.Default.WorkerRequest);
        try
        {
            var (message, keyId) = await SendWithProof(origin, auth, operation, payload, timeout);
            using var response = message;
            int status = (int)response.StatusCode;
            if (status == 402)
                throw new RpcError(-32003, "Web Bibles requires an active EMS subscription. Refresh access in Preferences.");
            if (status == 401)
                throw new RpcError(-32001, enrollment ? "Bible Worker enrollment credentials were rejected." : AuthenticationError);
            if (enrollment && status is not (200 or 403))
                throw RpcError.Runtime($"Bible Worker enrollment failed (HTTP {status}).");
            if (!response.IsSuccessStatusCode)
            {
                var error = await WorkerError(response, ct);
                if (status == 403 && error.Message == RemovedDeviceError)
                    throw new RpcError(-32004, error.Message);
                if (status == 403 && error.Message == SeatLimitError)
                    throw new RpcError(-32005, error.Message);
                throw error;
            }

            string? preparing = null;
            try
            {
                if (enrollment && !string.Equals(response.Content.Headers.ContentType?.MediaType,
                    "application/json", StringComparison.OrdinalIgnoreCase)) throw InvalidResponse(true);
                int limit = operation switch
                {
                    "enroll" or "view" => EnrollmentLimit,
                    "devices" or "devices/remove" => DeviceListLimit,
                    "versions" => 8 * 1024 * 1024,
                    _ => 2 * 1024 * 1024
                };
                ct.ThrowIfCancellationRequested();
                // ResponseHeadersRead lets the next solve overlap the body
                // transfer and parsing. Enrollment must first verify the device.
                bool content = !enrollment && operation is not ("view" or "devices" or "devices/remove");
                if (content && response.Content.Headers.ContentLength.GetValueOrDefault() <= limit)
                {
                    var next = operation switch { "versions" => "books", "books" => "chapter", _ => operation };
                    if (work.Prepare(response, origin, keyId, auth!.DeviceId!, next)) preparing = next;
                }
                var parsed = await ReadJson(response.Content, limit, parse, ct);
                // Parsing is synchronous. A deadline can elapse after the last
                // stream read and must still invalidate a speculative proof.
                if (content) ct.ThrowIfCancellationRequested();
                preparing = null;
                if (parsed is Credential enrolled)
                    work.Prepare(response, origin, keyId, enrolled.DeviceId!, "versions");
                return parsed;
            }
            catch (Exception ex) when (ex is JsonException or InvalidOperationException or KeyNotFoundException or FormatException or IOException)
            {
                throw InvalidResponse(enrollment);
            }
            finally
            {
                if (preparing != null) work.Discard(origin, auth!.DeviceId!, preparing);
            }
        }
        catch (Exception ex) when (ex is HttpRequestException or OperationCanceledException or IOException or UriFormatException)
        {
            throw RpcError.Runtime(enrollment ? "Could not reach the Bible Worker for enrollment." : "Could not reach the ems.church Bible Worker.");
        }
        finally { CryptographicOperations.ZeroMemory(payload); }
    }

    // Content-Length can be missing or inaccurate. Bound actual bytes, including
    // chunked data, and clear pooled buffers before reuse across credentials.
    private static async Task<T> ReadJson<T>(HttpContent content, int limit, Func<JsonElement, T> parse, CancellationToken ct)
    {
        if (content.Headers.ContentLength > limit) throw new JsonException();
        using var stream = await content.ReadAsStreamAsync(ct);
        byte[] buffer = ArrayPool<byte>.Shared.Rent(Math.Min(limit, 8192));
        try
        {
            int length = 0;
            while (length < limit)
            {
                if (length == buffer.Length)
                {
                    var larger = ArrayPool<byte>.Shared.Rent(Math.Min(limit, length * 2));
                    buffer.CopyTo(larger, 0);
                    ArrayPool<byte>.Shared.Return(buffer, clearArray: true);
                    buffer = larger;
                }
                int available = Math.Min(buffer.Length, limit) - length;
                int count = await stream.ReadAsync(buffer.AsMemory(length, available), ct);
                if (count == 0) break;
                length += count;
            }
            // Probe for overflow without doubling a full multi-megabyte buffer.
            if (length == limit && await stream.ReadAsync(new byte[1], ct) != 0) throw new JsonException();
            using var document = JsonDocument.Parse(buffer.AsMemory(0, length));
            return parse(document.RootElement);
        }
        finally { ArrayPool<byte>.Shared.Return(buffer, clearArray: true); }
    }

    private static async Task<RpcError> WorkerError(HttpResponseMessage response, CancellationToken ct)
    {
        // Only known, static messages may pass through to Electron and its logs.
        try
        {
            var message = await ReadJson(response.Content, 4096, r => r.Field("error").StringValue(), ct);
            if (message is "No translations enabled here." or "Translation unavailable." or
                "Invalid or expired view." or "Invalid search query." or "Invalid chapter." or
                "Enrollment requires a known country." or "Invalid EMS request signature. Update EMS and check the system clock." or
                "API.Bible request timed out. Please try again." or "API.Bible content unavailable." or
                "Bible service temporarily unavailable." or
                SeatLimitError or
                RemovedDeviceError or
                "Device removal limit reached. Try again later." or
                "Device not found.") return RpcError.Runtime(message);
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException) { }
        if (response.StatusCode == HttpStatusCode.TooManyRequests)
            return RpcError.Runtime("Bible Worker request limit reached. Please wait a moment.");
        return RpcError.Runtime(response.StatusCode == HttpStatusCode.Forbidden
            ? "Translation or location unavailable." : $"Bible Worker request failed (HTTP {(int)response.StatusCode}).");
    }
}
