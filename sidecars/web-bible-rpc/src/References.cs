using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;

namespace WebBibleRpc;

internal sealed class ReferenceError(string message) : Exception(message);

internal sealed record ResolvedReference(Book Book, uint Chapter, string? Selector, uint[] Selected)
{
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
        foreach (var book in books)
        {
            string name = Token(book.Name);
            if (name == query || Token(book.Code) == query || Token(book.Abbreviation) == query ||
                Token(book.Title) == query || book.Aliases?.Any(a => Token(a) == query) == true ||
                name is "psalm" or "psalms" && query is "psalm" or "psalms")
                return book;
        }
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

    public static ResolvedReference Resolve(Book[] books, string input)
    {
        const string unknown = "Unknown Bible reference.";
        string normalized = Normalize(input);
        int space = normalized.LastIndexOf(' ');
        if (space <= 0 || Encoding.UTF8.GetByteCount(normalized) > 512) throw new ReferenceError(unknown);
        string[] tail = normalized[(space + 1)..].Split(':', 2);
        if (!uint.TryParse(tail[0], NumberStyles.None, null, out uint chapter) || chapter is 0 or > 200)
            throw new ReferenceError(unknown);
        var book = Find(books, normalized[..space]) ?? throw new ReferenceError(unknown);
        if (book.Numbers != null ? !book.Numbers.Contains(chapter) : chapter > book.Chapters)
            throw new ReferenceError($"{book.Name} has no chapter {chapter}.");
        string? selector = tail.Length > 1 && tail[1].Length > 0 ? tail[1] : null;
        return new(book, chapter, selector, ParseSelector(selector));
    }

    public static SuggestionResult Suggest(string version, Book[] books, string input)
    {
        try
        {
            var resolved = Resolve(books, input);
            return new(input, version, [new("reference", resolved.Canonical, resolved.Canonical, version,
                resolved.Book.Name, resolved.Book.Id, resolved.Chapter, resolved.Verse, resolved.VerseEnd)]);
        }
        catch (ReferenceError)
        {
            string prefix = Token(input);
            var suggestions = books.Where(b => Token(b.Name).StartsWith(prefix, StringComparison.Ordinal) ||
                    Token(b.Abbreviation).StartsWith(prefix, StringComparison.Ordinal))
                .Take(12).Select(b => new Suggestion("book", $"{b.Name} 1", $"{b.Name} 1", version, b.Name, b.Id, 1));
            return new(input, version, suggestions.ToArray());
        }
    }
}
