using System.Net;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace WebBibleRpc;

internal sealed class WorkerClient(bool allowLoopback) : IDisposable
{
    private const int EnrollmentLimit = 4096;
    private const string AuthenticationError = "Bible Worker authorization expired or was rejected; automatic reconnect is required.";
    private readonly HttpClient client = new(new SocketsHttpHandler
    {
        AllowAutoRedirect = false,
        UseCookies = false,
        MaxResponseDrainSize = 0
    });

    public void Dispose() => client.Dispose();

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

    public Task<T> Post<T>(Credential credentials, string operation, WorkerRequest body, Func<JsonElement, T> parse) =>
        Send(credentials.Origin, credentials, operation, body, parse);

    private static RpcError InvalidResponse(bool enrollment) => RpcError.Runtime(enrollment
        ? "Invalid enrollment response from Bible Worker." : "Invalid response from Bible Worker.");

    private async Task<T> Send<T>(string origin, Credential? auth, string operation, WorkerRequest body, Func<JsonElement, T> parse)
    {
        bool enrollment = operation == "enroll";
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(12));
        var ct = timeout.Token;
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, $"{origin}/v1/{operation}");
            request.Content = new ByteArrayContent(JsonSerializer.SerializeToUtf8Bytes(body, WireJson.Default.WorkerRequest));
            request.Content.Headers.ContentType = new("application/json");
            request.Headers.Accept.Add(new("application/json"));
            request.Headers.UserAgent.ParseAdd("EMS-WebBible-Sidecar/1.0 (+https://ems.church)");
            request.Headers.CacheControl = new() { NoStore = true };
            if (auth != null)
            {
                request.Headers.Add("X-EMS-Device", auth.DeviceId);
                request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", Encoding.ASCII.GetString(auth.Token.Bytes));
            }
            using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct);
            int status = (int)response.StatusCode;
            if (status == 401)
                throw new RpcError(-32001, enrollment ? "Bible Worker enrollment credentials were rejected." : AuthenticationError);
            if (enrollment && status != 200)
                throw RpcError.Runtime($"Bible Worker enrollment failed (HTTP {status}).");
            if (!response.IsSuccessStatusCode)
                throw await WorkerError(response, auth!, ct);

            try
            {
                if (enrollment)
                {
                    var headers = response.Content.Headers;
                    if (!string.Equals(headers.ContentType?.MediaType, "application/json", StringComparison.OrdinalIgnoreCase) ||
                        headers.ContentLength > EnrollmentLimit)
                        throw InvalidResponse(true);
                    // Bound chunked and lengthless responses too. Never buffer an enrollment error body.
                    var buffer = new byte[EnrollmentLimit + 1];
                    try
                    {
                        using var stream = await response.Content.ReadAsStreamAsync(ct);
                        int count = await stream.ReadAtLeastAsync(buffer, buffer.Length, throwOnEndOfStream: false, ct);
                        if (count > EnrollmentLimit) throw InvalidResponse(true);
                        using var json = JsonDocument.Parse(buffer.AsMemory(0, count));
                        return parse(json.RootElement);
                    }
                    finally { CryptographicOperations.ZeroMemory(buffer); }
                }
                using var content = await response.Content.ReadAsStreamAsync(ct);
                using var document = await JsonDocument.ParseAsync(content, cancellationToken: ct);
                return parse(document.RootElement);
            }
            catch (Exception ex) when (ex is JsonException or InvalidOperationException or KeyNotFoundException or FormatException or IOException)
            {
                throw InvalidResponse(enrollment);
            }
        }
        catch (Exception ex) when (ex is HttpRequestException or OperationCanceledException or IOException or UriFormatException)
        {
            throw RpcError.Runtime(enrollment ? "Could not reach the Bible Worker for enrollment." : "Could not reach the ems.church Bible Worker.");
        }
    }

    private static async Task<RpcError> WorkerError(HttpResponseMessage response, Credential auth, CancellationToken ct)
    {
        if (response.StatusCode == HttpStatusCode.TooManyRequests)
            return RpcError.Runtime("Bible Worker request limit reached. Please wait a moment.");
        try
        {
            using var stream = await response.Content.ReadAsStreamAsync(ct);
            using var document = await JsonDocument.ParseAsync(stream, cancellationToken: ct);
            string? message = document.RootElement.Field("error").StringValue();
            if (!string.IsNullOrEmpty(message) && Encoding.UTF8.GetBytes(message).AsSpan().IndexOf(auth.Token.Bytes) < 0)
                return RpcError.Runtime(message);
        }
        catch (JsonException) { }
        return RpcError.Runtime(response.StatusCode == HttpStatusCode.Forbidden
            ? "Translation or location unavailable." : $"Bible Worker request failed (HTTP {(int)response.StatusCode}).");
    }
}
