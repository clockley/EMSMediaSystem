using Xunit;

namespace WebBibleRpc.Tests;

public class ReferenceTests
{
    private static readonly Book[] Books =
    [
        new(19, "PSA", "Psalms", "OT", "Ps", null, 150, null, null),
        new(43, "JHN", "John", "NT", "Jhn", "The Gospel According to John", 21, [1, 3], ["Jn"]),
        new(62, "1JN", "1 John", "NT", null, null, 5, null, null),
        new(1, "GEN", "Genesis", "OT", null, null, 50, null, null),
        new(2, "OTH", "General", "OT", null, null, 2, null, null)
    ];

    [Theory]
    [InlineData("  Jn. 3 : 16 - 18, 17, 1  ", "John 3:16-18,17,1")]
    [InlineData("1John 3:16", "1 John 3:16")]
    [InlineData("psalm 119", "Psalms 119")]
    [InlineData("The Gospel According to John 3", "John 3")]
    [InlineData("joh 1", "John 1")]
    public void CanonicalizesReferences(string input, string expected) =>
        Assert.Equal(expected, References.Resolve(Books, input).Canonical);

    [Theory]
    [InlineData("John 2", "John has no chapter 2.")]
    [InlineData("Gene 1", "Unknown Bible reference.")]
    [InlineData("John 0", "Unknown Bible reference.")]
    [InlineData("John 3:16-1", "Invalid verse range.")]
    [InlineData("John 3:251", "Invalid verse range.")]
    [InlineData("John 3:", "Invalid verse selector.")]
    [InlineData("John 3:16,", "Invalid verse selector.")]
    [InlineData("John 3:1-101", "API.Bible terms limit selections to at most 100 verses.")]
    public void RejectsInvalidReferences(string input, string message) =>
        Assert.Equal(message, Assert.Throws<ReferenceError>(() => References.Resolve(Books, input)).Message);

    [Fact]
    public void BookCodesAndNamesOutrankAliasesAndAmbiguousAliasesAreRejected()
    {
        Book[] books = [
            new(1, "JDG", "Judges", "OT", "Jud", null, 21, null, ["J", "Jude"]),
            new(2, "JUD", "Jude", "NT", "J", null, 1, null, null)
        ];
        Assert.Null(References.Find(books, "J"));
        Assert.Equal("JUD", References.Find(books, "Jude")?.Code);
        Assert.Throws<ReferenceError>(() => References.Resolve(books, "JUD 2"));
        Assert.Throws<ReferenceError>(() => References.Resolve(Books, "1", "John 3"));
    }

    [Fact]
    public void SelectionLimitDoesNotApplyToWholeChapter()
    {
        Verse[] rows = Enumerable.Range(1, 176).Select(n => new Verse((uint)n, null, "text", (uint)n)).ToArray();
        Assert.Equal(176, References.Resolve(Books, "Psalm 119").Filter(rows).Length);
        Assert.Equal(100, References.Resolve(Books, "Psalm 119:1-100,2").Filter(rows).Length);
    }

    [Fact]
    public void SelectsEachMergedRowOnceAndPreservesGaps()
    {
        Verse[] rows = [new(1, 2, "one and two", 1), new(4, null, "four", 4)];
        var resolved = References.Resolve(Books, "John 3:4,1-2,2");
        Assert.Equal(new uint[] { 1, 2, 4 }, resolved.Selected);
        Assert.Null(resolved.VerseEnd);
        Assert.Equal(rows, resolved.Filter(rows));
        Assert.Throws<ReferenceError>(() => References.Resolve(Books, "John 3:3").Filter(rows));
    }
}
