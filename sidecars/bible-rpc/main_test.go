package main

import (
	"bufio"
	"bytes"
	"database/sql"
	stdjson "encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"emsmediasystem/bible-rpc/internal/biblestore"
)

func TestSuggestReferencesUsesOnlyBooksInSelectedVersion(t *testing.T) {
	testDB, err := sql.Open(sqliteDriverName, ":memory:")
	if err != nil {
		t.Fatalf("sql.Open() error = %v", err)
	}
	defer testDB.Close()
	compressed, err := biblestore.CompressChapterVerses([]biblestore.ChapterVerse{
		{Verse: 1, Text: "Test verse"},
	})
	if err != nil {
		t.Fatalf("CompressChapterVerses() error = %v", err)
	}

	if _, err := testDB.Exec(`
CREATE TABLE bible_chapter_text (
	table_name TEXT NOT NULL,
	b INTEGER NOT NULL,
	c INTEGER NOT NULL,
	verse_count INTEGER NOT NULL,
	t BLOB NOT NULL,
	PRIMARY KEY (table_name, b, c)
);
`); err != nil {
		t.Fatalf("create Bible suggestion fixture: %v", err)
	}
	for _, row := range []struct {
		tableName string
		bookID    int
	}{
		{tableName: "source_kjv", bookID: 2},
		{tableName: "source_kjva", bookID: 69},
	} {
		if _, err := testDB.Exec(
			`INSERT INTO bible_chapter_text (table_name, b, c, verse_count, t) VALUES (?, ?, 1, 1, ?)`,
			row.tableName,
			row.bookID,
			compressed,
		); err != nil {
			t.Fatalf("insert Bible suggestion fixture: %v", err)
		}
	}

	oldDB := db
	oldVersions := cachedVersions
	oldBooks := cachedBooks
	oldBookDetails := cachedBookDetails
	oldBookOrder := cachedBookOrder
	oldAliases := cachedAliases
	oldAliasKeys := cachedAliasKeys
	oldMetadata := cachedBookMetadataByVersion
	defer func() {
		db = oldDB
		cachedVersions = oldVersions
		cachedBooks = oldBooks
		cachedBookDetails = oldBookDetails
		cachedBookOrder = oldBookOrder
		cachedAliases = oldAliases
		cachedAliasKeys = oldAliasKeys
		cachedBookMetadataByVersion = oldMetadata
	}()

	exodus := BookMetadata{
		ID:           2,
		Name:         "Exodus",
		Abbreviation: "Exod.",
		Testament:    "Old Testament",
	}
	tobit := BookMetadata{ID: 69, Name: "Tobit", Testament: "Apocrypha"}
	db = testDB
	cachedVersions = map[string]Version{
		"KJV":  {Abbreviation: "KJV", Version: "King James Version", TableName: "source_kjv"},
		"KJVA": {Abbreviation: "KJVA", Version: "King James Apocrypha", TableName: "source_kjva"},
	}
	cachedBooks = map[string]int{"Exodus": exodus.ID, "Tobit": tobit.ID}
	cachedBookDetails = map[int]BookMetadata{exodus.ID: exodus, tobit.ID: tobit}
	cachedBookOrder = []BookMetadata{exodus, tobit}
	cachedAliases = map[string]string{
		"ex": "Exodus", "exo": "Exodus", "exodus": "Exodus",
		"tob": "Tobit", "tobit": "Tobit",
	}
	cachedAliasKeys = []string{"exodus", "tobit", "exo", "tob", "ex"}
	cachedBookMetadataByVersion = make(map[string]BookMetadataResponse)

	assertSuggestedBooks := func(version string, input string, wantBook string) {
		t.Helper()
		result := suggestReferencesResult(version, input)
		if result.Error != "" {
			t.Fatalf("suggestReferencesResult(%q, %q) error = %q", version, input, result.Error)
		}
		if len(result.Suggestions) == 0 {
			t.Fatalf("suggestReferencesResult(%q, %q) returned no suggestions", version, input)
		}
		for _, suggestion := range result.Suggestions {
			if suggestion.Book != wantBook {
				t.Fatalf("suggestReferencesResult(%q, %q) suggested unavailable book %q, want only %q", version, input, suggestion.Book, wantBook)
			}
		}
	}

	assertSuggestedBooks("KJV", "Exo", "Exodus")
	assertSuggestedBooks("KJVA", "Tob", "Tobit")

	result := suggestReferencesResult("KJVA", "Exo")
	if result.Error != "" {
		t.Fatalf("suggestReferencesResult(\"KJVA\", \"Exo\") error = %q", result.Error)
	}
	if len(result.Suggestions) != 0 {
		t.Fatalf("suggestReferencesResult(\"KJVA\", \"Exo\") suggestions = %#v, want none", result.Suggestions)
	}

	resolved, err := resolveReferenceData(testDB, "KJV", "Exodus 1:1")
	if err != nil {
		t.Fatalf("resolveReferenceData() error = %v", err)
	}
	if resolved.BookAbbreviation != exodus.Abbreviation {
		t.Fatalf(
			"resolveReferenceData().BookAbbreviation = %q, want %q",
			resolved.BookAbbreviation,
			exodus.Abbreviation,
		)
	}
}

func TestFTSSearchQueryPhraseUsesFinalTokenPrefix(t *testing.T) {
	query, err := ftsSearchQuery("Remember the sabbat", "phrase")
	if err != nil {
		t.Fatalf("ftsSearchQuery returned error: %v", err)
	}
	const want = `"remember" + "the" + "sabbat"*`
	if query != want {
		t.Fatalf("ftsSearchQuery() = %q, want %q", query, want)
	}
}

func TestFTSSearchQueryQuotedPhraseStaysExact(t *testing.T) {
	query, err := ftsSearchQuery(`"Remember the sabbat"`, "phrase")
	if err != nil {
		t.Fatalf("ftsSearchQuery returned error: %v", err)
	}
	const want = `"Remember the sabbat"`
	if query != want {
		t.Fatalf("ftsSearchQuery() = %q, want %q", query, want)
	}
}

func TestFTSSearchQueryPhraseRejectsEmptyInput(t *testing.T) {
	if _, err := ftsSearchQuery("   ", "phrase"); err == nil {
		t.Fatal("ftsSearchQuery() error = nil, want non-nil")
	}
}

func TestAttributionForPublicDomainVersion(t *testing.T) {
	version := Version{
		Abbreviation:  "KJV",
		Version:       "King James Version",
		Copyright:     "Public Domain",
		CopyrightInfo: "King James Version (KJV). Public Domain.",
	}
	attribution := attributionForVersion(version)
	if !attribution.PublicDomain {
		t.Fatal("attribution.PublicDomain = false, want true")
	}
	if attribution.Text != "King James Version (KJV). Public Domain." {
		t.Fatalf("attribution.Text = %q", attribution.Text)
	}
}

func TestValidateVersionAttributionsRejectsMissingCopyright(t *testing.T) {
	versions := map[string]Version{
		"TEST": {
			Abbreviation: "TEST",
			Version:      "Test Version",
			Attribution: BibleAttribution{
				Abbreviation: "TEST",
				Version:      "Test Version",
				Text:         "Test Version (TEST)",
				ShortText:    "TEST",
			},
		},
	}
	if err := validateVersionAttributions(versions); err == nil {
		t.Fatal("validateVersionAttributions() error = nil, want non-nil")
	}
}

func TestChapterCountsUseOptimizedChapterTable(t *testing.T) {
	db, err := sql.Open(sqliteDriverName, ":memory:")
	if err != nil {
		t.Fatalf("sql.Open() error = %v", err)
	}
	defer db.Close()

	if _, err := db.Exec(`
CREATE TABLE bible_chapter_text (
	table_name TEXT NOT NULL,
	b INTEGER NOT NULL,
	c INTEGER NOT NULL,
	verse_count INTEGER NOT NULL,
	t BLOB NOT NULL,
	PRIMARY KEY (table_name, b, c)
);
INSERT INTO bible_chapter_text (table_name, b, c, verse_count, t) VALUES
	('t_test', 1, 1, 31, x'00'),
	('t_test', 1, 2, 25, x'00'),
	('t_test', 2, 1, 22, x'00');
`); err != nil {
		t.Fatalf("create optimized chapter table: %v", err)
	}

	chapters, err := bookChapterCount(db, Version{TableName: "t_test"}, 1)
	if err != nil {
		t.Fatalf("bookChapterCount() error = %v", err)
	}
	if chapters != 2 {
		t.Fatalf("bookChapterCount() = %d, want 2", chapters)
	}

	verses, err := chapterVerseCount(db, Version{TableName: "t_test"}, 1, 2)
	if err != nil {
		t.Fatalf("chapterVerseCount() error = %v", err)
	}
	if verses != 25 {
		t.Fatalf("chapterVerseCount() = %d, want 25", verses)
	}
}

func TestFetchChapterVersesStripsBibleMarkup(t *testing.T) {
	db, err := sql.Open(sqliteDriverName, ":memory:")
	if err != nil {
		t.Fatalf("sql.Open() error = %v", err)
	}
	defer db.Close()

	compressed, err := biblestore.CompressChapterVerses([]biblestore.ChapterVerse{
		{
			Verse: 1,
			Text:  `In the beginning God{After "God," the Hebrew has the two letters "Aleph Tav" as a grammatical marker.} created the heavens and the earth.`,
		},
	})
	if err != nil {
		t.Fatalf("CompressChapterVerses() error = %v", err)
	}

	if _, err := db.Exec(`
CREATE TABLE bible_chapter_text (
	table_name TEXT NOT NULL,
	b INTEGER NOT NULL,
	c INTEGER NOT NULL,
	verse_count INTEGER NOT NULL,
	t BLOB NOT NULL,
	PRIMARY KEY (table_name, b, c)
);
INSERT INTO bible_chapter_text (table_name, b, c, verse_count, t) VALUES
	('t_test', 1, 1, 1, ?);
`, compressed); err != nil {
		t.Fatalf("create optimized chapter table: %v", err)
	}

	verses, err := fetchChapterVerses(db, Version{TableName: "t_test"}, 1, 1)
	if err != nil {
		t.Fatalf("fetchChapterVerses() error = %v", err)
	}
	if len(verses) != 1 {
		t.Fatalf("fetchChapterVerses() length = %d, want 1", len(verses))
	}
	const want = "In the beginning God created the heavens and the earth."
	if verses[0].Text != want {
		t.Fatalf("fetchChapterVerses()[0].Text = %q, want %q", verses[0].Text, want)
	}
}

func TestOmittedVerseNumbersRemainAddressable(t *testing.T) {
	testDB, err := sql.Open(sqliteDriverName, ":memory:")
	if err != nil {
		t.Fatalf("sql.Open() error = %v", err)
	}
	defer testDB.Close()

	compressed, err := biblestore.CompressChapterVerses([]biblestore.ChapterVerse{
		{Verse: 36, Text: "Verse 36"},
		{Verse: 38, Text: "Verse 38"},
		{Verse: 39, Text: "Verse 39"},
		{Verse: 40, Text: "Verse 40"},
	})
	if err != nil {
		t.Fatalf("CompressChapterVerses() error = %v", err)
	}

	if _, err := testDB.Exec(`
CREATE TABLE bible_chapter_text (
	table_name TEXT NOT NULL,
	b INTEGER NOT NULL,
	c INTEGER NOT NULL,
	verse_count INTEGER NOT NULL,
	t BLOB NOT NULL,
	PRIMARY KEY (table_name, b, c)
);
`); err != nil {
		t.Fatalf("create optimized chapter table: %v", err)
	}
	for chapter := 1; chapter <= 8; chapter++ {
		if _, err := testDB.Exec(
			`INSERT INTO bible_chapter_text (table_name, b, c, verse_count, t) VALUES ('t_web', 44, ?, 4, ?)`,
			chapter,
			compressed,
		); err != nil {
			t.Fatalf("insert Acts %d fixture: %v", chapter, err)
		}
	}

	oldVersions := cachedVersions
	oldBooks := cachedBooks
	oldBookDetails := cachedBookDetails
	oldBookOrder := cachedBookOrder
	oldAliases := cachedAliases
	oldAliasKeys := cachedAliasKeys
	oldMetadata := cachedBookMetadataByVersion
	defer func() {
		cachedVersions = oldVersions
		cachedBooks = oldBooks
		cachedBookDetails = oldBookDetails
		cachedBookOrder = oldBookOrder
		cachedAliases = oldAliases
		cachedAliasKeys = oldAliasKeys
		cachedBookMetadataByVersion = oldMetadata
	}()

	acts := BookMetadata{ID: 44, Name: "Acts", Abbreviation: "Acts", Testament: "New Testament"}
	cachedVersions = map[string]Version{
		"WEB": {Abbreviation: "WEB", Version: "World English Bible", TableName: "t_web"},
	}
	cachedBooks = map[string]int{"Acts": acts.ID}
	cachedBookDetails = map[int]BookMetadata{acts.ID: acts}
	cachedBookOrder = []BookMetadata{acts}
	cachedAliases = map[string]string{"acts": "Acts"}
	cachedAliasKeys = []string{"acts"}
	cachedBookMetadataByVersion = make(map[string]BookMetadataResponse)

	chapter, err := fetchText(testDB, "WEB", "Acts", acts.ID, "8")
	if err != nil {
		t.Fatalf("fetchText() error = %v", err)
	}
	if len(chapter.VerseRows) != 4 || chapter.VerseRows[1].Verse != 38 || chapter.VerseRows[3].Verse != 40 {
		t.Fatalf("fetchText().VerseRows = %#v, want source verse numbers 36, 38, 39, 40", chapter.VerseRows)
	}
	if len(chapter.Verses) != 4 || chapter.Verses[1] != "Verse 38" {
		t.Fatalf("fetchText().Verses = %#v, want compatible text array", chapter.Verses)
	}

	resolved, err := resolveReferenceData(testDB, "WEB", "Acts 8:40")
	if err != nil {
		t.Fatalf("resolveReferenceData(Acts 8:40) error = %v", err)
	}
	if resolved.Reference != "Acts 8:40" || len(resolved.SelectedVerses) != 1 || resolved.SelectedVerses[0] != 40 {
		t.Fatalf("resolveReferenceData(Acts 8:40) = %#v", resolved)
	}

	if _, err := resolveReferenceData(testDB, "WEB", "Acts 8:37"); err == nil {
		t.Fatal("resolveReferenceData(Acts 8:37) error = nil, want omitted verse error")
	}
}

func TestReferenceSuffixAfterAliasHandlesLocalizedNumericAndRomanAliases(t *testing.T) {
	suffix, ok := referenceSuffixAfterAlias("1. Mose 3:16", "1 mose")
	if !ok || suffix != "3:16" {
		t.Fatalf("referenceSuffixAfterAlias(1. Mose 3:16, 1 mose) = %q, %v; want %q, true", suffix, ok, "3:16")
	}
	ch, sel, err := parseReferenceNumbers(suffix)
	if err != nil || ch != 3 || sel != "16" {
		t.Fatalf("parseReferenceNumbers(3:16) = %d, %q, %v; want 3, 16, nil", ch, sel, err)
	}

	suffix, ok = referenceSuffixAfterAlias("I John 1:5", "i john")
	if !ok || suffix != "1:5" {
		t.Fatalf("referenceSuffixAfterAlias(I John 1:5, i john) = %q, %v; want %q, true", suffix, ok, "1:5")
	}
	ch, sel, err = parseReferenceNumbers(suffix)
	if err != nil || ch != 1 || sel != "5" {
		t.Fatalf("parseReferenceNumbers(1:5) = %d, %q, %v; want 1, 5, nil", ch, sel, err)
	}
}

func TestServeJSONRPCDispatchesConcurrentlyOutOfOrder(t *testing.T) {
	input := strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"bible.getBookMetadata","params":["KJV"]}`,
		`{"jsonrpc":"2.0","id":2,"method":"bible.getBookMetadata","params":["WEB"]}`,
	}, "\n") + "\n"

	secondWritten := make(chan struct{})
	firstEntered := make(chan struct{})
	outReader, outWriter := io.Pipe()

	handler := func(method string, params []stdjson.RawMessage) (interface{}, *rpcError) {
		version, err := paramString(params, 0, "version")
		if err != nil {
			return nil, &rpcError{Code: -32602, Message: err.Error()}
		}
		if version == "KJV" {
			close(firstEntered)
			select {
			case <-secondWritten:
			case <-time.After(5 * time.Second):
				return nil, &rpcError{Code: -32000, Message: "timed out waiting for concurrent request"}
			}
			return map[string]string{"version": "KJV"}, nil
		}
		select {
		case <-firstEntered:
		case <-time.After(5 * time.Second):
			return nil, &rpcError{Code: -32000, Message: "timed out waiting for first request to enter"}
		}
		return map[string]string{"version": "WEB"}, nil
	}

	serveErr := make(chan error, 1)
	go func() {
		err := serveJSONRPCWithHandler(strings.NewReader(input), outWriter, handler)
		_ = outWriter.Close()
		serveErr <- err
	}()

	scanner := bufio.NewScanner(outReader)
	var ids []int
	for scanner.Scan() {
		var resp struct {
			ID     int               `json:"id"`
			Result map[string]string `json:"result"`
			Error  *rpcError         `json:"error"`
		}
		if err := stdjson.Unmarshal(scanner.Bytes(), &resp); err != nil {
			t.Fatalf("unmarshal response %q: %v", scanner.Text(), err)
		}
		if resp.Error != nil {
			t.Fatalf("response %d returned unexpected error: %+v", resp.ID, resp.Error)
		}
		ids = append(ids, resp.ID)
		if resp.ID == 2 {
			close(secondWritten)
		}
	}
	if err := scanner.Err(); err != nil {
		t.Fatalf("read responses: %v", err)
	}
	if err := <-serveErr; err != nil {
		t.Fatalf("serveJSONRPCWithHandler() error = %v", err)
	}
	if len(ids) != 2 || ids[0] != 2 || ids[1] != 1 {
		t.Fatalf("response order = %v, want [2 1]", ids)
	}
}

func TestServeJSONRPCSerializesLoadInstalledEasyWorshipBarrier(t *testing.T) {
	input := strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"bible.getVersions","params":[]}`,
		`{"jsonrpc":"2.0","id":2,"method":"bible.loadInstalledEasyWorship","params":[]}`,
		`{"jsonrpc":"2.0","id":3,"method":"bible.getVersions","params":[]}`,
	}, "\n") + "\n"

	var firstDone atomic.Bool
	var barrierStarted atomic.Bool
	var barrierDone atomic.Bool
	var thirdStarted atomic.Bool
	firstEntered := make(chan struct{})
	releaseFirst := make(chan struct{})

	var mu sync.Mutex
	var events []string
	record := func(event string) {
		mu.Lock()
		events = append(events, event)
		mu.Unlock()
	}

	callCount := atomic.Int32{}
	handler := func(method string, params []stdjson.RawMessage) (interface{}, *rpcError) {
		if method == "bible.loadInstalledEasyWorship" {
			barrierStarted.Store(true)
			if !firstDone.Load() {
				return nil, &rpcError{Code: -32000, Message: "barrier started before prior read completed"}
			}
			record("barrier:start")
			time.Sleep(30 * time.Millisecond)
			if thirdStarted.Load() {
				return nil, &rpcError{Code: -32000, Message: "subsequent read started during barrier"}
			}
			barrierDone.Store(true)
			record("barrier:end")
			return true, nil
		}
		if callCount.Add(1) == 1 {
			record("read1:start")
			close(firstEntered)
			<-releaseFirst
			time.Sleep(20 * time.Millisecond)
			if barrierStarted.Load() {
				return nil, &rpcError{Code: -32000, Message: "barrier started while read1 was active"}
			}
			firstDone.Store(true)
			record("read1:end")
			return "read1", nil
		}
		thirdStarted.Store(true)
		if !barrierDone.Load() {
			return nil, &rpcError{Code: -32000, Message: "read3 started before barrier completed"}
		}
		record("read3:start")
		return "read3", nil
	}

	var out bytes.Buffer
	serveErr := make(chan error, 1)
	go func() {
		serveErr <- serveJSONRPCWithHandler(strings.NewReader(input), &out, handler)
	}()

	select {
	case <-firstEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for read1 to enter")
	}
	time.Sleep(25 * time.Millisecond)
	if barrierStarted.Load() {
		t.Fatal("bible.loadInstalledEasyWorship started before read1 completed")
	}
	close(releaseFirst)

	if err := <-serveErr; err != nil {
		t.Fatalf("serveJSONRPCWithHandler() error = %v", err)
	}

	seen := map[int]bool{}
	scanner := bufio.NewScanner(&out)
	for scanner.Scan() {
		var resp struct {
			ID    int       `json:"id"`
			Error *rpcError `json:"error"`
		}
		if err := stdjson.Unmarshal(scanner.Bytes(), &resp); err != nil {
			t.Fatalf("unmarshal response %q: %v", scanner.Text(), err)
		}
		if resp.Error != nil {
			t.Fatalf("response %d returned unexpected error: %+v", resp.ID, resp.Error)
		}
		seen[resp.ID] = true
	}
	if len(seen) != 3 {
		t.Fatalf("seen response IDs = %v, want 1, 2, 3", seen)
	}
	wantEvents := []string{"read1:start", "read1:end", "barrier:start", "barrier:end", "read3:start"}
	mu.Lock()
	defer mu.Unlock()
	if strings.Join(events, ",") != strings.Join(wantEvents, ",") {
		t.Fatalf("events = %v, want %v", events, wantEvents)
	}
}

func TestServeJSONRPCConcurrentEndToEnd(t *testing.T) {
	swapEWBGlobals(t)
	oldPluginLocations := pluginLocations
	t.Cleanup(func() { pluginLocations = oldPluginLocations })

	root := t.TempDir()
	kjvPath := filepath.Join(root, "kjv.json")
	webPath := filepath.Join(root, "web.json")
	asvPath := filepath.Join(root, "asv.json")
	writeTestBible(t, kjvPath, map[string]map[string]map[string]string{
		"Genesis": {"1": {"1": "In the beginning God created the heaven and the earth."}},
		"John":    {"1": {"1": "In the beginning was the Word."}, "2": {"1": "And the third day there was a marriage."}, "3": {"16": "For God so loved the world, that he gave his only begotten Son."}},
	})
	writeTestBible(t, webPath, map[string]map[string]map[string]string{
		"Genesis": {"1": {"1": "In the beginning, God created the heavens and the earth."}},
		"John":    {"1": {"1": "In the beginning was the Word."}, "2": {"1": "The third day, there was a wedding."}, "3": {"16": "For God so loved the world, that he gave his one and only Son."}},
	})
	writeTestBible(t, asvPath, map[string]map[string]map[string]string{
		"Genesis": {"1": {"1": "In the beginning God created the heavens and the earth."}},
		"John":    {"1": {"1": "In the beginning was the Word."}, "2": {"1": "And the third day there was a marriage."}, "3": {"16": "For God so loved the world, that he gave his only begotten Son."}},
	})

	dbPath := filepath.Join(root, "bible-runtime.sqlite")
	if err := buildBibleCache(dbPath, []sourceManifest{
		{ID: "public:kjv", Abbreviation: "KJV", Name: "King James Version", Language: "en", Revision: "1", manifestPath: filepath.Join(root, "kjv.manifest.json"), contentPath: kjvPath, Copyright: "Public Domain", CopyrightInfo: "Public Domain."},
		{ID: "public:web", Abbreviation: "WEB", Name: "World English Bible", Language: "en", Revision: "1", manifestPath: filepath.Join(root, "web.manifest.json"), contentPath: webPath, Copyright: "Public Domain", CopyrightInfo: "Public Domain."},
		{ID: "public:asv", Abbreviation: "ASV", Name: "American Standard Version", Language: "en", Revision: "1", manifestPath: filepath.Join(root, "asv.manifest.json"), contentPath: asvPath, Copyright: "Public Domain", CopyrightInfo: "Public Domain."},
	}); err != nil {
		t.Fatalf("buildBibleCache() error = %v", err)
	}
	if err := initBibleDatabase(dbPath); err != nil {
		t.Fatalf("initBibleDatabase() error = %v", err)
	}
	testDB := db
	t.Cleanup(func() {
		if testDB != nil {
			_ = testDB.Close()
		}
	})

	ewbDir := filepath.Join(root, "ewb")
	if err := os.MkdirAll(ewbDir, 0o700); err != nil {
		t.Fatal(err)
	}
	ewbBytes := buildEWBFixture(t, "ezFreeTST", []ewbTestBook{
		{index: 0, name: "Genesis", text: "1:1 In the beginning God created the heavens and the earth.\r\n\r\n"},
		{index: 42, name: "Juan", text: "3:16 For God so loved the world.\r\n\r\n"},
	})
	if err := os.WriteFile(filepath.Join(ewbDir, "test.ewb"), ewbBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	pluginLocations = ewbLocations{explicit: []string{ewbDir}}

	requests := []string{
		`{"jsonrpc":"2.0","id":1,"method":"bible.getBookMetadata","params":["KJV"]}`,
		`{"jsonrpc":"2.0","id":2,"method":"bible.getBookMetadata","params":["WEB"]}`,
		`{"jsonrpc":"2.0","id":3,"method":"bible.getBookMetadata","params":["ASV"]}`,
		`{"jsonrpc":"2.0","id":4,"method":"bible.getBookMetadata","params":["KJV"]}`,
		`{"jsonrpc":"2.0","id":5,"method":"bible.getText","params":["KJV","Genesis","1:1"]}`,
		`{"jsonrpc":"2.0","id":6,"method":"bible.getPassage","params":["WEB","John 3:16"]}`,
		`{"jsonrpc":"2.0","id":7,"method":"bible.suggestReferences","params":["ASV","Joh 3:16"]}`,
		`{"jsonrpc":"2.0","id":8,"method":"bible.searchText","params":["ALL","beginning",{"limit":10}]}`,
		`{"jsonrpc":"2.0","id":9,"method":"bible.getVersions","params":[]}`,
		`{"jsonrpc":"2.0","id":10,"method":"bible.getBookMetadata","params":["WEB"]}`,
		`{"jsonrpc":"2.0","id":11,"method":"bible.searchText","params":["KJV","loved",{"limit":5}]}`,
		`{"jsonrpc":"2.0","id":12,"method":"bible.loadInstalledEasyWorship","params":[]}`,
		`{"jsonrpc":"2.0","id":13,"method":"bible.getVersions","params":[]}`,
		`{"jsonrpc":"2.0","id":14,"method":"bible.getBookMetadata","params":["TST"]}`,
		`{"jsonrpc":"2.0","id":15,"method":"bible.getPassage","params":["TST","John 3:16"]}`,
		`{"jsonrpc":"2.0","id":16,"method":"bible.getText","params":["TST","Juan","3:16"]}`,
		`{"jsonrpc":"2.0","id":17,"method":"bible.searchText","params":["TST","beginning",{"limit":5}]}`,
		`{"jsonrpc":"2.0","id":18,"method":"bible.getBookMetadata","params":["KJV"]}`,
	}
	input := strings.Join(requests, "\n") + "\n"
	var out bytes.Buffer
	if err := serveJSONRPC(strings.NewReader(input), &out); err != nil {
		t.Fatalf("serveJSONRPC() error = %v", err)
	}

	results := make(map[int]stdjson.RawMessage, len(requests))
	scanner := bufio.NewScanner(&out)
	scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	for scanner.Scan() {
		var resp struct {
			ID     int                `json:"id"`
			Result stdjson.RawMessage `json:"result"`
			Error  *rpcError          `json:"error"`
		}
		if err := stdjson.Unmarshal(scanner.Bytes(), &resp); err != nil {
			t.Fatalf("unmarshal response %q: %v", scanner.Text(), err)
		}
		if resp.Error != nil {
			t.Fatalf("response %d returned RPC error: %+v", resp.ID, resp.Error)
		}
		if _, dup := results[resp.ID]; dup {
			t.Fatalf("duplicate response for ID %d", resp.ID)
		}
		results[resp.ID] = resp.Result
		var obj map[string]stdjson.RawMessage
		if err := stdjson.Unmarshal(resp.Result, &obj); err == nil {
			if errField, ok := obj["error"]; ok && string(errField) != `""` && string(errField) != "null" {
				t.Fatalf("response %d returned payload error: %s", resp.ID, string(errField))
			}
		}
	}
	if err := scanner.Err(); err != nil {
		t.Fatalf("scan responses: %v", err)
	}
	if len(results) != len(requests) {
		t.Fatalf("got %d responses, want %d", len(results), len(requests))
	}

	var versionsAfter map[string]Version
	if err := stdjson.Unmarshal(results[13], &versionsAfter); err != nil {
		t.Fatalf("unmarshal post-load versions: %v", err)
	}
	if _, ok := versionsAfter["TST"]; !ok {
		t.Fatalf("post-load versions missing TST: %v", versionsAfter)
	}
	var tstPassage PassageResponse
	if err := stdjson.Unmarshal(results[15], &tstPassage); err != nil {
		t.Fatalf("unmarshal TST passage: %v", err)
	}
	if tstPassage.Text != "For God so loved the world." {
		t.Fatalf("TST passage text = %q", tstPassage.Text)
	}
	var kjvMeta BookMetadataResponse
	if err := stdjson.Unmarshal(results[18], &kjvMeta); err != nil {
		t.Fatalf("unmarshal KJV metadata: %v", err)
	}
	if kjvMeta.Version != "KJV" || len(kjvMeta.Books) != 2 {
		t.Fatalf("post-load KJV metadata = %+v", kjvMeta)
	}
}
