package main

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"

	"emsmediasystem/bible-rpc/internal/biblestore"
)

const bibleInsertBatch = 512

type sourceManifest struct {
	Format        string `json:"format"`
	ID            string `json:"id"`
	Abbreviation  string `json:"abbreviation"`
	Name          string `json:"name"`
	Language      string `json:"language"`
	Revision      string `json:"revision"`
	ContentFile   string `json:"contentFile"`
	PublicDomain  bool   `json:"publicDomain"`
	Publisher     string `json:"publisher"`
	Copyright     string `json:"copyright"`
	CopyrightInfo string `json:"copyrightInfo"`
	InfoURL       string `json:"infoUrl"`
	manifestPath  string
	contentPath   string
}

type bundleManifest struct {
	Format  string   `json:"format"`
	Edition string   `json:"edition"`
	Sources []string `json:"sources"`
}

var canonicalBooks = []string{
	"Genesis", "Exodus", "Leviticus", "Numbers", "Deuteronomy", "Joshua", "Judges", "Ruth",
	"1 Samuel", "2 Samuel", "1 Kings", "2 Kings", "1 Chronicles", "2 Chronicles", "Ezra", "Nehemiah",
	"Esther", "Job", "Psalms", "Proverbs", "Ecclesiastes", "Song of Solomon", "Isaiah", "Jeremiah",
	"Lamentations", "Ezekiel", "Daniel", "Hosea", "Joel", "Amos", "Obadiah", "Jonah", "Micah", "Nahum",
	"Habakkuk", "Zephaniah", "Haggai", "Zechariah", "Malachi", "Matthew", "Mark", "Luke", "John", "Acts",
	"Romans", "1 Corinthians", "2 Corinthians", "Galatians", "Ephesians", "Philippians", "Colossians",
	"1 Thessalonians", "2 Thessalonians", "1 Timothy", "2 Timothy", "Titus", "Philemon", "Hebrews", "James",
	"1 Peter", "2 Peter", "1 John", "2 John", "3 John", "Jude", "Revelation",
}

var apocryphaBooks = []string{
	"1 Esdras", "2 Esdras", "Tobit", "Judith", "Esther (Greek)", "Wisdom of Solomon",
	"Ecclesiasticus (Sira)", "Baruch", "Epistle of Jeremiah", "Prayer of Azariah", "Susanna",
	"Bel and the Dragon", "Prayer of Manasseh", "1 Maccabees", "2 Maccabees",
	"Additional Psalm", "Laodiceans",
}

func knownBibleBooks() []string {
	books := make([]string, 0, len(canonicalBooks)+len(apocryphaBooks))
	books = append(books, canonicalBooks...)
	books = append(books, apocryphaBooks...)
	return books
}

func readJSONFile(path string, destination interface{}) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	if err := json.Unmarshal(data, destination); err != nil {
		return fmt.Errorf("parse %s: %w", path, err)
	}
	return nil
}

func loadSourceManifest(path string) (sourceManifest, error) {
	var manifest sourceManifest
	if err := readJSONFile(path, &manifest); err != nil {
		return manifest, err
	}
	if manifest.Format != "ems.bible-manifest.v1" {
		return manifest, fmt.Errorf("unsupported Bible manifest format in %s", path)
	}
	if strings.TrimSpace(manifest.ID) == "" || strings.TrimSpace(manifest.Abbreviation) == "" || strings.TrimSpace(manifest.Name) == "" {
		return manifest, fmt.Errorf("Bible manifest identity is incomplete: %s", path)
	}
	if filepath.Base(manifest.ContentFile) != manifest.ContentFile || manifest.ContentFile == "" {
		return manifest, fmt.Errorf("unsafe Bible contentFile in %s", path)
	}
	manifest.manifestPath = path
	manifest.contentPath = filepath.Join(filepath.Dir(path), manifest.ContentFile)
	if info, err := os.Stat(manifest.contentPath); err != nil || !info.Mode().IsRegular() {
		return manifest, fmt.Errorf("Bible content is missing for %s", path)
	}
	return manifest, nil
}

func discoverSources(bundleDir, userSourcesDir string) ([]sourceManifest, error) {
	var bundle bundleManifest
	bundlePath := filepath.Join(bundleDir, "bundle.manifest.json")
	if err := readJSONFile(bundlePath, &bundle); err != nil {
		return nil, err
	}
	if bundle.Format != "ems.bible-bundle.v1" {
		return nil, fmt.Errorf("unsupported Bible bundle format")
	}
	paths := make([]string, 0, len(bundle.Sources))
	for _, relative := range bundle.Sources {
		clean := filepath.Clean(relative)
		if filepath.IsAbs(clean) || clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
			return nil, fmt.Errorf("unsafe bundled Bible path: %s", relative)
		}
		paths = append(paths, filepath.Join(bundleDir, clean))
	}
	if entries, err := os.ReadDir(userSourcesDir); err == nil {
		for _, entry := range entries {
			if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".manifest.json") {
				paths = append(paths, filepath.Join(userSourcesDir, entry.Name()))
			}
		}
	} else if !os.IsNotExist(err) {
		return nil, err
	}
	sort.Strings(paths)
	ids, abbreviations := map[string]bool{}, map[string]bool{}
	sources := make([]sourceManifest, 0, len(paths))
	for _, path := range paths {
		source, err := loadSourceManifest(path)
		if err != nil {
			return nil, err
		}
		abbr := strings.ToUpper(source.Abbreviation)
		if ids[source.ID] || abbreviations[abbr] {
			return nil, fmt.Errorf("duplicate Bible source identity: %s/%s", source.ID, abbr)
		}
		ids[source.ID], abbreviations[abbr] = true, true
		source.Abbreviation = abbr
		sources = append(sources, source)
	}
	if len(sources) == 0 {
		return nil, fmt.Errorf("Bible bundle contains no sources")
	}
	return sources, nil
}

func sourceFingerprint(sources []sourceManifest) (string, error) {
	hash := sha256.New()
	for _, source := range sources {
		if _, err := io.WriteString(hash, source.ID+"\x00"); err != nil {
			return "", err
		}
		for _, path := range []string{source.manifestPath, source.contentPath} {
			file, err := os.Open(path)
			if err != nil {
				return "", err
			}
			_, copyErr := io.Copy(hash, file)
			closeErr := file.Close()
			if copyErr != nil {
				return "", copyErr
			}
			if closeErr != nil {
				return "", closeErr
			}
		}
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}

func prepareBibleDatabase(bundleDir, userSourcesDir, cacheDir string) (string, error) {
	sources, err := discoverSources(bundleDir, userSourcesDir)
	if err != nil {
		return "", err
	}
	fingerprint, err := sourceFingerprint(sources)
	if err != nil {
		return "", err
	}
	// A build-generated cache beside the bundle is immediately usable when no
	// installed source changes the complete source fingerprint.
	bundledFingerprintPath := filepath.Join(bundleDir, "bible-runtime.fingerprint")
	bundledDBPath := filepath.Join(bundleDir, "bible-runtime.sqlite")
	if current, err := os.ReadFile(bundledFingerprintPath); err == nil && strings.TrimSpace(string(current)) == fingerprint {
		if info, err := os.Stat(bundledDBPath); err == nil && info.Size() > 0 {
			return bundledDBPath, nil
		}
	}
	if err := os.MkdirAll(cacheDir, 0o700); err != nil {
		return "", err
	}
	dbPath := filepath.Join(cacheDir, "bible-runtime.sqlite")
	fingerprintPath := filepath.Join(cacheDir, "bible-runtime.fingerprint")
	if current, err := os.ReadFile(fingerprintPath); err == nil && strings.TrimSpace(string(current)) == fingerprint {
		if info, err := os.Stat(dbPath); err == nil && info.Size() > 0 {
			return dbPath, nil
		}
	}
	temporaryPath := dbPath + ".tmp"
	_ = os.Remove(temporaryPath)
	if err := buildBibleCache(temporaryPath, sources); err != nil {
		_ = os.Remove(temporaryPath)
		return "", err
	}
	if err := os.Rename(temporaryPath, dbPath); err != nil {
		_ = os.Remove(temporaryPath)
		return "", err
	}
	fingerprintTmp := fingerprintPath + ".tmp"
	if err := os.WriteFile(fingerprintTmp, []byte(fingerprint+"\n"), 0o600); err != nil {
		_ = os.Remove(fingerprintTmp)
		return "", err
	}
	if err := os.Rename(fingerprintTmp, fingerprintPath); err != nil {
		_ = os.Remove(fingerprintTmp)
		return "", err
	}
	return dbPath, nil
}

func buildBibleCache(path string, sources []sourceManifest) (err error) {
	cache, err := sql.Open(sqliteDriverName, path)
	if err != nil {
		return err
	}
	defer func() {
		if closeErr := cache.Close(); err == nil {
			err = closeErr
		}
	}()
	// The file is published only after it is complete, so the load can skip
	// journaling and fsync. Durability is restored before the file is closed.
	if err := configureBibleCacheBuild(cache); err != nil {
		return err
	}
	if err := createBibleCacheSchema(cache); err != nil {
		return err
	}
	tx, err := cache.Begin()
	if err != nil {
		return err
	}
	committed := false
	defer func() {
		if !committed {
			_ = tx.Rollback()
		}
	}()
	if err := writeBibleCache(tx, sources); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	committed = true
	// One merge after the load is cheaper than merging FTS segments on every insert.
	if _, err := cache.Exec(`INSERT INTO bible_text_fts(bible_text_fts) VALUES('optimize')`); err != nil {
		return err
	}
	return restoreBibleCacheDurability(cache)
}

func configureBibleCacheBuild(cache *sql.DB) error {
	cache.SetMaxOpenConns(1)
	cache.SetMaxIdleConns(1)
	for _, pragma := range []struct {
		name  string
		value string
		want  string
	}{
		{"page_size", "8192", "8192"},
		{"journal_mode", "OFF", "off"},
		{"synchronous", "OFF", "0"},
		{"temp_store", "MEMORY", "2"},
		{"locking_mode", "EXCLUSIVE", "exclusive"},
		{"cache_size", "-262144", "-262144"},
	} {
		if err := setBibleBuildPragma(cache, pragma.name, pragma.value, pragma.want); err != nil {
			return err
		}
	}
	return nil
}

func restoreBibleCacheDurability(cache *sql.DB) error {
	if err := setBibleBuildPragma(cache, "synchronous", "FULL", "2"); err != nil {
		return err
	}
	return setBibleBuildPragma(cache, "journal_mode", "DELETE", "delete")
}

func setBibleBuildPragma(cache *sql.DB, name, value, want string) error {
	if _, err := cache.Exec(`PRAGMA ` + name + ` = ` + value); err != nil {
		return err
	}
	got, err := pragmaValue(cache, `PRAGMA `+name)
	if err != nil {
		return err
	}
	if !strings.EqualFold(got, want) {
		return fmt.Errorf("PRAGMA %s = %s returned %s", name, value, got)
	}
	return nil
}

func pragmaValue(cache *sql.DB, query string) (string, error) {
	var value string
	if err := cache.QueryRow(query).Scan(&value); err != nil {
		return "", fmt.Errorf("%s: %w", query, err)
	}
	return value, nil
}

func createBibleCacheSchema(cache *sql.DB) error {
	schema := []string{
		`CREATE TABLE bible_storage_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
		`CREATE TABLE bible_source_catalog (id TEXT PRIMARY KEY, abbreviation TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, source_type TEXT NOT NULL, manifest_path TEXT NOT NULL, content_path TEXT NOT NULL, revision TEXT NOT NULL, status TEXT NOT NULL)`,
		`CREATE TABLE bible_version_key (id INTEGER PRIMARY KEY, "table" TEXT NOT NULL, abbreviation TEXT NOT NULL, language TEXT NOT NULL, version TEXT NOT NULL, info_text TEXT NOT NULL, info_url TEXT NOT NULL, publisher TEXT NOT NULL, copyright TEXT NOT NULL, copyright_info TEXT NOT NULL)`,
		`CREATE TABLE key_english (b INTEGER PRIMARY KEY, n TEXT NOT NULL, t TEXT NOT NULL, g INTEGER NOT NULL)`,
		`CREATE TABLE book_info ("order" INTEGER PRIMARY KEY, title_short TEXT NOT NULL, title_full TEXT NOT NULL, abbreviation TEXT NOT NULL, category TEXT NOT NULL, otnt TEXT NOT NULL, chapters INTEGER)`,
		`CREATE TABLE key_abbreviations_english (id INTEGER PRIMARY KEY, a TEXT NOT NULL, b INTEGER NOT NULL, p INTEGER NOT NULL)`,
		`CREATE TABLE bible_verse_lookup (rowid INTEGER PRIMARY KEY, version TEXT NOT NULL, table_name TEXT NOT NULL, b INTEGER NOT NULL, c INTEGER NOT NULL, v INTEGER NOT NULL, verse_id INTEGER NOT NULL)`,
		`CREATE VIRTUAL TABLE bible_text_fts USING fts5(t, content='', tokenize='unicode61 remove_diacritics 2')`,
		`CREATE TABLE bible_chapter_text (table_name TEXT NOT NULL, b INTEGER NOT NULL, c INTEGER NOT NULL, verse_count INTEGER NOT NULL, t BLOB NOT NULL, PRIMARY KEY(table_name,b,c))`,
		`INSERT INTO bible_text_fts(bible_text_fts, rank) VALUES('automerge', 0)`,
	}
	for _, statement := range schema {
		if _, err := cache.Exec(statement); err != nil {
			return err
		}
	}
	return nil
}

func writeBibleCache(tx *sql.Tx, sources []sourceManifest) error {
	metadata, err := tx.Prepare(`INSERT INTO bible_storage_metadata(key,value) VALUES(?,?)`)
	if err != nil {
		return err
	}
	defer metadata.Close()
	for _, row := range [][2]string{
		{"schema_version", "4"},
		{biblestore.TextEncodingKey, biblestore.TextEncodingLZFSE},
		{biblestore.TextStorageKey, biblestore.TextStorageChapterLZFSEJSON},
	} {
		if _, err := metadata.Exec(row[0], row[1]); err != nil {
			return err
		}
	}
	english, err := tx.Prepare(`INSERT INTO key_english(b,n,t,g) VALUES(?,?,?,0)`)
	if err != nil {
		return err
	}
	defer english.Close()
	books, err := tx.Prepare(`INSERT INTO book_info("order",title_short,title_full,abbreviation,category,otnt,chapters) VALUES(?,?,?,?,?,?,0)`)
	if err != nil {
		return err
	}
	defer books.Close()
	knownBooks := knownBibleBooks()
	bookIDs := make(map[string]int, len(knownBooks))
	for index, name := range knownBooks {
		id := index + 1
		bookIDs[name] = id
		testament := "OT"
		category := "Apocrypha"
		if id >= 40 && id <= 66 {
			testament = "NT"
			category = ""
		} else if id <= 39 {
			category = ""
		}
		if id <= 39 {
			testament = "OT"
		}
		if _, err := english.Exec(id, name, testament); err != nil {
			return err
		}
		if _, err := books.Exec(id, name, name, name, category, testament); err != nil {
			return err
		}
	}
	catalog, err := tx.Prepare(`INSERT INTO bible_source_catalog(id,abbreviation,display_name,source_type,manifest_path,content_path,revision,status) VALUES(?,?,?,?,?,?,?,?)`)
	if err != nil {
		return err
	}
	defer catalog.Close()
	versions, err := tx.Prepare(`INSERT INTO bible_version_key(id,"table",abbreviation,language,version,info_text,info_url,publisher,copyright,copyright_info) VALUES(?,?,?,?,?,?,?,?,?,?)`)
	if err != nil {
		return err
	}
	defer versions.Close()
	chapters, err := newBulkWriter(tx, `INSERT INTO bible_chapter_text(table_name,b,c,verse_count,t) VALUES `, 5, 64)
	if err != nil {
		return err
	}
	defer chapters.Close()
	lookup, err := newBulkWriter(tx, `INSERT INTO bible_verse_lookup(rowid,version,table_name,b,c,v,verse_id) VALUES `, 7, bibleInsertBatch)
	if err != nil {
		return err
	}
	defer lookup.Close()
	fts, err := newBulkWriter(tx, `INSERT INTO bible_text_fts(rowid,t) VALUES `, 2, bibleInsertBatch)
	if err != nil {
		return err
	}
	defer fts.Close()

	if len(sources) == 0 {
		return nil
	}
	// SQLite inserts use one core. Parse and compress the next translation
	// while the current one is written, without changing chapter order.
	nextSource := prefetchSourceChapters(sources[0].contentPath, bookIDs)
	rowID := int64(0)
	for sourceIndex, source := range sources {
		var following <-chan loadedSource
		if sourceIndex+1 < len(sources) {
			following = prefetchSourceChapters(sources[sourceIndex+1].contentPath, bookIDs)
		}
		err := insertSourceChapters(<-nextSource, source, sourceIndex, catalog, versions, chapters, lookup, fts, &rowID)
		if following != nil {
			if err != nil {
				<-following
				return err
			}
			nextSource = following
			continue
		}
		if err != nil {
			return err
		}
	}
	if err := chapters.Flush(); err != nil {
		return err
	}
	if err := lookup.Flush(); err != nil {
		return err
	}
	return fts.Flush()
}

type preparedChapter struct {
	bookID     int
	chapter    int
	raw        map[string]string
	verses     []biblestore.ChapterVerse
	compressed []byte
}

func sourceChapterJobs(contentPath string, bookIDs map[string]int) ([]preparedChapter, error) {
	var bible map[string]map[string]map[string]string
	if err := readJSONFile(contentPath, &bible); err != nil {
		return nil, err
	}
	for bookName := range bible {
		if _, ok := bookIDs[bookName]; !ok {
			return nil, fmt.Errorf("%s contains unsupported book %s", contentPath, bookName)
		}
	}
	jobs := make([]preparedChapter, 0, 128)
	for _, bookName := range knownBibleBooks() {
		chapters, ok := bible[bookName]
		if !ok {
			continue
		}
		chapterNumbers, err := numericKeys(chapters)
		if err != nil {
			return nil, err
		}
		bookID := bookIDs[bookName]
		for _, chapter := range chapterNumbers {
			jobs = append(jobs, preparedChapter{
				bookID:  bookID,
				chapter: chapter,
				raw:     chapters[strconv.Itoa(chapter)],
			})
		}
	}
	return jobs, nil
}

type loadedSource struct {
	chapters []preparedChapter
	err      error
}

func prefetchSourceChapters(contentPath string, bookIDs map[string]int) <-chan loadedSource {
	ready := make(chan loadedSource, 1)
	go func() {
		chapters, err := sourceChapterJobs(contentPath, bookIDs)
		if err == nil {
			err = compressChapters(chapters)
		}
		ready <- loadedSource{chapters: chapters, err: err}
	}()
	return ready
}

func compressChapters(chapters []preparedChapter) error {
	if len(chapters) == 0 {
		return nil
	}
	workers := runtime.GOMAXPROCS(0)
	if workers > len(chapters) {
		workers = len(chapters)
	}
	if workers < 1 {
		workers = 1
	}
	errors := make(chan error, workers)
	var wg sync.WaitGroup
	for worker := 0; worker < workers; worker++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for index := worker; index < len(chapters); index += workers {
				verses, compressed, err := prepareOneChapter(chapters[index])
				if err != nil {
					errors <- err
					return
				}
				chapters[index].verses = verses
				chapters[index].compressed = compressed
			}
		}(worker)
	}
	wg.Wait()
	close(errors)
	for err := range errors {
		if err != nil {
			return err
		}
	}
	return nil
}

func insertSourceChapters(loaded loadedSource, source sourceManifest, sourceIndex int, catalog, versions *sql.Stmt, chapters, lookup, fts *bulkWriter, rowID *int64) error {
	if loaded.err != nil {
		return loaded.err
	}
	tableName := fmt.Sprintf("source_%d", sourceIndex+1)
	sourceType := "user"
	if strings.HasPrefix(source.ID, "public:") {
		sourceType = "public"
	} else if strings.HasPrefix(source.ID, "private:") {
		sourceType = "private"
	}
	if _, err := catalog.Exec(source.ID, source.Abbreviation, source.Name, sourceType, source.manifestPath, source.contentPath, source.Revision, "ready"); err != nil {
		return err
	}
	if _, err := versions.Exec(sourceIndex+1, tableName, source.Abbreviation, source.Language, source.Name, source.Name, source.InfoURL, source.Publisher, source.Copyright, source.CopyrightInfo); err != nil {
		return err
	}
	for _, chapter := range loaded.chapters {
		if err := chapters.Add(tableName, chapter.bookID, chapter.chapter, len(chapter.verses), chapter.compressed); err != nil {
			return err
		}
		for _, verse := range chapter.verses {
			*rowID++
			verseID := chapter.bookID*1_000_000 + chapter.chapter*1_000 + verse.Verse
			if err := lookup.Add(*rowID, source.Abbreviation, tableName, chapter.bookID, chapter.chapter, verse.Verse, verseID); err != nil {
				return err
			}
			if err := fts.Add(*rowID, verse.Text); err != nil {
				return err
			}
		}
	}
	return nil
}

func prepareOneChapter(chapter preparedChapter) ([]biblestore.ChapterVerse, []byte, error) {
	verseNumbers, err := numericKeys(chapter.raw)
	if err != nil {
		return nil, nil, err
	}
	verses := make([]biblestore.ChapterVerse, 0, len(verseNumbers))
	for _, verse := range verseNumbers {
		verses = append(verses, biblestore.ChapterVerse{
			Verse: verse,
			Text:  biblestore.CleanBibleVerseTextAtLocation(chapter.bookID, chapter.chapter, verse, chapter.raw[strconv.Itoa(verse)]),
		})
	}
	compressed, err := biblestore.CompressChapterVerses(verses)
	if err != nil {
		return nil, nil, err
	}
	return verses, compressed, nil
}

type bulkWriter struct {
	tx       *sql.Tx
	prefix   string
	columns  int
	batch    int
	full     *sql.Stmt
	args     []any
	buffered int
}

func newBulkWriter(tx *sql.Tx, prefix string, columns, batch int) (*bulkWriter, error) {
	if columns < 1 || batch < 1 {
		return nil, fmt.Errorf("invalid bible bulk insert size")
	}
	full, err := tx.Prepare(bulkInsertSQL(prefix, columns, batch))
	if err != nil {
		return nil, err
	}
	return &bulkWriter{
		tx:      tx,
		prefix:  prefix,
		columns: columns,
		batch:   batch,
		full:    full,
		args:    make([]any, 0, columns*batch),
	}, nil
}

func bulkInsertSQL(prefix string, columns, rows int) string {
	var query strings.Builder
	query.Grow(len(prefix) + rows*(columns*2+2))
	query.WriteString(prefix)
	for row := 0; row < rows; row++ {
		if row > 0 {
			query.WriteByte(',')
		}
		query.WriteByte('(')
		for column := 0; column < columns; column++ {
			if column > 0 {
				query.WriteByte(',')
			}
			query.WriteByte('?')
		}
		query.WriteByte(')')
	}
	return query.String()
}

func (writer *bulkWriter) Add(values ...any) error {
	if len(values) != writer.columns {
		return fmt.Errorf("bible bulk insert expected %d values, got %d", writer.columns, len(values))
	}
	writer.args = append(writer.args, values...)
	writer.buffered++
	if writer.buffered < writer.batch {
		return nil
	}
	if _, err := writer.full.Exec(writer.args...); err != nil {
		return err
	}
	writer.args = writer.args[:0]
	writer.buffered = 0
	return nil
}

func (writer *bulkWriter) Flush() error {
	if writer.buffered == 0 {
		return nil
	}
	statement, err := writer.tx.Prepare(bulkInsertSQL(writer.prefix, writer.columns, writer.buffered))
	if err != nil {
		return err
	}
	defer statement.Close()
	if _, err := statement.Exec(writer.args...); err != nil {
		return err
	}
	writer.args = writer.args[:0]
	writer.buffered = 0
	return nil
}

func (writer *bulkWriter) Close() error {
	if writer.full == nil {
		return nil
	}
	err := writer.full.Close()
	writer.full = nil
	return err
}

func numericKeys[T any](values map[string]T) ([]int, error) {
	keys := make([]int, 0, len(values))
	for key := range values {
		value, err := strconv.Atoi(key)
		if err != nil || value < 1 {
			return nil, fmt.Errorf("invalid numeric Bible key: %s", key)
		}
		keys = append(keys, value)
	}
	sort.Ints(keys)
	return keys, nil
}
