using Ems.Keyring;
using System.Text;
using System.Text.Json;
using Xunit;

namespace WebBibleRpc.Tests;

public sealed class CredentialTests : IDisposable
{
    private const string Device = "123e4567-e89b-12d3-a456-426614174000";
    private const string Token = "TestOnlyTokenThatMustNotAppearInOutput1234";
    private const string Origin = "https://bible-api.ems.church";
    private readonly DirectoryInfo profile = Directory.CreateTempSubdirectory();
    private readonly FakeKeyring keyring = new();

    private sealed class FakeKeyring : IKeyring
    {
        public readonly Dictionary<(string, string), byte[]> Entries = [];
        public byte[]? LastBuffer;
        public bool Fail;
        public int Calls;

        public byte[]? Access(string service, string account, Operation operation, byte[]? secret)
        {
            Calls++;
            LastBuffer = secret;
            if (Fail) throw new IOException(Token);
            var key = (service, account);
            if (operation == Operation.Set) Entries[key] = secret!.ToArray();
            else if (operation == Operation.Delete) Entries.Remove(key);
            else LastBuffer = Entries.GetValueOrDefault(key)?.ToArray();
            return operation == Operation.Get ? LastBuffer : null;
        }
    }

    private CredentialStore Store(bool loopback = false) => new(profile.FullName, loopback, keyring);
    private static object? Call(CredentialStore store, string op, params object?[] args) =>
        store.Dispatch($"webBible.credentials.{op}", JsonSerializer.SerializeToElement(args).EnumerateArray().ToArray(),
            args.FirstOrDefault() as string == "apibible");

    private static void Set(CredentialStore store, string origin = Origin, string token = Token) =>
        Call(store, "set", "apibible", Device, new { origin, token });

    public void Dispose() => profile.Delete(true);

    [Fact]
    public void RoundTripOverwriteAndIdempotentDeletion()
    {
        Assert.Null(Call(Store(), "get", "apibible", Device));
        Set(Store());
        Assert.All(keyring.LastBuffer!, b => Assert.Equal(0, b));
        using var loaded = Assert.IsType<Credential>(Call(Store(), "get", "apibible", Device.ToUpperInvariant()));
        Assert.All(keyring.LastBuffer!, b => Assert.Equal(0, b));
        Assert.Equal(Origin, loaded.Origin);
        Assert.Equal(Token, Encoding.UTF8.GetString(loaded.Token.Bytes));
        var replacement = new string('Z', 128);
        Set(Store(), "https://ems.church", replacement);
        Assert.Single(keyring.Entries);
        using var updated = Assert.IsType<Credential>(Call(Store(), "get", "apibible", Device));
        Assert.Equal(replacement, Encoding.UTF8.GetString(updated.Token.Bytes));
        Assert.Equal("https://ems.church", updated.Origin);
        for (int i = 0; i < 2; i++) Call(Store(), "delete", "apibible", Device);
        Assert.Null(Call(Store(), "get", "apibible", Device));
        Assert.Empty(profile.EnumerateFileSystemInfos());
    }

    [Fact]
    public void CanonicalScopeIsStableAndIsolated()
    {
        Set(Store());
        var (service, account) = Assert.Single(keyring.Entries).Key;
        Assert.Matches(@"^church\.ems\.web-bible\.credentials\.v1\.[0-9a-f]{64}$", service);
        Assert.Equal($"apibible:{Device}", account);
        Assert.Equal(service, CredentialStore.ProfileService(Path.Combine(profile.FullName, ".")));
        var other = profile.CreateSubdirectory("other");
        Assert.Null(Call(new CredentialStore(other.FullName, false, keyring), "get", "apibible", Device));
        Assert.Null(Call(Store(), "get", "apibible", Guid.NewGuid().ToString()));
        keyring.Entries[(service, $"other:{Device}")] = [];
        Call(Store(), "delete", "apibible", Device);
        Assert.Equal($"other:{Device}", Assert.Single(keyring.Entries).Key.Item2);
        if (!OperatingSystem.IsWindows())
        {
            var alias = Directory.CreateSymbolicLink(Path.Combine(profile.FullName, "alias"), other.FullName);
            Assert.Equal(CredentialStore.ProfileService(other.FullName), CredentialStore.ProfileService(alias.FullName));
        }
    }

    [Fact]
    public void InvalidProfileAndParametersNeverTouchTheBackend()
    {
        var file = Path.Combine(profile.FullName, "file");
        File.WriteAllText(file, "");
        foreach (var path in new[] { null, "", "relative", file, file + "-absent" })
        {
            var error = Assert.Throws<RpcError>(() => Set(new CredentialStore(path, false, keyring)));
            Assert.Equal(-32000, error.Code);
            Assert.DoesNotContain(profile.FullName, error.Message);
        }
        var store = Store();
        object?[][] invalid =
        [
            [], ["apibible"], [7, Device, null], ["other", Device, null], ["apibible", Token, null],
            ["apibible", Device, null], ["apibible", Device, new { token = Token }],
            ["apibible", Device, new { origin = Origin, token = Token, extra = true }],
            ["apibible", Device, new { origin = Origin, token = 1 }],
            ["apibible", Device, new { origin = Origin, token = Token }, Token]
        ];
        foreach (var args in invalid)
        {
            var error = Assert.Throws<RpcError>(() => Call(store, "set", args));
            Assert.Equal(-32602, error.Code);
            Assert.DoesNotContain(Token, error.Message);
        }
        foreach (var bad in new[] { "short", Token + "\n", Token + ".", new string('Z', 129) })
            Assert.Equal(-32602, Assert.Throws<RpcError>(() => Set(store, token: bad)).Code);
        foreach (var bad in new[] { "", "https://example.com", Origin + "/path", "http://127.0.0.1:8080", " " + Origin })
            Assert.Equal(-32602, Assert.Throws<RpcError>(() => Set(store, bad)).Code);
        Assert.Equal(0, keyring.Calls);
    }

    [Fact]
    public void RevalidatesStoredSecretsAndAllowsDeletionOfCorruptEntries()
    {
        Set(Store(true), "http://127.0.0.1:8080");
        using var local = Assert.IsType<Credential>(Call(Store(true), "get", "apibible", Device));
        var key = Assert.Single(keyring.Entries).Key;
        foreach (byte[] bytes in new byte[][] { keyring.Entries[key], [0xff], "null"u8.ToArray(), "{}"u8.ToArray(), new byte[4097] })
        {
            keyring.Entries[key] = bytes;
            var error = Assert.Throws<RpcError>(() => Call(Store(), "get", "apibible", Device));
            Assert.Equal("Stored credentials are invalid.", error.Message);
            Assert.All(keyring.LastBuffer!, b => Assert.Equal(0, b));
            Call(Store(), "delete", "apibible", Device);
            Assert.Empty(keyring.Entries);
        }
    }

    [Fact]
    public void SigningKeyIsPersistentProfileScopedAndSeparateFromTokens()
    {
        using var first = Store().OpenSigningKey();
        var id = RequestSigner.PublicKeyId(first);
        Assert.Equal(87, id.Length);
        Assert.All(keyring.LastBuffer!, b => Assert.Equal(0, b));
        Assert.Null(Call(Store(), "get", "apibible", Device));
        Set(Store());
        Call(Store(), "delete", "apibible", Device);
        using var reopened = Store().OpenSigningKey();
        Assert.Equal(id, RequestSigner.PublicKeyId(reopened));
        Assert.Single(keyring.Entries);
        var other = new CredentialStore(profile.CreateSubdirectory("other").FullName, false, keyring);
        using var separate = other.OpenSigningKey();
        Assert.NotEqual(id, RequestSigner.PublicKeyId(separate));
        Assert.Empty(profile.EnumerateFiles("*", SearchOption.AllDirectories));
    }

    [Fact]
    public void SigningKeyFailuresAreClosedAndCorruptionNeverOverwritesTheKey()
    {
        using var first = Store().OpenSigningKey();
        var entry = Assert.Single(keyring.Entries);
        keyring.Entries[entry.Key] = [1, 2, 3];
        Assert.Throws<RpcError>(() => Store().OpenSigningKey());
        Assert.All(keyring.LastBuffer!, b => Assert.Equal(0, b));
        Assert.Equal(new byte[] { 1, 2, 3 }, keyring.Entries[entry.Key]);
        keyring.Fail = true;
        var error = Assert.Throws<RpcError>(() => Store().OpenSigningKey());
        Assert.DoesNotContain(Token, error.Message);
        Assert.Throws<RpcError>(() => new CredentialStore(null, false, keyring).OpenSigningKey());
        Assert.Throws<RpcError>(() => new CredentialStore(profile.FullName, false, null).OpenSigningKey());
    }

    [Fact]
    public void BackendErrorsAreSanitizedAndDoNotEraseCredentials()
    {
        Set(Store());
        keyring.Fail = true;
        foreach (Action action in new Action[] { () => Set(Store()), () => Call(Store(), "get", "apibible", Device),
                     () => Call(Store(), "delete", "apibible", Device) })
        {
            var error = Assert.Throws<RpcError>(action);
            Assert.Equal(-32000, error.Code);
            Assert.Equal("Native credential storage is unavailable or access was denied.", error.Message);
        }
        Assert.Single(keyring.Entries);
    }
}
