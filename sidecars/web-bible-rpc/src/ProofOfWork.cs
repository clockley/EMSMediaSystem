using Altcha;
using System.Text.Json;

namespace WebBibleRpc;

// The RPC loop dispatches serially. Only the CPU work runs in the background.
// Keep at most one unspent proof per operation, with a single solver overall.
internal sealed class ProofOfWork : IDisposable
{
    private const int WorkCost = 32;

    private sealed record Job(string Origin, string Device, string Scope, long ExpiresAt,
        CancellationTokenSource Stop, Task<string?> Result) : IDisposable
    {
        public void Dispose()
        {
            Stop.Cancel();
            Stop.Dispose();
        }
    }

    private readonly List<Job> pending = [];
    private readonly SemaphoreSlim solver = new(1, 1);
    private static long Now => DateTimeOffset.UtcNow.ToUnixTimeSeconds();

    public void Clear()
    {
        foreach (var job in pending) job.Dispose();
        pending.Clear();
    }

    public void Dispose() => Clear();

    public bool Prepare(HttpResponseMessage response, string origin, string keyId, string device, string scope)
    {
        if (!response.Headers.TryGetValues("X-EMS-Altcha-Challenge", out var values)) return false;
        try
        {
            var encoded = values.Single();
            if (encoded.Length > 1536) return false;
            using var doc = JsonDocument.Parse(Convert.FromBase64String(encoded));
            var root = doc.RootElement;
            var p = root.GetProperty("parameters");
            var data = p.GetProperty("data");
            var cost = p.GetProperty("cost").GetInt32();
            if (p.GetProperty("keyPrefix").GetString() is not string prefix) return false;
            var now = Now;
            var expires = Math.Min(now + 120, p.GetProperty("expiresAt").GetInt64());
            var nonce = p.GetProperty("nonce").GetString();
            var salt = p.GetProperty("salt").GetString();
            // Never let response data select arbitrary algorithms or resource limits.
            var validPrefix = prefix == "0000" || (scope == "enroll" && prefix == "000");
            if (p.GetProperty("algorithm").GetString() != "PBKDF2/SHA-256" ||
                cost != WorkCost || !validPrefix ||
                p.GetProperty("keyLength").GetInt32() != 32 ||
                p.TryGetProperty("keySignature", out _) || expires <= now ||
                data.GetProperty("keyId").GetString() != keyId || data.GetProperty("scope").GetString() != scope ||
                data.GetProperty("device").GetString() != device ||
                !Hex(nonce, 32) || !Hex(salt, 32) || !Hex(root.GetProperty("signature").GetString(), 64)) return false;
            var challenge = new Challenge { Parameters = new ChallengeParameters {
                Algorithm = "PBKDF2/SHA-256", KeyPrefix = prefix, KeyLength = 32, Cost = cost,
                Nonce = nonce!, Salt = salt!, ExpiresAt = expires
            }};
            foreach (var old in pending.Where(j => j.ExpiresAt <= Now || j.Scope == scope || j.Origin != origin || j.Device != device).ToArray())
            {
                pending.Remove(old);
                old.Dispose();
            }
            if (pending.Count == 3)
            {
                pending[0].Dispose();
                pending.RemoveAt(0);
            }
            var stop = new CancellationTokenSource(TimeSpan.FromSeconds(expires - now));
            pending.Add(new(origin, device, scope, expires, stop,
                Solve(challenge, root.Clone(), stop.Token)));
            return true;
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException or FormatException or KeyNotFoundException)
        {
            return false;
        }
    }

    private static bool Hex(string? value, int length) =>
        value?.Length == length && value.All(char.IsAsciiHexDigit);

    private async Task<string?> Solve(Challenge challenge, JsonElement original, CancellationToken ct)
    {
        try
        {
            await solver.WaitAsync(ct);
            try
            {
                // Waiting for a speculative job still counts toward expiry. Start
                // the solve budget only when this challenge gets the solver.
                using var budget = CancellationTokenSource.CreateLinkedTokenSource(ct);
                budget.CancelAfter(TimeSpan.FromSeconds(challenge.Parameters.KeyPrefix == "0000" ? 30 : 6));
                var token = budget.Token;
                var solution = await Task.Run(() => AltchaPow.SolveChallenge(new SolveChallengeOptions
                {
                    Challenge = challenge, DeriveKey = KeyDerivation.Pbkdf2
                }, token), token);
                if (solution == null) return null;
                // Echo the exact signed parameters, including ALTCHA metadata.
                using var buffer = new MemoryStream();
                using (var writer = new Utf8JsonWriter(buffer))
                {
                    writer.WriteStartObject();
                    writer.WritePropertyName("challenge");
                    original.WriteTo(writer);
                    writer.WriteStartObject("solution");
                    writer.WriteNumber("counter", solution.Counter);
                    writer.WriteString("derivedKey", solution.DerivedKey);
                    writer.WriteEndObject();
                    writer.WriteEndObject();
                }
                return Convert.ToBase64String(buffer.ToArray());
            }
            finally { solver.Release(); }
        }
        catch (OperationCanceledException) { return null; }
    }

    public async Task<string?> Take(string origin, string device, string scope, CancellationToken ct)
    {
        var job = pending.Find(j => j.Origin == origin && j.Device == device && j.Scope == scope);
        if (job == null) return null;
        pending.Remove(job);
        using (job)
        {
            if (job.ExpiresAt <= Now) return null;
            var proof = await job.Result.WaitAsync(ct);
            return job.ExpiresAt > Now ? proof : null;
        }
    }
}
