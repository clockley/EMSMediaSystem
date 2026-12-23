using System.Security.Cryptography;
using System.Text;

namespace WebBibleRpc;

// One signing identity per EMS profile. The private key never goes over JSON-RPC.
internal sealed class RequestSigner(CredentialStore credentials, bool allowLoopback) : IDisposable
{
    private ECDsa? installationKey;
    private ECDsa? loopbackKey;

    public void Dispose()
    {
        installationKey?.Dispose();
        loopbackKey?.Dispose();
    }

    private ECDsa Key(Uri target)
    {
        // Tests use a local HTTP server without touching the operator's keyring.
        // Never use a test key for an HTTPS origin.
        if (allowLoopback && target.Scheme == "http" && target.Host == "127.0.0.1")
        {
            if (loopbackKey != null) return loopbackKey;
            var fixture = Environment.GetEnvironmentVariable("EMS_BIBLE_LOOPBACK_TEST_KEY");
            return loopbackKey = string.IsNullOrEmpty(fixture)
                ? ECDsa.Create(ECCurve.NamedCurves.nistP256)
                : Import(Convert.FromBase64String(fixture));
        }
        return installationKey ??= credentials.OpenSigningKey();
    }

    internal static ECDsa Import(byte[] encoded)
    {
        ECDsa? key = null;
        try
        {
            key = ECDsa.Create();
            key.ImportPkcs8PrivateKey(encoded, out int consumed);
            if (consumed != encoded.Length ||
                key.ExportParameters(false).Curve.Oid.Value != ECCurve.NamedCurves.nistP256.Oid.Value)
                throw new CryptographicException();
            return key;
        }
        catch
        {
            key?.Dispose();
            throw;
        }
        finally { CryptographicOperations.ZeroMemory(encoded); }
    }

    internal static string PublicKeyId(ECDsa key)
    {
        var point = key.ExportParameters(false).Q;
        byte[] publicKey = [4, .. point.X!, .. point.Y!];
        return Convert.ToBase64String(publicKey).TrimEnd('=').Replace('+', '-').Replace('/', '_');
    }

    public string Sign(HttpRequestMessage request, byte[] body)
    {
        var target = request.RequestUri!;
        var key = Key(target);
        string keyId = PublicKeyId(key);
        string digest = $"sha-256=:{Convert.ToBase64String(SHA256.HashData(body))}:";
        request.Content!.Headers.Add("Content-Digest", digest);

        // Fixed RFC 9421 profile. Sign the exact serialized body digest, target,
        // credentials (except on initial enrollment), proof and signature parameters.
        string components = "\"@method\" \"@target-uri\" \"content-digest\"";
        string message = $"\"@method\": {request.Method}\n\"@target-uri\": {target.AbsoluteUri}\n\"content-digest\": {digest}\n";
        if (request.Headers.Authorization != null)
        {
            components += " \"x-ems-device\" \"authorization\"";
            message += $"\"x-ems-device\": {request.Headers.GetValues("X-EMS-Device").Single()}\n\"authorization\": {request.Headers.Authorization}\n";
        }
        if (request.Headers.TryGetValues("X-EMS-Access", out var grants))
        {
            components += " \"x-ems-access\"";
            message += $"\"x-ems-access\": {grants.Single()}\n";
        }
        if (request.Headers.TryGetValues("X-EMS-Altcha", out var proofs))
        {
            components += " \"x-ems-altcha\"";
            message += $"\"x-ems-altcha\": {proofs.Single()}\n";
        }
        long created = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        string parameters = FormattableString.Invariant($"({components});created={created};nonce=\"{Guid.NewGuid():D}\";keyid=\"{keyId}\";alg=\"ecdsa-p256-sha256\"");
        byte[] data = Encoding.UTF8.GetBytes(message + "\"@signature-params\": " + parameters);
        try
        {
            byte[] signature = key.SignData(data, HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation);
            request.Headers.Add("Signature-Input", "ems=" + parameters);
            request.Headers.Add("Signature", $"ems=:{Convert.ToBase64String(signature)}:");
            return keyId;
        }
        finally { CryptographicOperations.ZeroMemory(data); }
    }
}
