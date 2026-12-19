using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Win32.SafeHandles;

namespace WebBibleRpc;

internal enum Operation { Get, Set, Delete }

internal interface IKeyring
{
    // Get returns an owned buffer, or null for an absent entry. All backend failures throw.
    byte[]? Access(string service, string account, Operation operation, byte[]? secret);
}

internal sealed class CredentialStore(string? profile, bool allowLoopback, IKeyring? backend)
{
    internal const string SigningAccount = "request-signing-p256-v1";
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

    // Keep the v1 service name. Use realpath on Unix and the
    // verbatim (\\?\...) final handle path on Windows, both hashed as UTF-8.
    internal static string? ProfileService(string? path)
    {
        if (string.IsNullOrEmpty(path) || !Path.IsPathFullyQualified(path) || !Directory.Exists(path)) return null;
        try
        {
            string? canonical;
            if (OperatingSystem.IsWindows())
            {
                const uint OpenExisting = 3, BackupSemantics = 0x02000000;
                using var handle = CreateFileW(path, 0, FileShare.ReadWrite | FileShare.Delete, 0, OpenExisting, BackupSemantics, 0);
                if (handle.IsInvalid) return null;
                var buffer = new StringBuilder(32768);
                uint length = GetFinalPathNameByHandleW(handle, buffer, (uint)buffer.Capacity, 0);
                if (length == 0 || length >= buffer.Capacity) return null;
                canonical = buffer.ToString();
            }
            else
            {
                nint resolved = realpath(path, 0);
                if (resolved == 0) return null;
                try { canonical = Marshal.PtrToStringUTF8(resolved); }
                finally { free(resolved); }
            }
            if (canonical == null) return null;
            byte[] digest = SHA256.HashData(Encoding.UTF8.GetBytes(canonical));
            return "church.ems.web-bible.credentials.v1." + Convert.ToHexString(digest).ToLowerInvariant();
        }
        catch (Exception) { return null; }
    }

    [DllImport("libc")] private static extern nint realpath(string path, nint buffer);
    [DllImport("libc")] private static extern void free(nint pointer);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern SafeFileHandle CreateFileW(string name, uint access, FileShare share, nint security, uint disposition, uint flags, nint template);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder buffer, uint size, uint flags);
}

internal static class NativeKeyring
{
    public static IKeyring? Create() =>
        OperatingSystem.IsLinux() ? new SecretService() :
        OperatingSystem.IsWindows() ? new WindowsKeyring() :
        OperatingSystem.IsMacOS() ? new MacKeychain() : null;

    public static byte[] CopySecret(nint pointer, nuint size)
    {
        if (size > 4096) return []; // Report an oversized entry as corrupt without allocating it.
        var bytes = new byte[(int)size];
        if (bytes.Length != 0) Marshal.Copy(pointer, bytes, 0, bytes.Length);
        return bytes;
    }
}
