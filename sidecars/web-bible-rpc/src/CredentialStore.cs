using Ems.Keyring;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace WebBibleRpc;

internal sealed class CredentialStore(string? profile, bool allowLoopback, IKeyring? backend)
{
    private const string SigningAccount = NativeKeyring.SigningAccount;
    private readonly string? service = ProfileService(profile);
    private static RpcError Corrupt() => RpcError.Runtime("Stored credentials are invalid.");

    internal ECDsa OpenSigningKey()
    {
        // Separate account namespace from provider:UUID. Credential RPCs cannot
        // retrieve, overwrite or delete the installation key.
        if (service == null || backend == null)
            throw RpcError.Runtime("Native storage for the EMS signing key is unavailable.");
        try
        {
            byte[]? stored = backend.Access(service, SigningAccount, Operation.Get, null);
            if (stored == null)
            {
                using var generated = ECDsa.Create(ECCurve.NamedCurves.nistP256);
                byte[] secret = generated.ExportPkcs8PrivateKey();
                try { backend.Access(service, SigningAccount, Operation.Set, secret); }
                finally { CryptographicOperations.ZeroMemory(secret); }
                stored = backend.Access(service, SigningAccount, Operation.Get, null);
            }
            return RequestSigner.Import(stored ?? throw new CryptographicException());
        }
        catch (Exception)
        {
            throw RpcError.Runtime("Could not load or save the EMS signing key in native credential storage.");
        }
    }

    public object? Dispatch(string method, JsonElement[] args, bool registered)
    {
        var operation = method switch
        {
            "webBible.credentials.get" => Operation.Get,
            "webBible.credentials.set" => Operation.Set,
            "webBible.credentials.delete" => Operation.Delete,
            _ => throw RpcError.Invalid("Invalid credential operation.")
        };
        if (args.Length != (operation == Operation.Set ? 3 : 2)) throw RpcError.Invalid("Invalid credential parameters.");
        if (args[0].StringValue() is not string provider || provider.Length > 64 || !Validation.IsProviderId(provider))
            throw RpcError.Invalid("Invalid credential provider ID.");
        if (!registered) throw RpcError.Invalid("Unknown credential provider.");
        var device = Validation.DeviceId(args[1].StringValue()?.Trim()) ?? throw RpcError.Invalid("Invalid credential device ID.");
        using var payload = operation == Operation.Set ? Validate(args[2]) : null;
        if (service == null)
            throw RpcError.Runtime("EMS_BIBLE_PROFILE_DIR must name an existing absolute profile directory.");

        byte[]? secret = payload == null ? null : JsonSerializer.SerializeToUtf8Bytes(payload, WireJson.Default.Credential);
        try
        {
            byte[]? stored;
            try
            {
                if (backend == null) throw new PlatformNotSupportedException();
                stored = backend.Access(service, $"{provider}:{device}", operation, secret);
            }
            catch (Exception)
            {
                throw RpcError.Runtime("Native credential storage is unavailable or access was denied.");
            }
            if (operation == Operation.Set) return new JsonObject { ["saved"] = true };
            if (operation == Operation.Delete) return new JsonObject { ["deleted"] = true };
            if (stored == null) return null;
            try
            {
                if (stored.Length > 4096) throw Corrupt();
                using var document = JsonDocument.Parse(stored);
                return Validate(document.RootElement);
            }
            catch (Exception ex) when (ex is JsonException or InvalidOperationException or RpcError) { throw Corrupt(); }
            finally { CryptographicOperations.ZeroMemory(stored); }
        }
        finally { if (secret != null) CryptographicOperations.ZeroMemory(secret); }
    }

    private Credential Validate(JsonElement payload)
    {
        var invalid = RpcError.Invalid("Invalid credential payload; expected {origin, token}.");
        if (payload.Field("origin").StringValue() is not string origin || payload.EnumerateObject().Count() != 2)
            throw invalid;
        try { Validation.Origin(origin, allowLoopback, strict: true); }
        catch (RpcError) { throw invalid; }
        return new(origin, SecretToken.Read(payload.Field("token"), invalid));
    }

    internal static string? ProfileService(string? path) => NativeKeyring.ProfileService(path, "web-bible");
}
