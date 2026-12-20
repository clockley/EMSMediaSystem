using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;

namespace WebBibleRpc;

internal sealed class ReferenceError(string message) : Exception(message);

internal sealed record ResolvedReference(Book Book, uint Chapter, string? Selector, uint[] Selected)
{
    public string ChapterId => $"{Book.Code}.{Chapter}";
    public string Canonical => $"{Book.Name} {Chapter}" + (Selector == null ? "" : $":{Selector}");
    public uint? Verse => Selected.Length == 0 ? null : Selected[0];
    public uint? VerseEnd => Selected.Length > 1 && !Selector!.Contains(',') ? Selected[^1] : null;

    public ReferenceResult Result(string version) =>
        new(version, Canonical, Book.Name, Book.Id, Chapter, Book.Abbreviation, Verse, VerseEnd, Selector);

    public Verse[] Filter(Verse[] rows)
    {
        // Whole chapters remain browsable even when longer than the selection limit.
        if (Selected.Length == 0) return rows;
        return Selected.Select(n => rows.FirstOrDefault(r => r.VerseNumber <= n && n <= (r.VerseEnd ?? r.VerseNumber))
                ?? throw new ReferenceError("Verse unavailable."))
            .DistinctBy(row => row.VerseNumber).ToArray();
    }
}

internal static class References
{
    private static string Normalize(string input) =>
        Regex.Replace(Regex.Replace(input.Trim(), @"\s+", " "), @" ?([:,-]) ?", "$1");

    private static string Token(string? value) =>
        new string((value ?? "").Where(char.IsLetterOrDigit).ToArray()).ToLowerInvariant();

    public static Book? Find(Book[] books, string input)
    {
        string query = Token(input);
        if (query.Length == 0) return null;
        // A localized abbreviation can collide with a different book's code
        // or name. Never resolve an ambiguous alias by catalog order.
        var exact = books.FirstOrDefault(b => Token(b.Name) == query)
            ?? books.FirstOrDefault(b => Token(b.Code) == query);
        if (exact != null) return exact;
        var aliases = books.Where(b => Token(b.Abbreviation) == query || Token(b.Title) == query ||
            b.Aliases?.Any(a => Token(a) == query) == true ||
            query is "psalm" or "psalms" && Token(b.Name) is "psalm" or "psalms").Take(2).ToArray();
        if (aliases.Length != 0) return aliases.Length == 1 ? aliases[0] : null;
        if (Encoding.UTF8.GetByteCount(query) < 3) return null;
        var matches = books.Where(b => Token(b.Name).StartsWith(query, StringComparison.Ordinal)).Take(2).ToArray();
        return matches.Length == 1 ? matches[0] : null;
    }

    private static uint[] ParseSelector(string? selector)
    {
        if (selector == null) return [];
        var verses = new SortedSet<uint>();
        foreach (string part in selector.Split(','))
        {
            if (part.Length == 0) throw new ReferenceError("Invalid verse selector.");
            string[] range = part.Split('-', 2);
            if (!uint.TryParse(range[0], NumberStyles.None, null, out uint start) ||
                !uint.TryParse(range[^1], NumberStyles.None, null, out uint end))
                throw new ReferenceError("Invalid verse number.");
            if (start == 0 || start > end || end > 250) throw new ReferenceError("Invalid verse range.");
            for (uint n = start; n <= end; n++)
            {
                verses.Add(n);
                if (verses.Count > 100) throw new ReferenceError("API.Bible terms limit selections to at most 100 verses.");
            }
        }
        return verses.ToArray();
    }

    public static ResolvedReference Resolve(Book[] books, string input, string? chapterInput = null)
    {
        const string unknown = "Unknown Bible reference.";
        string name = Normalize(input);
        string numbers;
        if (chapterInput == null)
        {
            int space = name.LastIndexOf(' ');
            if (space <= 0) throw new ReferenceError(unknown);
            numbers = name[(space + 1)..];
            name = name[..space];
        }
        else numbers = Normalize(chapterInput);
        if (Encoding.UTF8.GetByteCount(name) + 1 + Encoding.UTF8.GetByteCount(numbers) > 512)
            throw new ReferenceError(unknown);
        string[] tail = numbers.Split(':', 2);
        if (!uint.TryParse(tail[0], NumberStyles.None, null, out uint chapter) || chapter is 0 or > 200)
            throw new ReferenceError(unknown);
        var book = Find(books, name) ?? throw new ReferenceError(unknown);
        if (book.Numbers != null ? !book.Numbers.Contains(chapter) : chapter > book.Chapters)
            throw new ReferenceError($"{book.Name} has no chapter {chapter}.");
        string? selector = tail.ElementAtOrDefault(1);
        return new(book, chapter, selector, ParseSelector(selector));
    }

    public static SuggestionResult Suggest(string version, Book[] books, string input,
        Func<string, Verse[]?>? cachedRows = null)
    {
        try
        {
            var resolved = Resolve(books, input);
            // Typing a reference must never start a chapter download.
            if (resolved.Selected.Length > 0 && cachedRows?.Invoke(resolved.ChapterId) is { } rows)
                resolved.Filter(rows);
            return new(input, version, [new("reference", resolved.Canonical, resolved.Canonical, version,
                resolved.Book.Name, resolved.Book.Id, resolved.Chapter, resolved.Verse, resolved.VerseEnd)]);
        }
        catch (ReferenceError)
        {
            string prefix = Token(input);
            var suggestions = books.Where(b => Token(b.Name).StartsWith(prefix, StringComparison.Ordinal) ||
                    Token(b.Abbreviation).StartsWith(prefix, StringComparison.Ordinal))
                .Take(12).Select(b =>
                {
                    uint first = b.Numbers?.Min() ?? 1;
                    return new Suggestion("book", $"{b.Name} {first}", $"{b.Name} {first}", version, b.Name, b.Id, first);
                });
            return new(input, version, suggestions.ToArray());
        }
    }
}
