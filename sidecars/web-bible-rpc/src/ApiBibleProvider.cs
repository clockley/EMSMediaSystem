using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.Json;

namespace WebBibleRpc;

internal sealed class ApiBibleProvider(bool allowLoopback, CredentialStore credentials) : IWebBibleProvider, IDisposable
{
    public string Id => "apibible";
    private const long MetadataTtl = 5 * 60_000;
    private const ulong MaxViewTtl = 6 * 60 * 60_000;
    private readonly WorkerClient worker = new(allowLoopback, credentials);
    private readonly string sessionId = Guid.NewGuid().ToString();
    private Credential? connection;
    private string deviceId = "";
    private RpcError? authenticationError;
    private string? purgeRevision;

    private sealed record Cached<T>(T Value, long Expires);
    private sealed record Chapter(string Id, string Code, Verse[] Rows, string Receipt, ulong MaxAgeMs, string Copyright);
    private sealed record Receipt(string Value, long Expires);
    private Cached<BibleVersion[]>? versions;
    private readonly Dictionary<string, Cached<Book[]>> books = [];
    private readonly List<Cached<Chapter>> chapters = [];
    private readonly Dictionary<string, Receipt> receipts = [];
    private readonly HashSet<(string View, string KindHash, string ReferenceHash)> reported = [];
    private readonly Queue<Receipt> pending = [];

    public ProviderStatus Status => new(Id, "API.Bible (ems.church)", Validation.DefaultOrigin,
        connection?.Origin ?? Validation.DefaultOrigin, deviceId, connection != null,
        versions?.Value.Length ?? 0, chapters.Count, pending.Count, authenticationError?.Message, purgeRevision);

    public void Dispose()
    {
        connection?.Dispose();
        worker.Dispose();
    }

    public void SetAccess(string? grant) => worker.SetAccess(grant);

    public async Task<Credential> Enroll(JsonElement options)
    {
        try { return await worker.Enroll(options); }
        catch (RpcError ex) when (ex.DeviceDenied)
        {
            // The denial applies to the installation, including the connection
            // still serving cached reads while its token was being renewed.
            if (connection?.Origin == Validation.Origin(options.Field("origin").StringValue(), allowLoopback))
                Disconnect(ex);
            throw;
        }
    }

    public Task<AccountDevicesResult> ListDevices(string origin) => worker.ListDevices(origin);

    public async Task<AccountDevicesResult> RemoveDevice(string origin, string targetDeviceId)
    {
        var result = await worker.RemoveDevice(origin, targetDeviceId);
        if (result.RemovedCurrent == true) Disconnect();
        return result;
    }

    private void Disconnect(RpcError? error = null)
    {
        connection?.Dispose();
        connection = null;
        deviceId = "";
        worker.ClearProofs();
        authenticationError = error;
        PurgeCache();
        purgeRevision = null;
    }

    public void PurgeCache()
    {
        ClearContent();
        pending.Clear();
    }

    // Credential renewal keeps pending FUMS retries for the same installation.
    private void ClearContent()
    {
        versions = null;
        books.Clear();
        chapters.Clear();
        receipts.Clear();
        reported.Clear();
    }

    public async Task<ProviderStatus> Configure(JsonElement config)
    {
        if (config.IsMissing())
        {
            worker.SetAccess(null);
            Disconnect();
            return Status;
        }

        var rawOrigin = config.Field("origin");
        if (config.Field("deviceId").StringValue() is not string rawId ||
            config.Field("token").ValueKind != JsonValueKind.String ||
            !rawOrigin.IsMissing() && rawOrigin.ValueKind != JsonValueKind.String)
            throw RpcError.Invalid("Invalid provider configuration");

        var device = Validation.DeviceId(rawId.Trim()) ?? throw RpcError.Invalid("Invalid EMS device ID.");
        var origin = Validation.Origin(rawOrigin.StringValue(), allowLoopback);
        var token = SecretToken.Read(config.Field("token"), RpcError.Invalid("Invalid Worker access token."), trim: true);
        var candidate = new Credential(origin, token, device);
        try
        {
            // Keep the previous connection on probe failure unless this installation lost access.
            var (available, revision) = await Post("versions", new(), r =>
                (ReadVersions(r), Nonempty(Optional(r, "purgeRevision"))), candidate);
            if (available.Length == 0) throw RpcError.Runtime("No enabled API.Bible translations for this device.");
            if (connection?.Origin != origin || deviceId != device) pending.Clear();
            connection?.Dispose();
            connection = candidate;
            deviceId = device;
            authenticationError = null;
            ClearContent();
            purgeRevision = revision;
            versions = new(available, Environment.TickCount64 + MetadataTtl);
            return Status;
        }
        finally
        {
            if (connection != candidate) candidate.Dispose();
        }
    }

    private async Task<T> Post<T>(string operation, WorkerRequest request, Func<JsonElement, T> parse,
        Credential? candidate = null, CancellationToken cancellation = default)
    {
        // Requests already waiting on the RPC loop must see the same rejection
        // until the desktop installs a new credential.
        if (candidate == null && authenticationError != null) throw new RpcError(authenticationError.Code, authenticationError.Message);
        var auth = candidate ?? connection ?? throw RpcError.Runtime("Connect the ems.church Bible Worker first.");
        try { return await worker.Post(auth, operation, request, parse, cancellation); }
        catch (RpcError ex) when (ex.InvalidatesConnection)
        {
            if (candidate == null || ex.DeviceDenied && connection?.Origin == candidate.Origin) Disconnect(ex);
            else worker.ClearProofs();
            throw;
        }
    }

    private static string Required(JsonElement item, string key) => item.GetProperty(key).GetString() ?? throw new JsonException();
    private static string Optional(JsonElement item, string key) => item.TryGetProperty(key, out _) ? Required(item, key) : "";
    private static bool Flag(JsonElement item, string key) => item.TryGetProperty(key, out var value) && value.GetBoolean();
    private static string? Nonempty(string text) => text.Length == 0 ? null : text;

    private BibleVersion[] ReadVersions(JsonElement response) =>
        response.GetProperty("versions").EnumerateArray().Select(item =>
        {
            string name = Required(item, "name");
            string notice = Required(item, "notice");
            string url = Required(item, "infoUrl");
            string copyright = Optional(item, "copyright");
            bool publicDomain = Flag(item, "publicDomain");
            var attribution = new Attribution(Required(item, "abbreviation"), name, notice, Required(item, "shortText"),
                publicDomain, Flag(item, "requiresAttribution") || !publicDomain, Id, Nonempty(copyright.Trim()),
                notice, Nonempty(url.Trim()), Nonempty(Optional(item, "apiBibleUrl").Trim()));
            return new BibleVersion($"{Id}.{Required(item, "id")}", name, "api.bible", Id, "API.Bible",
                Nonempty(Optional(item, "language")), Nonempty(url), Nonempty(copyright), attribution);
        }).ToArray();

    public async Task<BibleVersion[]> Versions()
    {
        if (versions == null || versions.Expires <= Environment.TickCount64)
        {
            var available = await Post("versions", new(), ReadVersions);
            versions = new(available, Environment.TickCount64 + MetadataTtl);
        }
        return versions.Value;
    }

    private static Book ReadBook(JsonElement item)
    {
        var numbers = item.TryGetProperty("numbers", out var n)
            ? n.EnumerateArray().Select(x => x.GetUInt32()).Where(x => x is > 0 and <= 200).Distinct().Order().ToArray()
            : null;
        var aliases = item.TryGetProperty("aliases", out var a)
            ? a.EnumerateArray().Select(x => x.GetString() ?? throw new JsonException()).ToArray() : null;
        return new(item.GetProperty("id").GetUInt64(), Required(item, "code"), Required(item, "name"),
            Required(item, "testament"), Nonempty(Required(item, "abbreviation")), Nonempty(Required(item, "title")),
            Math.Min(item.GetProperty("chapters").GetUInt32(), 200u), numbers, aliases?.Length > 0 ? aliases : null);
    }

    private async Task<Book[]> Books(string id)
    {
        var now = Environment.TickCount64;
        if (books.TryGetValue(id, out var cached) && cached.Expires > now) return cached.Value;
        var list = await Post("books", new(Id: id), r => r.GetProperty("books").EnumerateArray()
            .Select(ReadBook).Where(b => b.Numbers?.Length > 0 || b.Numbers == null && b.Chapters > 0).ToArray());
        if (list.Length == 0) throw RpcError.Runtime("API.Bible returned no books for this translation.");
        foreach (var pair in books)
            if (pair.Value.Expires <= now) books.Remove(pair.Key);
        if (books.Count >= 32) books.Remove(books.MinBy(p => p.Value.Expires).Key);
        books[id] = new(list, Environment.TickCount64 + MetadataTtl);
        return list;
    }

    private Chapter? CachedChapter(string id, string code)
    {
        long now = Environment.TickCount64;
        chapters.RemoveAll(c => c.Expires <= now);
        var index = chapters.FindIndex(c => c.Value.Id == id && c.Value.Code == code);
        if (index < 0) return null;
        var cached = chapters[index];
        chapters.RemoveAt(index);
        chapters.Add(cached);
        return cached.Value with { MaxAgeMs = (ulong)(cached.Expires - now) };
    }

    private async Task<Chapter> LoadChapter(string id, ResolvedReference resolved)
    {
        string code = resolved.ChapterId;
        if (CachedChapter(id, code) is { } cached) return cached;
        await FlushPending();
        var chapter = await Post("chapter", new(Id: id, Chapter: code), r =>
        {
            var rows = r.GetProperty("rows").EnumerateArray().Select(row => new Verse(
                row.GetProperty("verseNumber").GetUInt32(), row.Field("verseEnd").IsMissing() ? null : row.GetProperty("verseEnd").GetUInt32(),
                Required(row, "text"), row.GetProperty("verse").GetUInt32())).ToArray();
            return new Chapter(id, code, rows, Required(r, "receipt"), r.GetProperty("maxAgeMs").GetUInt64(), Optional(r, "copyright"));
        });
        if (chapter.Rows.Length == 0 || string.IsNullOrWhiteSpace(chapter.Receipt) || chapter.MaxAgeMs is 0 or > MaxViewTtl)
            throw RpcError.Runtime("Invalid Scripture chapter from Bible Worker.");
        if (chapters.Count == 64) chapters.RemoveAt(0);
        chapters.Add(new(chapter, Environment.TickCount64 + (long)chapter.MaxAgeMs));
        return chapter;
    }

    public async Task<object> Lookup(Translation translation, string method, string input, string? chapter, JsonElement options)
    {
        var (version, id) = translation;
        string mode = options.Field("mode").StringValue() ?? "words";
        if (method == "bible.searchText" && string.IsNullOrWhiteSpace(input)) return new SearchResult(version, input, mode, []);

        var meta = (await Versions()).FirstOrDefault(v => v.Abbreviation == version.Trim())
            ?? throw RpcError.Runtime("API.Bible translation unavailable.");
        var catalog = await Books(id);
        switch (method)
        {
            case "bible.getBookMetadata": return new BookMetadata(version, meta.Attribution, catalog);
            case "bible.getBookInfo": return References.Find(catalog, input)?.Chapters ?? 0u;
            case "bible.suggestReferences":
                return References.Suggest(version, catalog, input, code => CachedChapter(id, code)?.Rows);
            case "bible.searchText": return await Search(translation, meta, catalog, input.Trim(), mode, options);
        }

        try
        {
            // Every chapter read, including getChapterInfo, goes through this
            // translation's book list and its explicit chapter numbers first.
            var resolved = References.Resolve(catalog, input, chapter);
            if (method == "bible.resolveReference")
            {
                // Books don't advertise verse coverage. Check explicit selections
                // against the same rows as getPassage without creating a view.
                if (resolved.Selected.Length > 0)
                {
                    var available = (await LoadChapter(id, resolved)).Rows;
                    try { resolved.Filter(available); }
                    catch (ReferenceError ex)
                    {
                        // Only a translation switch uses this hint. Typed references
                        // still fail, and no Scripture or view receipt is returned.
                        return new ReferenceResult(version, Input: Nonempty(input), Error: ex.Message,
                            Book: resolved.Book.Name, BookAbbreviation: resolved.Book.Abbreviation,
                            Chapter: resolved.Chapter, FirstAvailableVerse: available[0].VerseNumber);
                    }
                }
                return resolved.Result(version) with
                {
                    Input = Nonempty(input),
                    ChapterCount = resolved.Book.Chapters == 0 ? null : resolved.Book.Chapters,
                    SelectedVerses = resolved.Selected.Length == 0 ? null : resolved.Selected
                };
            }

            var data = await LoadChapter(id, resolved);
            if (method == "bible.getChapterInfo")
                return data.Rows.Max(row => row.VerseEnd ?? row.VerseNumber);
            var rows = resolved.Filter(data.Rows);
            var attribution = CreateView(meta.Attribution, data.Receipt, data.MaxAgeMs, data.Copyright);
            string text = rows.Length == 1 ? rows[0].Text : string.Join("\n", rows.Select(r => $"{r.VerseNumber}. {r.Text}"));
            if (method == "bible.getText")
                return new TextResult(version, attribution, resolved.Chapter.ToString(), resolved.Selector, Nonempty(text), rows);
            return resolved.Result(version) with
            {
                SelectedVerses = rows.Select(r => r.VerseNumber).ToArray(), Attribution = attribution, Verses = rows, Text = text
            };
        }
        catch (ReferenceError ex)
        {
            // Missing Scripture is a result with an error field, not an RPC transport failure.
            if (method == "bible.getChapterInfo") return 0u;
            if (method == "bible.getText") return new TextResult(version, new(), chapter!, Error: ex.Message);
            if (method == "bible.resolveReference") return new ReferenceResult(version, Input: Nonempty(input), Error: ex.Message);
            return new ReferenceResult(version, SelectedVerses: [], Attribution: new(), Verses: [], Text: "", Error: ex.Message);
        }
    }

    private async Task<SearchResult> Search(Translation translation, BibleVersion meta, Book[] catalog, string query, string mode, JsonElement options)
    {
        var (version, id) = translation;
        ulong Read(string key, ulong fallback) => options.Field(key).IsMissing() ? fallback : options.GetProperty(key).GetUInt64();
        var body = new WorkerRequest(Id: id, Query: query, Limit: Math.Clamp(Read("limit", 25), 1UL, 50UL),
            Offset: Math.Min(Read("offset", 0), 500UL));
        return await Post("search", body, r =>
        {
            var attribution = CreateView(meta.Attribution, Required(r, "receipt"), r.GetProperty("maxAgeMs").GetUInt64(), meta.Copyright);
            var results = r.GetProperty("results").EnumerateArray().Select((item, index) =>
            {
                var code = Required(item, "bookCode");
                var book = catalog.FirstOrDefault(b => b.Code == code);
                return new SearchItem(version, attribution, Required(item, "reference"), book?.Name ?? code,
                    book?.Id ?? 0, item.GetProperty("chapter").GetUInt32(), item.GetProperty("verse").GetUInt32(),
                    Required(item, "text"), index + 1);
            }).ToArray();
            return new SearchResult(version, query, mode, results);
        });
    }

    private static long Now => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    private Attribution CreateView(Attribution basis, string receipt, ulong maxAge, string? copyright)
    {
        long now = Now;
        long expires = now + (long)Math.Min(maxAge, MaxViewTtl);
        string id = Guid.NewGuid().ToString();
        var previousCount = receipts.Count;
        foreach (var pair in receipts)
            if (pair.Value.Expires <= now) receipts.Remove(pair.Key);
        if (receipts.Count >= 256) receipts.Remove(receipts.MinBy(p => p.Value.Expires).Key);
        if (receipts.Count < previousCount) reported.RemoveWhere(k => !receipts.ContainsKey(k.View));
        receipts.Add(id, new(receipt, expires));
        return basis with { ViewId = id, ExpiresAt = expires, Copyright = string.IsNullOrEmpty(copyright) ? basis.Copyright : copyright };
    }

    private Task<bool> SendView(Receipt receipt, CancellationToken cancellation = default) =>
        Post("view", new(Receipt: receipt.Value, SessionId: sessionId),
            r => r.GetProperty("accepted").GetBoolean(), cancellation: cancellation);

    private async Task FlushPending()
    {
        if (pending.Count == 0) return;
        // A reporting outage must not consume the whole interactive RPC deadline.
        using var budget = new CancellationTokenSource(TimeSpan.FromSeconds(2));
        int attempts = 0;
        while (pending.Count > 0 && attempts < 4 && !budget.IsCancellationRequested)
        {
            var receipt = pending.Dequeue();
            if (receipt.Expires <= Now) continue;
            attempts++;
            try { if (await SendView(receipt, budget.Token)) continue; }
            // Post clears all receipts on 401. The old device's reports cannot
            // be delivered after re-enrollment.
            catch (RpcError ex) when (!ex.InvalidatesConnection) { /* Retry on a later cache miss or report. */ }
            pending.Enqueue(receipt);
            break;
        }
    }

    // Direct RPC clients can supply much larger fields than Electron. Keep
    // fixed-size comparisons without retaining the displayed references.
    private static string UsageHash(string value) =>
        Convert.ToHexString(SHA256.HashData(MemoryMarshal.AsBytes(value.AsSpan().Trim())));

    public async Task<UsageResult> ReportUsage(UsageEvent usage)
    {
        if (connection == null) throw RpcError.Runtime("Connect the ems.church Bible Worker first.");
        string viewId = usage.ViewId.Trim();
        if (!receipts.TryGetValue(viewId, out var receipt) || receipt.Expires <= Now)
            throw RpcError.Runtime("Bible view expired.");
        var key = (viewId, UsageHash(usage.DisplayKind), UsageHash(usage.Reference));
        if (reported.Contains(key)) return new(true, true, false);

        await FlushPending();
        bool queued = false;
        bool accepted;
        try { accepted = await SendView(receipt); }
        catch (RpcError ex) when (!ex.InvalidatesConnection)
        {
            if (pending.Count >= 64) throw RpcError.Runtime("Bible view retry queue is full.");
            pending.Enqueue(receipt);
            queued = true;
            accepted = true;
        }
        if (!accepted) throw RpcError.Runtime("Bible view was not accepted.");
        if (reported.Count >= 1024) reported.Remove(reported.First());
        reported.Add(key);
        return new(true, false, queued);
    }
}
