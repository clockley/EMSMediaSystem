import { bibleChapterNumbers, bibleTextVerseRows } from "./app-bible-reference-utils.mjs";

/** Resolve one adjacent verse without changing UI, schedule, or live output. */
export async function adjacentBibleVerseEntry(entry, direction, api, isCurrent = () => true) {
  if (direction !== -1 && direction !== 1) throw new RangeError("Invalid verse direction");
  if (!isCurrent()) return null;
  const metadata = await api.getBookMetadata(entry.version);
  if (!isCurrent()) return null;
  if (metadata?.error || !Array.isArray(metadata?.books) ||
      (metadata.version && metadata.version !== entry.version)) {
    throw new Error(metadata?.error || "Could not load Bible books");
  }
  const books = metadata.books.filter((book) => book?.name);
  let bookIndex = books.findIndex((book) => book.name === entry.book);
  let numbers = bibleChapterNumbers(books[bookIndex]);
  let chapterIndex = numbers.indexOf(Number(entry.chapter));
  if (chapterIndex < 0) {
    throw new Error("Choose a valid Bible reference");
  }

  const selected = (Array.isArray(entry.selectedVerses) ? entry.selectedVerses : [])
    .map(Number).filter((verse) => Number.isInteger(verse) && verse > 0);
  const endpoints = selected.length ? selected : [Number(entry.verse), Number(entry.verseEnd)]
    .filter((verse) => Number.isInteger(verse) && verse > 0);
  let edge = direction > 0
    ? (endpoints.length ? Math.max(...endpoints) : 0)
    : (endpoints.length ? Math.min(...endpoints) : 1);

  while (bookIndex >= 0 && bookIndex < books.length) {
    const book = books[bookIndex];
    const chapter = numbers[chapterIndex];
    if (!isCurrent()) return null;
    const response = await api.getText(entry.version, book.name, String(chapter));
    if (!isCurrent()) return null;
    if (!response || response.error) throw new Error(response?.error || "Could not load Bible chapter");
    const rows = bibleTextVerseRows(response)
      .filter((row) => row.text.trim())
      .sort((a, b) => a.verseNumber - b.verseNumber);
    const row = direction > 0
      ? rows.find((candidate) => candidate.verseNumber > edge)
      : rows.findLast((candidate) => (candidate.verseEnd ?? candidate.verseNumber) < edge);
    if (row) {
      const hasRange = Number.isInteger(row.verseEnd) && row.verseEnd > row.verseNumber;
      const verseEnd = hasRange ? row.verseEnd : 0;
      const verseSelector = hasRange
        ? `${row.verseNumber}-${row.verseEnd}`
        : String(row.verseNumber);
      const selectedVerses = hasRange
        ? Array.from({ length: row.verseEnd - row.verseNumber + 1 }, (_, i) => row.verseNumber + i)
        : [row.verseNumber];
      return {
        ...entry,
        attribution: response.attribution || metadata.attribution || entry.attribution,
        book: book.name,
        bookAbbreviation: book.abbreviation || "",
        chapter,
        verse: row.verseNumber,
        verseEnd,
        reference: `${book.name} ${chapter}:${verseSelector}`,
        text: row.text,
        selectedVerses,
        verseRows: [{ ...row }],
        verseSelector,
        currentSlideId: null,
        lowerThirdSegmentIndex: 0,
        currentLowerThirdSlideId: null,
      };
    }
    chapterIndex += direction;
    while (chapterIndex < 0 || chapterIndex >= numbers.length) {
      bookIndex += direction;
      if (bookIndex < 0 || bookIndex >= books.length) return null;
      numbers = bibleChapterNumbers(books[bookIndex]);
      chapterIndex = direction > 0 ? 0 : numbers.length - 1;
    }
    edge = direction > 0 ? 0 : Infinity;
  }
  return null;
}
