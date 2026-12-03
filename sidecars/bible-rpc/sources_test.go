package main

import (
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"testing"

	"emsmediasystem/bible-rpc/internal/biblestore"
)

func TestBuildBibleCacheBulkLoadPreservesVerseIndex(t *testing.T) {
	root := t.TempDir()
	kjvPath := filepath.Join(root, "kjv.json")
	webPath := filepath.Join(root, "web.json")
	genesis := map[string]string{
		"1":    "In  the   beginning",
		"2049": "café light ends",
	}
	for verse := 2; verse < 2049; verse++ {
		genesis[strconv.Itoa(verse)] = "Verse " + strconv.Itoa(verse)
	}
	writeTestBible(t, kjvPath, map[string]map[string]map[string]string{
		"Genesis": {"1": genesis},
		"Psalms":  {"9": {"1": `For the director of music. To the tune of “The Death of the Son.” A psalm of David. I will give thanks to you, LORD, with all my heart; I will tell of all your wonderful deeds.`}},
	})
	writeTestBible(t, webPath, map[string]map[string]map[string]string{
		"John": {"1": {"1": "For God so loved the world."}},
	})

	dbPath := filepath.Join(root, "bible-runtime.sqlite")
	err := buildBibleCache(dbPath, []sourceManifest{
		{ID: "public:kjv", Abbreviation: "KJV", Name: "King James Version", Language: "en", Revision: "1", manifestPath: filepath.Join(root, "kjv.manifest.json"), contentPath: kjvPath, Publisher: "", Copyright: "Public Domain", CopyrightInfo: "Public Domain."},
		{ID: "public:web", Abbreviation: "WEB", Name: "World English Bible", Language: "en", Revision: "1", manifestPath: filepath.Join(root, "web.manifest.json"), contentPath: webPath, Publisher: "eBible.org", Copyright: "Public Domain", CopyrightInfo: "World English Bible. Public Domain."},
	})
	if err != nil {
		t.Fatalf("buildBibleCache() error = %v", err)
	}

	db, err := sql.Open(sqliteDriverName, dbPath)
	if err != nil {
		t.Fatalf("sql.Open() error = %v", err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	if err := requireOptimizedBibleDatabase(db); err != nil {
		t.Fatal(err)
	}
	assertPragma(t, db, `PRAGMA journal_mode`, "delete")
	assertPragma(t, db, `PRAGMA synchronous`, "2")
	assertPragma(t, db, `PRAGMA page_size`, "8192")

	var verses int
	if err := db.QueryRow(`SELECT COUNT(*) FROM bible_verse_lookup`).Scan(&verses); err != nil {
		t.Fatal(err)
	}
	if verses != 2051 {
		t.Fatalf("verse rows = %d, want 2051", verses)
	}
	var missing int
	if err := db.QueryRow(`SELECT COUNT(*) FROM bible_verse_lookup l LEFT JOIN bible_text_fts f ON f.rowid = l.rowid WHERE f.rowid IS NULL`).Scan(&missing); err != nil {
		t.Fatal(err)
	}
	if missing != 0 {
		t.Fatalf("lookup rows missing from FTS = %d", missing)
	}
	assertScalar(t, db, `SELECT COUNT(*) FROM bible_text_fts WHERE bible_text_fts MATCH 'cafe'`, "1")
	assertScalar(t, db, `SELECT COUNT(*) FROM bible_text_fts WHERE bible_text_fts MATCH 'beginning'`, "1")
	assertScalar(t, db, `SELECT verse_id FROM bible_verse_lookup WHERE version = 'KJV' AND b = 1 AND c = 1 AND v = 2049`, "1003049")
	assertScalar(t, db, `SELECT verse_id FROM bible_verse_lookup WHERE version = 'WEB' AND b = 43 AND c = 1 AND v = 1`, "43001001")
	assertScalar(t, db, `SELECT rowid FROM bible_verse_lookup WHERE version = 'WEB'`, "2051")

	var compressed []byte
	if err := db.QueryRow(`SELECT t FROM bible_chapter_text WHERE table_name = 'source_1' AND b = 1 AND c = 1`).Scan(&compressed); err != nil {
		t.Fatal(err)
	}
	chapter, err := biblestore.DecompressChapterVerses(compressed)
	if err != nil {
		t.Fatal(err)
	}
	if len(chapter) != 2049 || chapter[0].Text != "In the beginning" || chapter[2048].Text != "café light ends" {
		t.Fatalf("genesis chapter = (%d, %q, %q)", len(chapter), firstVerseText(chapter), lastVerseText(chapter))
	}
	if err := db.QueryRow(`SELECT t FROM bible_chapter_text WHERE table_name = 'source_1' AND b = 19 AND c = 9`).Scan(&compressed); err != nil {
		t.Fatal(err)
	}
	psalm, err := biblestore.DecompressChapterVerses(compressed)
	if err != nil {
		t.Fatal(err)
	}
	const psalmText = `I will give thanks to you, LORD, with all my heart; I will tell of all your wonderful deeds.`
	if len(psalm) != 1 || psalm[0].Text != psalmText {
		t.Fatalf("psalm text = %#v", psalm)
	}
	assertScalar(t, db, `SELECT COUNT(*) FROM bible_text_fts WHERE bible_text_fts MATCH '"director of music"'`, "0")
	assertScalar(t, db, `SELECT source_type FROM bible_source_catalog WHERE abbreviation = 'WEB'`, "public")
	assertScalar(t, db, `SELECT COUNT(*) FROM key_english`, strconv.Itoa(len(knownBibleBooks())))
}

func TestBuildBibleCacheRejectsUnknownBookAndVerseKey(t *testing.T) {
	root := t.TempDir()
	unknownBook := filepath.Join(root, "unknown.json")
	writeTestBible(t, unknownBook, map[string]map[string]map[string]string{
		"Gospel of Thomas": {"1": {"1": "Secret saying"}},
	})
	if err := buildBibleCache(filepath.Join(root, "unknown.sqlite"), []sourceManifest{{
		ID: "public:bad", Abbreviation: "BAD", Name: "Bad", contentPath: unknownBook,
	}}); err == nil {
		t.Fatal("buildBibleCache() error = nil, want unsupported book")
	}

	badVerse := filepath.Join(root, "verse.json")
	writeTestBible(t, badVerse, map[string]map[string]map[string]string{
		"Genesis": {"1": {"intro": "Not a verse"}},
	})
	if err := buildBibleCache(filepath.Join(root, "verse.sqlite"), []sourceManifest{{
		ID: "public:bad", Abbreviation: "BAD", Name: "Bad", contentPath: badVerse,
	}}); err == nil {
		t.Fatal("buildBibleCache() error = nil, want invalid verse key")
	}
}

func writeTestBible(t *testing.T, path string, books map[string]map[string]map[string]string) {
	t.Helper()
	data, err := json.Marshal(books)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
}

func assertPragma(t *testing.T, db *sql.DB, query, want string) {
	t.Helper()
	var got string
	if err := db.QueryRow(query).Scan(&got); err != nil {
		t.Fatalf("%s error = %v", query, err)
	}
	if got != want {
		t.Fatalf("%s = %s, want %s", query, got, want)
	}
}

func assertScalar(t *testing.T, db *sql.DB, query, want string) {
	t.Helper()
	var got string
	if err := db.QueryRow(query).Scan(&got); err != nil {
		t.Fatalf("%s error = %v", query, err)
	}
	if got != want {
		t.Fatalf("%s = %s, want %s", query, got, want)
	}
}

func firstVerseText(verses []biblestore.ChapterVerse) string {
	if len(verses) == 0 {
		return ""
	}
	return verses[0].Text
}

func lastVerseText(verses []biblestore.ChapterVerse) string {
	if len(verses) == 0 {
		return ""
	}
	return verses[len(verses)-1].Text
}
