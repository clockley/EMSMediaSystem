using Altcha;
using System.Net;
using System.Text;
using System.Text.Json;
using Xunit;

namespace WebBibleRpc.Tests;

public sealed class ProofOfWorkTests
{
    private const string Origin = "http://127.0.0.1:8000";
    private const string Device = "123e4567-e89b-42d3-a456-426614174000";
    private static readonly TimeSpan Timeout = TimeSpan.FromSeconds(5);

    private static HttpResponseMessage Challenge(string scope, string keyId = "key", string keyPrefix = "000")
    {
        var response = new HttpResponseMessage(HttpStatusCode.OK);
        var challenge = new
        {
            parameters = new
            {
                algorithm = "PBKDF2/SHA-256", cost = 32, keyPrefix, keyLength = 32,
                nonce = new string(scope == "chapter" ? 'a' : 'b', 32), salt = new string('c', 32),
                expiresAt = DateTimeOffset.UtcNow.ToUnixTimeSeconds() + 120,
                data = new { keyId, scope, device = Device }
            },
            signature = new string('e', 64)
        };
        response.Headers.Add("X-EMS-Altcha-Challenge",
            Convert.ToBase64String(JsonSerializer.SerializeToUtf8Bytes(challenge)));
        return response;
    }

    private static Solution Result() => new() { Counter = 1, DerivedKey = new string('0', 64) };

    // A callback can already be queued when its timer is disposed. Tests fire
    // it explicitly to control the order of expiry, replacement and shutdown.
    private sealed class TestClock : TimeProvider
    {
        public sealed class Alarm(TimerCallback callback, object? state) : ITimer
        {
            public bool Disposed { get; private set; }
            public void Fire() => callback(state);
            public bool Change(TimeSpan dueTime, TimeSpan period) => throw new NotSupportedException();
            public void Dispose() => Disposed = true;
            public ValueTask DisposeAsync() { Dispose(); return default; }
        }

        public Alarm Latest { get; private set; } = null!;
        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period) =>
            Latest = new Alarm(callback, state);
    }

    [Theory]
    [InlineData("enroll", "00", true)]
    [InlineData("enroll", "000", true)]
    [InlineData("enroll", "0000", true)]
    [InlineData("versions", "00", false)]
    [InlineData("versions", "000", true)]
    [InlineData("versions", "0000", true)]
    [InlineData("renew", "00", false)]
    [InlineData("renew", "000", true)]
    [InlineData("renew", "0000", true)]
    [InlineData("chapter", "00", false)]
    [InlineData("chapter", "000", true)]
    [InlineData("chapter", "0000", true)]
    [InlineData("search", "00", false)]
    [InlineData("search", "000", true)]
    [InlineData("search", "0000", true)]
    [InlineData("enroll", "0", false)]
    [InlineData("enroll", "00000", false)]
    [InlineData("chapter", "0f", false)]
    public void PrepareAcceptsExpectedPrefixesPerScope(string scope, string prefix, bool expected)
    {
        using var work = new ProofOfWork((_, _) => Result());
        using var response = Challenge(scope, keyPrefix: prefix);
        Assert.Equal(expected, work.Prepare(response, Origin, "key", Device, scope));
    }

    [Fact]
    public async Task ExpiryReleasesIdleProofAndLateCallbackCannotRemoveItsReplacement()
    {
        var clock = new TestClock();
        var secondStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var work = new ProofOfWork((options, _) =>
        {
            if (options.Challenge.Parameters.Nonce[0] == 'b') secondStarted.TrySetResult();
            return Result();
        }, clock);
        using var chapter = Challenge("chapter");
        using var search = Challenge("search");
        Assert.True(work.Prepare(chapter, Origin, "key", Device, "chapter"));
        var idle = clock.Latest;
        Assert.True(work.Prepare(search, Origin, "key", Device, "search"));
        var replaced = clock.Latest;
        await secondStarted.Task.WaitAsync(Timeout); // The chapter has released the solver.

        idle.Fire();
        Assert.True(idle.Disposed);
        Assert.Null(await work.Take(Origin, Device, "chapter", default));
        Assert.True(work.Prepare(search, Origin, "key", Device, "search"));
        Assert.True(replaced.Disposed);
        replaced.Fire();
        Assert.False(clock.Latest.Disposed);
        Assert.NotNull(await work.Take(Origin, Device, "search", default).WaitAsync(Timeout));
        Assert.True(clock.Latest.Disposed);
    }

    [Theory]
    [InlineData("clear")]
    [InlineData("shutdown")]
    [InlineData("expiry")]
    [InlineData("caller")]
    public async Task CancellationDuringClaimRejectsLateResultsAndReleasesSolver(string cause)
    {
        var clock = new TestClock();
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var stopped = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var work = new ProofOfWork((_, token) =>
        {
            if (started.TrySetResult()) stopped.SetResult(token.WaitHandle.WaitOne(Timeout));
            return Result(); // The solver can finish at the same time as cancellation.
        }, clock);
        using var chapter = Challenge("chapter");
        using var caller = new CancellationTokenSource();
        Assert.True(work.Prepare(chapter, Origin, "key", Device, "chapter"));
        await started.Task.WaitAsync(Timeout);
        var taking = work.Take(Origin, Device, "chapter", caller.Token);
        Assert.Null(await work.Take(Origin, Device, "chapter", default));
        switch (cause)
        {
            case "clear": work.Clear(); break;
            case "shutdown": work.Dispose(); break;
            case "expiry": clock.Latest.Fire(); break;
            case "caller": caller.Cancel(); break;
        }
        if (cause == "caller")
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => taking.WaitAsync(Timeout));
        else
            Assert.Null(await taking.WaitAsync(Timeout));
        Assert.True(await stopped.Task.WaitAsync(Timeout));
        Assert.True(clock.Latest.Disposed);
        Assert.Equal(cause != "shutdown", work.Prepare(chapter, Origin, "key", Device, "chapter"));
        if (cause != "shutdown")
            Assert.NotNull(await work.Take(Origin, Device, "chapter", default).WaitAsync(Timeout));
    }

    [Fact]
    public async Task InteractiveRequestPreemptsWrongPredictionWithoutRunningTwoSolvers()
    {
        var started = new TaskCompletionSource<Thread>(TaskCreationOptions.RunContinuationsAsynchronously);
        int active = 0;
        bool cancelled = false;
        using var work = new ProofOfWork((options, token) =>
        {
            Assert.Equal(1, Interlocked.Increment(ref active));
            try
            {
                if (options.Challenge.Parameters.Nonce[0] == 'a')
                {
                    started.SetResult(Thread.CurrentThread);
                    cancelled = token.WaitHandle.WaitOne(Timeout);
                    token.ThrowIfCancellationRequested();
                }
                return Result();
            }
            finally { Interlocked.Decrement(ref active); }
        });
        using var chapter = Challenge("chapter");
        Assert.True(work.Prepare(chapter, Origin, "key", Device, "chapter"));
        var thread = await started.Task.WaitAsync(Timeout);
        Assert.True(thread.IsBackground);
        Assert.False(thread.IsThreadPoolThread);

        using var search = Challenge("search");
        Assert.True(work.Prepare(search, Origin, "key", Device, "search"));
        var proof = await work.Take(Origin, Device, "search", default).WaitAsync(Timeout);
        Assert.NotNull(proof);
        Assert.True(cancelled);
        Assert.Null(await work.Take(Origin, Device, "search", default));
        Assert.Null(await work.Take(Origin, Device, "chapter", default));
    }

    private sealed class DelayedBody(Task started, string body) : HttpContent
    {
        protected override bool TryComputeLength(out long length) { length = 0; return false; }
        protected override async Task SerializeToStreamAsync(Stream stream, TransportContext? context)
        {
            // No body bytes are available until the background solver starts.
            await started.WaitAsync(Timeout);
            await stream.WriteAsync(Encoding.UTF8.GetBytes(body));
        }
    }

    private sealed class Replies(Task started, string body) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var signature = request.Headers.GetValues("Signature-Input").Single();
            var keyId = signature.Split("keyid=\"")[1].Split('"')[0];
            var response = Challenge("books", keyId);
            response.Content = new DelayedBody(started, body);
            return Task.FromResult(response);
        }
    }

    [Fact]
    public async Task CancellationDuringParsingDiscardsThePrediction()
    {
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var stopped = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var work = new ProofOfWork((_, token) =>
        {
            started.SetResult();
            stopped.SetResult(token.WaitHandle.WaitOne(Timeout));
            return Result();
        });
        using var client = new WorkerClient(true, new CredentialStore(null, true, null), work,
            new Replies(started.Task, "{}"));
        using var auth = new Credential(Origin, new SecretToken(Encoding.ASCII.GetBytes(new string('A', 40))), Device);
        using var caller = new CancellationTokenSource();
        await Assert.ThrowsAsync<RpcError>(() => client.Post(auth, "versions", new(), _ =>
        {
            caller.Cancel();
            return true;
        }, caller.Token));
        Assert.True(await stopped.Task.WaitAsync(Timeout));
        Assert.Null(await work.Take(Origin, Device, "books", default));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task NextProofStartsWithHeadersAndIsDiscardedOnBadBody(bool valid)
    {
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var cancelled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var work = new ProofOfWork((_, token) =>
        {
            started.SetResult();
            if (!valid && token.WaitHandle.WaitOne(Timeout)) cancelled.SetResult();
            return Result();
        });
        using var client = new WorkerClient(true, new CredentialStore(null, true, null), work,
            new Replies(started.Task, valid ? "{}" : "!"));
        using var auth = new Credential(Origin, new SecretToken(Encoding.ASCII.GetBytes(new string('A', 40))), Device);
        var response = client.Post(auth, "versions", new(), _ => true);
        if (valid)
        {
            Assert.True(await response);
            Assert.NotNull(await work.Take(Origin, Device, "books", default));
        }
        else
        {
            await Assert.ThrowsAsync<RpcError>(() => response);
            await cancelled.Task.WaitAsync(Timeout);
        }
        Assert.Null(await work.Take(Origin, Device, "books", default));
    }
}
