using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace WebBibleRpc;

internal interface IWebBibleProvider
{
    string Id { get; }
    ProviderStatus Status { get; }
    void SetAccess(string? grant);
    Task<Credential> Enroll(JsonElement options);
    Task<AccountDevicesResult> ListDevices(string origin);
    Task<AccountDevicesResult> RemoveDevice(string origin, string deviceId);
    Task<ProviderStatus> Configure(JsonElement config);
    void PurgeCache();
    Task<BibleVersion[]> Versions();
    Task<object> Lookup(Translation translation, string method, string input, string? chapter, JsonElement options);
    Task<UsageResult> ReportUsage(UsageEvent usage);
}

internal readonly record struct Translation(string Version, string RemoteId);

internal sealed partial class RpcServer(CredentialStore credentials, params IWebBibleProvider[] providers)
{
    private IWebBibleProvider? Find(string? id) => providers.FirstOrDefault(p => p.Id == id);

    private IWebBibleProvider Provider(string id) =>
        Find(id) ?? throw RpcError.Invalid($"Unknown web Bible provider: {id}");

    private (IWebBibleProvider, Translation) Resolve(string version)
    {
        string[] parts = version.Trim().Split('.', 2);
        if (parts.Length != 2 || parts[1].Length == 0 || !Validation.IsProviderId(parts[0]))
            throw RpcError.Invalid($"Unrecognized web Bible version identifier: {version}");
        return (Provider(parts[0]), new(version, parts[1]));
    }

    internal async Task<object?> Dispatch(string method, JsonElement parameters)
    {
        if (!parameters.IsMissing() && parameters.ValueKind != JsonValueKind.Array)
            throw RpcError.Invalid("JSON-RPC params must be an array");
        JsonElement[] args = parameters.IsMissing() ? [] : parameters.EnumerateArray().ToArray();
        JsonElement Required(int i, string name) => i < args.Length ? args[i]
            : throw RpcError.Invalid($"Missing required parameter: {name}");
        string Text(int i, string name) => Required(i, name).ValueKind switch
        {
            JsonValueKind.String => args[i].GetString()!,
            JsonValueKind.Number => args[i].GetRawText(),
            _ => throw RpcError.Invalid($"Parameter '{name}' must be a string")
        };

        switch (method)
        {
            case "webBible.ready":
            case "bible.ready":
                return new JsonObject { ["ready"] = true };
            case "webBible.credentials.get":
            case "webBible.credentials.set":
            case "webBible.credentials.delete":
                return credentials.Dispatch(method, args, Find(args.ElementAtOrDefault(0).StringValue()) != null);
            case "webBible.listProviders":
                return providers.Select(p => p.Status).ToArray();
            case "webBible.setAccess":
                if (args.Length != 2 || args[1].ValueKind != JsonValueKind.String)
                    throw RpcError.Invalid("Invalid Web Bible access parameters.");
                Provider(Text(0, "providerId")).SetAccess(args[1].GetString());
                return new JsonObject { ["accepted"] = true };
            case "webBible.enrollProvider":
                if (args.Length != 2) throw RpcError.Invalid("Invalid enrollment parameters.");
                var enrolling = Find(args[0].StringValue()) ?? throw RpcError.Invalid("Unknown enrollment provider.");
                return await enrolling.Enroll(args[1]);
            case "webBible.listDevices":
                if (args.Length != 2) throw RpcError.Invalid("Invalid device list parameters.");
                return await Provider(Text(0, "providerId")).ListDevices(Text(1, "origin"));
            case "webBible.removeDevice":
                if (args.Length != 3) throw RpcError.Invalid("Invalid device removal parameters.");
                return await Provider(Text(0, "providerId")).RemoveDevice(Text(1, "origin"), Text(2, "deviceId"));
            case "webBible.configureProvider":
                return await Provider(Text(0, "providerId")).Configure(args.ElementAtOrDefault(1));
            case "webBible.purgeCache":
                string? id = args.ElementAtOrDefault(0).StringValue();
                if (!string.IsNullOrWhiteSpace(id)) Provider(id).PurgeCache();
                else foreach (var p in providers) p.PurgeCache();
                return new JsonObject { ["purged"] = true };
            case "bible.getVersions":
                string? providerId = args.ElementAtOrDefault(0).StringValue();
                var versions = new List<BibleVersion>();
                foreach (var p in providers)
                {
                    if (providerId != null && p.Id != providerId) continue;
                    try { versions.AddRange(await p.Versions()); }
                    // Only a provider-specific request can identify which credential to replace.
                    catch (RpcError ex) when (providerId == null || !ex.InvalidatesConnection && ex.Code != -32003) { /* Omit unavailable providers. */ }
                }
                return versions.ToArray();
            case "bible.reportUsage":
                var usage = ParseUsage(Required(0, "event"));
                if (!string.IsNullOrWhiteSpace(usage.Version))
                    return await Resolve(usage.Version).Item1.ReportUsage(usage);
                foreach (var p in providers)
                {
                    try { return await p.ReportUsage(usage); }
                    catch (RpcError ex) when (!ex.InvalidatesConnection) { /* A receipt without a version can belong to any provider. */ }
                }
                throw RpcError.Runtime("Bible view receipt was not found or has expired.");
        }

        string? argument = method switch
        {
            "bible.getBookMetadata" or "bible.suggestReferences" => null,
            "bible.getBookInfo" or "bible.getChapterInfo" or "bible.getText" => "book",
            "bible.resolveReference" or "bible.getPassage" => "reference",
            "bible.searchText" => "query",
            _ => throw new RpcError(-32601, $"Unknown method: {method}")
        };
        var version = Text(0, "version");
        var input = argument == null ? args.ElementAtOrDefault(1).StringValue() ?? "" : Text(1, argument);
        var third = args.ElementAtOrDefault(2);
        string? chapter = null;
        if (method == "bible.getText") chapter = Text(2, "chapter");
        if (method == "bible.getChapterInfo")
        {
            Required(2, "chapter");
            if (!uint.TryParse(third.ToString().Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out var number) || number == 0)
                throw RpcError.Invalid("Invalid chapter");
            chapter = number.ToString();
        }
        if (method == "bible.searchText" && !third.IsMissing())
        {
            static bool ValidNumber(JsonElement n) => n.IsMissing() || n.ValueKind == JsonValueKind.Number && n.TryGetUInt64(out _);
            var mode = third.Field("mode");
            if (third.ValueKind != JsonValueKind.Object || !ValidNumber(third.Field("limit")) ||
                !ValidNumber(third.Field("offset")) || !mode.IsMissing() && mode.ValueKind != JsonValueKind.String)
                throw RpcError.Invalid("Invalid search options");
        }
        var (provider, translation) = Resolve(version);
        return await provider.Lookup(translation, method, input, chapter, third);
    }

    private static UsageEvent ParseUsage(JsonElement value)
    {
        string Read(string key, bool optional = false)
        {
            var field = value.Field(key);
            if (optional && field.ValueKind == JsonValueKind.Undefined) return "";
            return field.StringValue() ?? throw RpcError.Invalid("Invalid usage event");
        }
        return new(value.Field("version").IsMissing() ? null : Read("version"), Read("viewId"),
            Read("displayKind", true), Read("reference", true));
    }
}
