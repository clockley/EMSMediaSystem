using Altcha;
using System.Text.Json;

namespace WebBibleRpc;

// The RPC loop dispatches serially. Expiry and solver completion run in the background.
// Keep at most one unspent proof per operation, with a single solver overall.
internal sealed class ProofOfWork : IDisposable
{
    private const int WorkCost = 32;

    private sealed record Job(string Origin, string Device, string Scope, long ExpiresAt,
        CancellationTokenSource Stop, Task<string?> Result)
    {
        public ITimer? Expiry;
        public bool Claimed;
    }

    // Lock pending for all queue changes, including timer callbacks. A claimed
    // job stays visible to expiry and shutdown until its caller has finished.
    private readonly List<Job> pending = [];
    private readonly SemaphoreSlim solver = new(1, 1);
    private readonly Func<SolveChallengeOptions, CancellationToken, Solution?> solveChallenge;
    private readonly TimeProvider clock;
    private long Now => clock.GetUtcNow().ToUnixTimeSeconds();
    private int liveJobs; // Includes canceled jobs still releasing the semaphore.
    private bool disposed;

    public ProofOfWork() : this(AltchaPow.SolveChallenge) { }

    internal ProofOfWork(Func<SolveChallengeOptions, CancellationToken, Solution?> solveChallenge, TimeProvider? clock = null)
    {
        this.solveChallenge = solveChallenge;
        this.clock = clock ?? TimeProvider.System;
    }

    // Called under the queue lock. A late timer can only remove its own job.
    private void Discard(Job job)
    {
        if (!pending.Remove(job)) return;
        job.Expiry?.Dispose();
        _ = Finish(job);
    }

    private async Task Finish(Job job)
    {
        // Observe faults even for abandoned predictions. Neither cancellation
        // callbacks nor the solver may still be using the source at disposal.
        await Task.WhenAll(job.Stop.CancelAsync(), job.Result).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
        job.Stop.Dispose();
        lock (pending)
        {
            if (--liveJobs == 0 && disposed) solver.Dispose();
        }
    }

    public void Discard(string origin, string device, string scope)
    {
        lock (pending)
        {
            var job = pending.Find(j => j.Origin == origin && j.Device == device && j.Scope == scope);
            if (job != null) Discard(job);
        }
    }

    public void Clear()
    {
        lock (pending)
        {
            while (pending.Count > 0) Discard(pending[^1]);
        }
    }

    public void Dispose()
    {
        lock (pending)
        {
            if (disposed) return;
            disposed = true;
            if (liveJobs == 0) solver.Dispose();
            Clear();
        }
    }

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
            var validPrefix = prefix is "000" or "0000" || (scope == "enroll" && prefix == "00");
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
            lock (pending)
            {
                var lifetime = DateTimeOffset.FromUnixTimeSeconds(expires) - clock.GetUtcNow();
                if (disposed || lifetime <= TimeSpan.Zero) return false;
                foreach (var old in pending.Where(j => j.ExpiresAt <= Now || j.Scope == scope || j.Origin != origin || j.Device != device).ToArray())
                    Discard(old);
                if (pending.Count == 3) Discard(pending[0]);
                var stop = new CancellationTokenSource();
                var job = new Job(origin, device, scope, expires, stop, Solve(challenge, root.Clone(), stop.Token));
                pending.Add(job);
                liveJobs++;
                job.Expiry = clock.CreateTimer(_ =>
                {
                    lock (pending) Discard(job);
                }, null, lifetime, Timeout.InfiniteTimeSpan);
                return true;
            }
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
                if (ct.IsCancellationRequested || challenge.Parameters.ExpiresAt <= Now) return null;
                // Waiting for a speculative job still counts toward expiry. Start
                // the solve budget only when this challenge gets the solver.
                using var budget = CancellationTokenSource.CreateLinkedTokenSource(ct);
                budget.CancelAfter(TimeSpan.FromSeconds(challenge.Parameters.KeyPrefix == "0000" ? 30 : 6));
                var token = budget.Token;
                // The solver is synchronous and CPU bound. Keep it off the pool
                // that services HTTP, timers and the desktop RPC transport.
                var solution = await Task.Factory.StartNew(() => solveChallenge(new SolveChallengeOptions
                {
                    Challenge = challenge, DeriveKey = KeyDerivation.Pbkdf2
                }, token), token, TaskCreationOptions.LongRunning | TaskCreationOptions.RunContinuationsAsynchronously,
                    TaskScheduler.Default);
                if (solution == null || token.IsCancellationRequested || ct.IsCancellationRequested) return null;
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
        catch (AltchaException) { return null; }
    }

    public async Task<string?> Take(string origin, string device, string scope, CancellationToken ct)
    {
        Job? job;
        lock (pending)
        {
            job = pending.Find(j => !j.Claimed && j.Origin == origin && j.Device == device && j.Scope == scope);
            if (job == null) return null;
            if (ct.IsCancellationRequested || job.ExpiresAt <= Now)
            {
                Discard(job);
                ct.ThrowIfCancellationRequested();
                return null;
            }
            job.Claimed = true;
            // Cancel unclaimed predictions, newest first, so queued work
            // is canceled before the current solver can hand off to it.
            if (!job.Result.IsCompleted)
            {
                for (int i = pending.Count - 1; i >= 0; i--)
                    if (!pending[i].Claimed && !pending[i].Result.IsCompleted) Discard(pending[i]);
            }
        }
        try
        {
            var proof = await job.Result.WaitAsync(ct);
            lock (pending)
            {
                ct.ThrowIfCancellationRequested();
                return pending.Contains(job) && job.ExpiresAt > Now ? proof : null;
            }
        }
        finally
        {
            lock (pending) Discard(job);
        }
    }
}
