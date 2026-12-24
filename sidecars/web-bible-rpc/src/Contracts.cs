using System.Text.Json.Serialization;

namespace WebBibleRpc;

internal sealed class RpcError(int code, string message) : Exception(message)
{
    public int Code => code;
    public bool DeviceDenied => Code is -32004 or -32005;
    public bool InvalidatesConnection => Code == -32001 || DeviceDenied;
    public static RpcError Invalid(string message) => new(-32602, message);
    public static RpcError Runtime(string message) => new(-32000, message);
}

internal sealed record ProviderStatus(
    string ProviderId, string DisplayName, string DefaultOrigin, string Origin, string DeviceId,
    bool Connected, int VersionCount, int CacheEntries, int PendingViews, string? LastError,
    string? PurgeRevision = null);

internal sealed record Attribution(
    string Abbreviation = "", string Version = "", string Text = "", string ShortText = "",
    bool PublicDomain = false, bool RequiresAttribution = false, string? Provider = null,
    string? Copyright = null, string? CopyrightInfo = null, string? InfoUrl = null,
    string? ApiBibleUrl = null, string? ViewId = null, long? ExpiresAt = null);

internal sealed record BibleVersion(
    string Abbreviation, string Version, string Source, string Provider, string ProviderLabel,
    string? Language, string? InfoUrl, string? Copyright, Attribution Attribution);

internal sealed record Book(
    ulong Id, string Code, string Name, string Testament, string? Abbreviation, string? Title,
    uint Chapters, uint[]? Numbers, string[]? Aliases);
internal sealed record BookMetadata(string Version, Attribution Attribution, Book[] Books);
internal sealed record Verse(uint VerseNumber, uint? VerseEnd, string Text, [property: JsonPropertyName("verse")] uint Number);

internal sealed record ReferenceResult(
    string Version, string Reference = "", string Book = "", ulong BookId = 0, uint Chapter = 0,
    string? BookAbbreviation = null, uint? Verse = null, uint? VerseEnd = null, string? VerseSelector = null,
    uint[]? SelectedVerses = null, string? Input = null, uint? ChapterCount = null,
    Attribution? Attribution = null, Verse[]? Verses = null, string? Text = null, string? Error = null,
    uint? FirstAvailableVerse = null);

internal sealed record TextResult(
    string Version, Attribution Attribution, string Chapter, string? Verse = null,
    string? Text = null, Verse[]? VerseRows = null, string? Error = null);
internal sealed record Suggestion(
    string Type, string Label, string Reference, string Version, string Book, ulong BookId,
    uint Chapter, uint? Verse = null, uint? VerseEnd = null);
internal sealed record SuggestionResult(string Input, string Version, Suggestion[] Suggestions);

internal sealed record SearchItem(
    string Version, Attribution Attribution, string Reference, string Book, ulong BookId,
    uint Chapter, uint Verse, string Text, int Rank);
internal sealed record SearchResult(string Version, string Query, string Mode, SearchItem[] Results);
internal sealed record UsageEvent(string? Version, string ViewId, string DisplayKind, string Reference);
internal sealed record UsageResult(bool Accepted, bool Deduplicated, bool Queued);

internal sealed record WorkerRequest(
    string? Id = null, string? Chapter = null, string? Query = null, ulong? Limit = null,
    ulong? Offset = null, string? Receipt = null, string? SessionId = null, string? DeviceId = null);

internal sealed record AccountDevice(
    string DeviceId, long FirstSeen, long LastSeen, string Country, bool Current);
internal sealed record AccountDevicesResult(
    int Seats, int RemovalsUsed, int RemovalsLimit, int RemovalWindowDays,
    long? NextRemovalAt, AccountDevice[] Devices, bool? Removed = null, bool? RemovedCurrent = null);

internal sealed record Credential(
    string Origin, SecretToken Token, string? DeviceId = null, string? TokenType = null, long? ExpiresAt = null)
    : IDisposable
{
    public void Dispose() => Token.Dispose();
}

// Explicit wire types keep the self-contained, trimmed executable free of reflection dependencies.
[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase,
    DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull)]
[JsonSerializable(typeof(WorkerRequest))]
[JsonSerializable(typeof(Credential))]
[JsonSerializable(typeof(ProviderStatus))]
[JsonSerializable(typeof(ProviderStatus[]))]
[JsonSerializable(typeof(BibleVersion[]))]
[JsonSerializable(typeof(BookMetadata))]
[JsonSerializable(typeof(uint))]
[JsonSerializable(typeof(ReferenceResult))]
[JsonSerializable(typeof(TextResult))]
[JsonSerializable(typeof(SuggestionResult))]
[JsonSerializable(typeof(SearchResult))]
[JsonSerializable(typeof(UsageResult))]
[JsonSerializable(typeof(AccountDevicesResult))]
[JsonSerializable(typeof(System.Text.Json.Nodes.JsonObject))]
internal partial class WireJson : JsonSerializerContext;
