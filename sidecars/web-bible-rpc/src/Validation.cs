using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace WebBibleRpc;

internal static class Validation
{
    public const string DefaultOrigin = "https://bible-api.ems.church";

    public static string? StringValue(this JsonElement element) =>
        element.ValueKind == JsonValueKind.String ? element.GetString() : null;

    public static JsonElement Field(this JsonElement element, string name) =>
        element.ValueKind == JsonValueKind.Object && element.TryGetProperty(name, out var value) ? value : default;

    public static bool IsMissing(this JsonElement element) =>
        element.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined;

    public static bool IsProviderId(string id) =>
        id.Length > 0 && id.All(c => char.IsAsciiLetterLower(c) || char.IsAsciiDigit(c) || c == '-');

    public static string? DeviceId(string? raw) =>
        raw is { Length: 36 } && Guid.TryParseExact(raw, "D", out var id) &&
        raw.Equals(id.ToString(), StringComparison.OrdinalIgnoreCase) ? id.ToString() : null;

    public static string Origin(string? raw, bool allowLoopback, bool strict = false)
    {
        if (strict && (string.IsNullOrEmpty(raw) || raw == "/" || raw.Length > 2048 || raw.Trim() != raw || raw.EndsWith("//", StringComparison.Ordinal)))
            throw RpcError.Invalid("Invalid Worker origin.");

        string input = (raw ?? "").Trim().TrimEnd('/');
        if (input.Length == 0) return DefaultOrigin;
        int separator = input.IndexOf("://", StringComparison.Ordinal);
        if (separator < 0) throw RpcError.Invalid("Enter an https://*.ems.church Worker origin.");
        string scheme = input[..separator];
        string authority = input[(separator + 3)..];
        if (authority.IndexOfAny(['/', '?', '#', '@']) >= 0)
            throw RpcError.Invalid("Worker origin must contain only scheme and host (e.g. https://bible-api.ems.church).");

        string[] parts = authority.Split(':', 2);
        string host = parts[0].ToLowerInvariant();
        ushort port = 0;
        if (parts.Length == 2 && (!ushort.TryParse(parts[1], NumberStyles.None, CultureInfo.InvariantCulture, out port) || port == 0))
            throw RpcError.Invalid("Invalid port in Worker origin.");

        // Validate the original authority before any URL parser can normalize it.
        if (scheme == "https")
        {
            if ((host != "ems.church" && !host.EndsWith(".ems.church", StringComparison.Ordinal)) ||
                host.Length > 253 || !parts[0].All(c => char.IsAsciiLetterOrDigit(c) || c is '.' or '-') ||
                host.Split('.').Any(label => label.Length is 0 or > 63 || label[0] == '-' || label[^1] == '-'))
                throw RpcError.Invalid("Worker origin must use the ems.church domain (e.g. https://bible-api.ems.church).");
            if (port == 443) port = 0;
        }
        else if (scheme != "http" || !allowLoopback || host != "127.0.0.1")
            throw RpcError.Invalid("Worker origin must use HTTPS on ems.church (https://bible-api.ems.church).");

        return $"{scheme}://{host}" + (port == 0 ? "" : $":{port}");
    }
}

// Keep tokens as owned UTF-8 bytes except when HttpClient requires a header string.
[JsonConverter(typeof(SecretToken.Converter))]
internal sealed class SecretToken(byte[] bytes) : IDisposable
{
    public ReadOnlySpan<byte> Bytes => bytes;
    public void Dispose() => CryptographicOperations.ZeroMemory(bytes);

    public static SecretToken Read(JsonElement value, RpcError invalid, bool trim = false)
    {
        if (value.ValueKind != JsonValueKind.String) throw invalid;
        SecretToken? token;
        try { token = value.Deserialize(WireJson.Default.SecretToken); }
        catch (JsonException) { throw invalid; }
        if (token == null) throw invalid;
        if (trim)
        {
            var trimmed = token.Bytes.Trim(" \n\r\t\v\f"u8);
            if (trimmed.Length != token.Bytes.Length)
            {
                using var original = token;
                token = new SecretToken(trimmed.ToArray());
            }
        }
        if (token.Bytes.Length is >= 32 and <= 128 &&
            token.Bytes.IndexOfAnyExcept("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-"u8) < 0)
            return token;
        token.Dispose();
        throw invalid;
    }

    internal sealed class Converter : JsonConverter<SecretToken>
    {
        public override SecretToken Read(ref Utf8JsonReader reader, Type type, JsonSerializerOptions options)
        {
            if (!reader.ValueIsEscaped) return new(reader.ValueSpan.ToArray());
            byte[] scratch = new byte[reader.ValueSpan.Length];
            try { return new(scratch.AsSpan(0, reader.CopyString(scratch)).ToArray()); }
            finally { CryptographicOperations.ZeroMemory(scratch); }
        }

        public override void Write(Utf8JsonWriter writer, SecretToken value, JsonSerializerOptions options) =>
            writer.WriteStringValue(value.Bytes);
    }
}
