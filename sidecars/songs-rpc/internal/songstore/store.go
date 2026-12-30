package songstore

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"unicode"

	_ "modernc.org/sqlite"
)

type SongStore struct {
	ewImportMu sync.Mutex // Serializes source snapshots with their writes, one profile page at a time.
	db         *sql.DB
	semantic   semanticIndex
}

type SongMetadata struct {
	Authors    []string       `json:"authors"`
	Copyright  string         `json:"copyright"`
	CCLINumber string         `json:"ccliNumber"`
	OneLicense string         `json:"oneLicense"`
	Meter      string         `json:"meter,omitempty"`
	Hymnal     map[string]any `json:"hymnal,omitempty"`
	Tags       []string       `json:"tags,omitempty"`
	Extra      map[string]any `json:"extra,omitempty"`
}

type Song struct {
	Schema        string           `json:"schema"`
	ID            string           `json:"id"`
	Title         string           `json:"title"`
	SongNumber    *int             `json:"songNumber,omitempty"`
	FolderID      *string          `json:"folderId,omitempty"`
	Metadata      SongMetadata     `json:"metadata"`
	Sections      []SongSection    `json:"sections"`
	Arrangements  []Arrangement    `json:"arrangements"`
	PlayOrder     []PlayOrderEntry `json:"playOrder,omitempty"`
	DefaultRender map[string]any   `json:"defaultRender,omitempty"`
}

type SongSection struct {
	ID     string      `json:"id"`
	Kind   string      `json:"kind"`
	Number *int        `json:"number,omitempty"`
	Label  string      `json:"label"`
	Blocks []SongBlock `json:"blocks"`
}

type SongBlock struct {
	ParagraphStyle map[string]float64 `json:"paragraphStyle,omitempty"`
	Align          string             `json:"align,omitempty"`
	Type           string             `json:"type"`
	ID             string             `json:"id"`
	Primary        SongBlockPrimary   `json:"primary"`
	Translations   []any              `json:"translations,omitempty"`
	Annotations    []any              `json:"annotations,omitempty"`
}

type SongBlockPrimary struct {
	Lang     string        `json:"lang"`
	Segments []SongSegment `json:"segments"`
}

type SongSegment struct {
	Type  string         `json:"type"`
	Text  string         `json:"text"`
	Style map[string]any `json:"style,omitempty"`
}

type Arrangement struct {
	ID       string   `json:"id"`
	Name     string   `json:"name"`
	Sequence []string `json:"sequence"`
}

type PlayOrderEntry struct {
	ID        string `json:"id,omitempty"`
	SectionID string `json:"sectionId"`
	Enabled   *bool  `json:"enabled,omitempty"`
}

type Folder struct {
	Virtual   bool    `json:"virtual,omitempty"`
	ID        string  `json:"id"`
	Name      string  `json:"name"`
	ParentID  *string `json:"parentId,omitempty"`
	SortOrder int     `json:"sortOrder"`
	SongCount int     `json:"songCount"`
}

type SearchResult struct {
	ID         string  `json:"id"`
	Title      string  `json:"title"`
	Author     string  `json:"author"`
	SongNumber *int    `json:"songNumber,omitempty"`
	FolderID   *string `json:"folderId,omitempty"`
	Meter      string  `json:"meter,omitempty"`
}

type SearchOptions struct {
	Interactive bool
	LexicalOnly bool
	Query       string
	FolderID    *string
	All         bool
	Unfiled     bool
}

const searchQueryResultLimit = 1000
const slideDeckSchemaVersion = "ems.slideDeck.v1"
const canonicalSongSchemaVersion = "ems.song.v1"
const derivedDeckCacheVersion = "ems.song.deck-cache.v3"

func sqlLimitClause(limit int) string {
	if limit <= 0 {
		return ""
	}
	return fmt.Sprintf(" LIMIT %d", limit)
}

func InitStore(dbPath string) (*SongStore, error) {
	if err := os.MkdirAll(filepath.Dir(dbPath), 0755); err != nil {
		return nil, fmt.Errorf("failed to create db directory: %w", err)
	}

	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return nil, fmt.Errorf("failed to open database: %w", err)
	}

	store := &SongStore{db: db, semantic: semanticIndex{wake: make(chan struct{}, 1)}}
	if err := store.createSchema(); err != nil {
		db.Close()
		return nil, err
	}

	// Serialize short database operations with the background index writer.
	db.SetMaxOpenConns(1)
	return store, nil
}

func (s *SongStore) Close() error {
	idx := &s.semantic
	idx.mu.Lock()
	idx.closed = true
	cancel, done := idx.cancel, idx.done
	idx.mu.Unlock()
	if cancel != nil {
		cancel()
		<-done
	}
	return s.db.Close()
}

func (s *SongStore) createSchema() error {
	query := `
	CREATE TABLE IF NOT EXISTS ew_demo_songs (song_id TEXT PRIMARY KEY);
	CREATE TABLE IF NOT EXISTS installed_ew_songs (song_id TEXT PRIMARY KEY, source_label TEXT NOT NULL DEFAULT '');
	CREATE TABLE IF NOT EXISTS song_folders (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		parent_id TEXT,
		sort_order INTEGER DEFAULT 0,
		created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
		updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
	);

	CREATE TABLE IF NOT EXISTS songs (
		id TEXT PRIMARY KEY,
		title TEXT,
		normalized_title TEXT,
		author TEXT,
		ccli_number TEXT,
		copyright TEXT,
		meter TEXT,
		folder_id TEXT,
		song_number INTEGER,
		original_import_json TEXT,
		song_json TEXT,
		ast_json TEXT,
		schema_version TEXT,
		canonical_json TEXT,
		derived_deck_json TEXT,
		derived_deck_version TEXT,
		created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
		updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
	);

	CREATE TABLE IF NOT EXISTS song_projections (
		id TEXT PRIMARY KEY,
		projected_at TEXT NOT NULL,
		song_id TEXT NOT NULL,
		title TEXT NOT NULL,
		authors TEXT NOT NULL,
		ccli_number TEXT NOT NULL,
		reviewed_number TEXT,
		included INTEGER NOT NULL DEFAULT 1
	);
	CREATE INDEX IF NOT EXISTS song_projections_time ON song_projections(projected_at);

	CREATE TABLE IF NOT EXISTS song_embeddings (
		song_id TEXT PRIMARY KEY,
		model_key TEXT NOT NULL,
		content_hash BLOB NOT NULL,
		vectors BLOB NOT NULL
	);
	CREATE TRIGGER IF NOT EXISTS song_embeddings_delete AFTER DELETE ON songs
	BEGIN
		DELETE FROM song_embeddings WHERE song_id = OLD.id;
	END;

	CREATE VIRTUAL TABLE IF NOT EXISTS song_fts USING fts5(
		song_id UNINDEXED,
		title,
		author,
		lyrics,
		tokenize = 'unicode61'
	);
	`
	if _, err := s.db.Exec(query); err != nil {
		return fmt.Errorf("schema creation failed: %w", err)
	}
	if err := s.createDeckSchema(); err != nil {
		return err
	}
	return s.migrateSchema()
}

func (s *SongStore) migrateSchema() error {
	rows, err := s.db.Query(`PRAGMA table_info(songs)`)
	if err != nil {
		return err
	}
	defer rows.Close()

	hasFolderID := false
	hasSongNumber := false
	hasASTJSON := false
	hasSchemaVersion := false
	hasMeter := false
	hasCanonicalJSON := false
	hasDerivedDeckJSON := false
	hasDerivedDeckVersion := false
	for rows.Next() {
		var cid int
		var name, ctype string
		var notnull int
		var dfltValue sql.NullString
		var pk int
		if err := rows.Scan(&cid, &name, &ctype, &notnull, &dfltValue, &pk); err != nil {
			return err
		}
		if name == "folder_id" {
			hasFolderID = true
		}
		if name == "song_number" {
			hasSongNumber = true
		}
		if name == "ast_json" {
			hasASTJSON = true
		}
		if name == "schema_version" {
			hasSchemaVersion = true
		}
		if name == "meter" {
			hasMeter = true
		}
		if name == "canonical_json" {
			hasCanonicalJSON = true
		}
		if name == "derived_deck_json" {
			hasDerivedDeckJSON = true
		}
		if name == "derived_deck_version" {
			hasDerivedDeckVersion = true
		}
	}
	rows.Close()

	if !hasFolderID {
		if _, err := s.db.Exec(`ALTER TABLE songs ADD COLUMN folder_id TEXT`); err != nil {
			return fmt.Errorf("failed to add folder_id column: %w", err)
		}
	}
	if !hasSongNumber {
		if _, err := s.db.Exec(`ALTER TABLE songs ADD COLUMN song_number INTEGER`); err != nil {
			return fmt.Errorf("failed to add song_number column: %w", err)
		}
	}
	if !hasASTJSON {
		if _, err := s.db.Exec(`ALTER TABLE songs ADD COLUMN ast_json TEXT`); err != nil {
			return fmt.Errorf("failed to add ast_json column: %w", err)
		}
	}
	if !hasSchemaVersion {
		if _, err := s.db.Exec(`ALTER TABLE songs ADD COLUMN schema_version TEXT`); err != nil {
			return fmt.Errorf("failed to add schema_version column: %w", err)
		}
	}
	if !hasMeter {
		if _, err := s.db.Exec(`ALTER TABLE songs ADD COLUMN meter TEXT`); err != nil {
			return fmt.Errorf("failed to add meter column: %w", err)
		}
	}
	if !hasCanonicalJSON {
		if _, err := s.db.Exec(`ALTER TABLE songs ADD COLUMN canonical_json TEXT`); err != nil {
			return fmt.Errorf("failed to add canonical_json column: %w", err)
		}
	}
	if !hasDerivedDeckJSON {
		if _, err := s.db.Exec(`ALTER TABLE songs ADD COLUMN derived_deck_json TEXT`); err != nil {
			return fmt.Errorf("failed to add derived_deck_json column: %w", err)
		}
	}
	if !hasDerivedDeckVersion {
		if _, err := s.db.Exec(`ALTER TABLE songs ADD COLUMN derived_deck_version TEXT`); err != nil {
			return fmt.Errorf("failed to add derived_deck_version column: %w", err)
		}
	}
	if err := s.migrateInstalledEWSourceLabel(); err != nil {
		return err
	}
	if err := s.healEWMembershipAfterReset(); err != nil {
		return err
	}
	if err := s.backfillSongNumbersFromJSON(); err != nil {
		return err
	}
	if err := s.backfillSongMetersFromJSON(); err != nil {
		return err
	}
	if err := s.migrateCanonicalSongs(); err != nil {
		return err
	}
	if err := s.reparseUntouchedEWSongs(); err != nil {
		return err
	}
	if err := s.rebuildDerivedDeckCaches(); err != nil {
		return err
	}
	return s.rebuildSearchIndex()
}

// migrateInstalledEWSourceLabel adds the per-library source_label column to
// installed_ew_songs tables created before per-version import folders.
func (s *SongStore) migrateInstalledEWSourceLabel() error {
	rows, err := s.db.Query(`PRAGMA table_info(installed_ew_songs)`)
	if err != nil {
		return err
	}
	defer rows.Close()
	hasSourceLabel := false
	for rows.Next() {
		var cid int
		var name, ctype string
		var notnull int
		var dfltValue sql.NullString
		var pk int
		if err := rows.Scan(&cid, &name, &ctype, &notnull, &dfltValue, &pk); err != nil {
			return err
		}
		if name == "source_label" {
			hasSourceLabel = true
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	rows.Close()
	if !hasSourceLabel {
		if _, err := s.db.Exec(`ALTER TABLE installed_ew_songs ADD COLUMN source_label TEXT NOT NULL DEFAULT ''`); err != nil {
			return fmt.Errorf("failed to add source_label column: %w", err)
		}
	}
	return nil
}

// healEWMembershipAfterReset repairs databases reset by an older build whose
// ResetDatabase left installed_ew_songs/ew_demo_songs populated, blocking
// every re-import. Runs once per database (tracked via PRAGMA user_version):
// membership rows also mark intentional local deletions, so this must not
// re-trigger for a user who later deletes every song by hand.
func (s *SongStore) healEWMembershipAfterReset() error {
	var version int
	if err := s.db.QueryRow(`PRAGMA user_version`).Scan(&version); err != nil {
		return err
	}
	if version >= 1 {
		return nil
	}
	var count int
	if err := s.db.QueryRow(`SELECT count(*) FROM songs`).Scan(&count); err != nil {
		return err
	}
	if count == 0 {
		if _, err := s.db.Exec(`DELETE FROM installed_ew_songs`); err != nil {
			return err
		}
		if _, err := s.db.Exec(`DELETE FROM ew_demo_songs`); err != nil {
			return err
		}
	}
	_, err := s.db.Exec(`PRAGMA user_version = 1`)
	return err
}

func (s *SongStore) ConvertToAST(song Song) map[string]interface{} {
	payload, _ := json.Marshal(song)
	var document map[string]interface{}
	_ = json.Unmarshal(payload, &document)
	document["schema"] = canonicalSongSchemaVersion
	return document
}

func (s *SongStore) ConvertToDeck(song Song) map[string]interface{} {
	authors := song.Metadata.Authors
	if authors == nil {
		authors = []string{}
	}

	hymnal := map[string]interface{}{
		"name":   "",
		"number": "",
		"meter":  normalizedSongMeter(song.Metadata.Meter),
	}
	for key, value := range song.Metadata.Hymnal {
		hymnal[key] = value
	}
	metadata := map[string]interface{}{
		"authors":    authors,
		"copyright":  song.Metadata.Copyright,
		"ccliNumber": song.Metadata.CCLINumber,
		"oneLicense": song.Metadata.OneLicense,
		"meter":      normalizedSongMeter(song.Metadata.Meter),
		"hymnal":     hymnal,
		"tags":       song.Metadata.Tags,
		"extra":      song.Metadata.Extra,
	}
	if song.SongNumber != nil {
		numberText, hasNumber := hymnal["number"].(string)
		if !hasNumber || strings.TrimSpace(numberText) == "" {
			hymnal["number"] = fmt.Sprintf("%d", *song.SongNumber)
		}
	}

	theme := map[string]interface{}{
		"fontFamily":      "Adwaita Sans",
		"fontSize":        96,
		"minFontSize":     38,
		"autosizeMode":    "fit",
		"textColor":       "#ffffff",
		"backgroundColor": "#000000",
	}
	applyDefaultRenderToDeckTheme(theme, song.DefaultRender)
	background := map[string]interface{}{"type": "color", "color": theme["backgroundColor"]}
	if path, ok := theme["backgroundPath"].(string); ok && path != "" {
		background["type"] = "image"
		switch strings.ToLower(filepath.Ext(path)) {
		case ".mp4", ".m4v", ".mov", ".mkv", ".webm":
			background["type"] = "video"
		}
		background["path"] = path
	}

	pages := []map[string]interface{}{}
	for _, sec := range song.Sections {
		blocks := sec.Blocks
		if blocks == nil {
			blocks = []SongBlock{}
		}
		textFrame := importedSongTextFrame(blocks)
		fontSize := float64(importedSongFontSize(blocks))
		if savedSize, ok := numericAny(song.DefaultRender["fontSize"]); ok && savedSize > 0 {
			fontSize = savedSize
		}

		pages = append(pages, map[string]interface{}{
			"id":          sec.ID,
			"label":       sec.Label,
			"kind":        songSectionKind(sec),
			"durationMs":  0,
			"autoAdvance": false,
			"background":  maps.Clone(background),
			"notes":       "",
			"objects": []map[string]interface{}{
				{
					"id":      "obj_" + sec.ID,
					"kind":    "text",
					"role":    "body",
					"zIndex":  1,
					"opacity": 1,
					"autofit": theme["autosizeMode"],
					"frame":   textFrame,
					"style": map[string]interface{}{
						"fontFamily":    theme["fontFamily"],
						"fontSize":      fontSize,
						"minFontSize":   theme["minFontSize"],
						"color":         theme["textColor"],
						"align":         "center",
						"verticalAlign": "center",
					},
					"blocks": blocks,
				},
			},
		})
	}

	deck := map[string]interface{}{
		"schema":       slideDeckSchemaVersion,
		"id":           song.ID,
		"title":        song.Title,
		"documentType": "song",
		"type":         "song",
		"metadata":     metadata,
		"canvas": map[string]interface{}{
			"width":  1920,
			"height": 1080,
		},
		"theme": theme,
		"pages": pages,
	}
	if len(song.PlayOrder) > 0 {
		playOrder := make([]map[string]interface{}, 0, len(song.PlayOrder))
		for _, entry := range song.PlayOrder {
			if entry.SectionID == "" {
				continue
			}
			playOrder = append(playOrder, map[string]interface{}{
				"id":        entry.ID,
				"sectionId": entry.SectionID,
				"enabled":   entry.Enabled,
			})
		}
		if len(playOrder) > 0 {
			deck["playOrder"] = playOrder
		}
	}

	if song.SongNumber != nil {
		deck["songNumber"] = *song.SongNumber
	}
	if song.FolderID != nil {
		deck["folderId"] = *song.FolderID
	}
	return deck
}

func applyDefaultRenderToDeckTheme(theme map[string]interface{}, render map[string]any) {
	for _, key := range []string{"fontFamilyOverride", "fontSizeOverride", "colorOverride", "backgroundColorOverride", "backgroundPathOverride"} {
		if value, ok := render[key].(bool); ok {
			theme[key] = value
		}
	}
	if value, ok := render["textColorOverride"].(bool); ok {
		theme["colorOverride"] = value
	}

	if value, ok := render["fontFamily"].(string); ok && strings.TrimSpace(value) != "" {
		theme["fontFamily"] = value
	}
	if value, ok := numericAny(render["fontSize"]); ok && value > 0 {
		theme["fontSize"] = value
	}
	if value, ok := numericAny(render["minFontSize"]); ok && value > 0 {
		theme["minFontSize"] = value
	}
	if value, ok := render["autosizeMode"].(string); ok && strings.TrimSpace(value) != "" {
		theme["autosizeMode"] = value
	}
	if value, ok := render["textColor"].(string); ok && strings.TrimSpace(value) != "" {
		theme["textColor"] = value
	} else if value, ok := render["color"].(string); ok && strings.TrimSpace(value) != "" {
		theme["textColor"] = value
	}
	if value, ok := render["backgroundColor"].(string); ok && strings.TrimSpace(value) != "" {
		theme["backgroundColor"] = value
	}
	if value, ok := render["backgroundPath"].(string); ok && strings.TrimSpace(value) != "" {
		theme["backgroundPath"] = value
	}
	if background, ok := render["background"].(map[string]any); ok {
		if value, ok := background["override"].(bool); ok {
			theme["backgroundColorOverride"] = value
			theme["backgroundPathOverride"] = value
		}
		if value, ok := background["color"].(string); ok && strings.TrimSpace(value) != "" {
			theme["backgroundColor"] = value
		}
		if value, ok := background["path"].(string); ok {
			theme["backgroundPath"] = value
		}
	}
}

func importedSongLineCount(blocks []SongBlock) int {
	count := 0
	for _, block := range blocks {
		if block.Type == "lyricLine" {
			count++
		}
	}
	if count < 1 {
		return 1
	}
	return count
}

func importedSongTextFrame(blocks []SongBlock) map[string]interface{} {
	lineCount := importedSongLineCount(blocks)
	switch {
	case lineCount >= 8:
		return map[string]interface{}{"x": 0.04, "y": 0.04, "width": 0.92, "height": 0.9}
	case lineCount >= 5:
		return map[string]interface{}{"x": 0.05, "y": 0.07, "width": 0.9, "height": 0.84}
	default:
		return map[string]interface{}{"x": 0.06, "y": 0.14, "width": 0.88, "height": 0.72}
	}
}

func importedSongFontSize(blocks []SongBlock) int {
	lineCount := importedSongLineCount(blocks)
	switch {
	case lineCount >= 8:
		return 76
	case lineCount >= 5:
		return 86
	default:
		return 96
	}
}

func (s *SongStore) backfillASTJSONFromJSON() error {
	rows, err := s.db.Query(`SELECT id, song_json, folder_id, song_number, meter FROM songs WHERE ast_json IS NULL OR ast_json = ''`)
	if err != nil {
		return err
	}
	defer rows.Close()

	type backfillItem struct {
		id         string
		songJSON   string
		folderID   sql.NullString
		songNumber sql.NullInt64
		meter      sql.NullString
	}

	var items []backfillItem
	for rows.Next() {
		var item backfillItem
		if err := rows.Scan(&item.id, &item.songJSON, &item.folderID, &item.songNumber, &item.meter); err != nil {
			return err
		}
		items = append(items, item)
	}
	rows.Close()

	for _, item := range items {
		var song Song
		if err := json.Unmarshal([]byte(item.songJSON), &song); err != nil {
			continue
		}
		song.FolderID = scanNullableString(item.folderID)
		if dbNumber := scanNullableInt(item.songNumber); dbNumber != nil {
			song.SongNumber = dbNumber
		}
		if song.Metadata.Meter == "" {
			song.Metadata.Meter = scanNullableText(item.meter)
		}
		ast := s.ConvertToAST(song)
		astJSON, err := json.Marshal(ast)
		if err != nil {
			continue
		}

		if _, err := s.db.Exec(`UPDATE songs SET ast_json = ?, schema_version = ? WHERE id = ?`, string(astJSON), canonicalSongSchemaVersion, item.id); err != nil {
			return err
		}
	}
	return nil
}

func decodeSongDocument(raw sql.NullString) map[string]interface{} {
	if !raw.Valid || strings.TrimSpace(raw.String) == "" {
		return nil
	}
	var document map[string]interface{}
	if json.Unmarshal([]byte(raw.String), &document) != nil {
		return nil
	}
	return document
}

func (s *SongStore) migrateCanonicalSongs() error {
	rows, err := s.db.Query(`
		SELECT id, canonical_json, ast_json, song_json, folder_id, song_number, meter
		FROM songs
		WHERE canonical_json IS NULL OR canonical_json = ''
	`)
	if err != nil {
		return err
	}
	type migrationItem struct {
		id            string
		canonicalJSON sql.NullString
		astJSON       sql.NullString
		songJSON      sql.NullString
		folderID      sql.NullString
		songNumber    sql.NullInt64
		meter         sql.NullString
	}
	var items []migrationItem
	for rows.Next() {
		var item migrationItem
		if err := rows.Scan(
			&item.id,
			&item.canonicalJSON,
			&item.astJSON,
			&item.songJSON,
			&item.folderID,
			&item.songNumber,
			&item.meter,
		); err != nil {
			rows.Close()
			return err
		}
		items = append(items, item)
	}
	rows.Close()

	for _, item := range items {
		var canonical map[string]interface{}
		var derived map[string]interface{}
		candidates := []sql.NullString{item.canonicalJSON, item.songJSON, item.astJSON}
		for _, candidate := range candidates {
			document := decodeSongDocument(candidate)
			if document == nil {
				continue
			}
			schema := documentString(document, "schema")
			if schema != canonicalSongSchemaVersion &&
				!(schema == "" && genericSlice(document["sections"]) != nil) {
				continue
			}
			converted, conversionErr := canonicalSongFromDocument(document)
			if conversionErr != nil {
				continue
			}
			canonical = converted
			break
		}
		for _, candidate := range []sql.NullString{item.astJSON, item.songJSON} {
			document := decodeSongDocument(candidate)
			if document == nil {
				continue
			}
			schema := documentString(document, "schema")
			if schema == slideDeckSchemaVersion ||
				(schema == "" && genericSlice(document["pages"]) != nil) {
				derived = document
				if canonical == nil {
					canonical, _ = canonicalSongFromDocument(document)
				}
				break
			}
		}
		if canonical == nil {
			continue
		}
		canonical["id"] = item.id
		if folderID := scanNullableString(item.folderID); folderID != nil {
			canonical["folderId"] = *folderID
		}
		if songNumber := scanNullableInt(item.songNumber); songNumber != nil {
			canonical["songNumber"] = *songNumber
		}
		if meter := scanNullableText(item.meter); meter != "" {
			setASTMetadataString(canonical, "meter", meter)
		}
		if derived == nil {
			var err error
			derived, err = canonicalToDerivedDeck(canonical)
			if err != nil {
				return err
			}
		}
		canonicalJSON, err := json.Marshal(canonical)
		if err != nil {
			continue
		}
		derivedJSON, err := json.Marshal(derived)
		if err != nil {
			return err
		}
		if _, err := s.db.Exec(`
			UPDATE songs
			SET canonical_json = ?, derived_deck_json = ?, derived_deck_version = ?, schema_version = ?
			WHERE id = ? AND (canonical_json IS NULL OR canonical_json = '')
		`, string(canonicalJSON), string(derivedJSON), derivedDeckCacheVersion, canonicalSongSchemaVersion, item.id); err != nil {
			return err
		}
	}
	return nil
}

func (s *SongStore) rebuildSearchIndex() error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	// Take the writer lock before reading so a concurrent save cannot be
	// replaced by an index entry from an older snapshot.
	if _, err := tx.Exec(`DELETE FROM song_fts`); err != nil {
		return err
	}
	rows, err := tx.Query(`SELECT canonical_json FROM songs WHERE canonical_json IS NOT NULL AND canonical_json != ''`)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err != nil {
			return err
		}
		var document map[string]interface{}
		if err := json.Unmarshal([]byte(raw), &document); err != nil {
			return fmt.Errorf("decode canonical song for search index: %w", err)
		}
		if err := insertSearchDocument(tx, document); err != nil {
			return err
		}
	}
	if err := rows.Err(); err != nil {
		return fmt.Errorf("read songs for search index: %w", err)
	}
	return tx.Commit()
}

func (s *SongStore) rebuildDerivedDeckCaches() error {
	// Keyset iteration releases the read cursor before each write and keeps
	// memory bounded by one song, even for a whole-library cache upgrade.
	var lastID string
	for {
		var id, raw string
		err := s.db.QueryRow(`
			SELECT id, canonical_json FROM songs
			WHERE id > ? AND canonical_json IS NOT NULL AND canonical_json != ''
				AND (COALESCE(derived_deck_json, '') = '' OR COALESCE(derived_deck_version, '') != ?)
			ORDER BY id LIMIT 1
		`, lastID, derivedDeckCacheVersion).Scan(&id, &raw)
		if err == sql.ErrNoRows {
			return nil
		}
		if err != nil {
			return err
		}
		lastID = id
		var document map[string]interface{}
		if err := json.Unmarshal([]byte(raw), &document); err != nil {
			return fmt.Errorf("decode song %s for deck cache: %w", id, err)
		}
		derived, err := canonicalToDerivedDeck(document)
		if err != nil {
			return err
		}
		derivedJSON, err := json.Marshal(derived)
		if err != nil {
			return err
		}
		if _, err := s.db.Exec(`
			UPDATE songs SET derived_deck_json = ?, derived_deck_version = ?
			WHERE id = ? AND canonical_json = ?
		`, string(derivedJSON), derivedDeckCacheVersion, id, raw); err != nil {
			return err
		}
	}
}

func firstNonEmptyString(values ...string) string {
	for _, value := range values {
		trimmed := strings.TrimSpace(value)
		if trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func readJSONStringField(data map[string]json.RawMessage, keys ...string) string {
	for _, key := range keys {
		if raw, ok := data[key]; ok {
			var value string
			if json.Unmarshal(raw, &value) == nil {
				return strings.TrimSpace(value)
			}
		}
	}
	return ""
}

func songMeterFromJSONDocument(rawJSON string) string {
	if strings.TrimSpace(rawJSON) == "" {
		return ""
	}
	var root map[string]json.RawMessage
	if err := json.Unmarshal([]byte(rawJSON), &root); err != nil {
		return ""
	}
	if meter := readJSONStringField(root, "meter", "Meter", "metre", "Metre"); meter != "" {
		return meter
	}
	var metadata map[string]json.RawMessage
	if raw, ok := root["metadata"]; ok {
		if json.Unmarshal(raw, &metadata) == nil {
			if meter := readJSONStringField(metadata, "meter", "Meter", "metre", "Metre"); meter != "" {
				return meter
			}
			var hymnal map[string]json.RawMessage
			if rawHymnal, ok := metadata["hymnal"]; ok {
				if json.Unmarshal(rawHymnal, &hymnal) == nil {
					if meter := readJSONStringField(hymnal, "meter", "Meter", "metre", "Metre"); meter != "" {
						return meter
					}
				}
			}
		}
	}
	return ""
}

func (s *SongStore) backfillSongMetersFromJSON() error {
	rows, err := s.db.Query(`SELECT id, song_json, ast_json FROM songs WHERE meter IS NULL OR meter = ''`)
	if err != nil {
		return err
	}
	defer rows.Close()

	type meterBackfillItem struct {
		id       string
		songJSON sql.NullString
		astJSON  sql.NullString
	}

	var items []meterBackfillItem
	for rows.Next() {
		var item meterBackfillItem
		if err := rows.Scan(&item.id, &item.songJSON, &item.astJSON); err != nil {
			return err
		}
		items = append(items, item)
	}
	rows.Close()

	for _, item := range items {
		meter := firstNonEmptyString(
			songMeterFromJSONDocument(item.astJSON.String),
			songMeterFromJSONDocument(item.songJSON.String),
		)
		if meter == "" {
			continue
		}
		if _, err := s.db.Exec(`UPDATE songs SET meter = ? WHERE id = ?`, normalizedSongMeter(meter), item.id); err != nil {
			return err
		}
	}
	return nil
}

func (s *SongStore) backfillSongNumbersFromJSON() error {
	rows, err := s.db.Query(`SELECT id, song_json FROM songs WHERE song_number IS NULL`)
	if err != nil {
		return err
	}
	defer rows.Close()

	type hymnalMeta struct {
		Number *int `json:"number"`
	}
	type metadata struct {
		Hymnal hymnalMeta `json:"hymnal"`
	}
	type songJSON struct {
		SongNumber *int     `json:"songNumber"`
		Metadata   metadata `json:"metadata"`
	}

	numbers := map[string]int{}
	for rows.Next() {
		var id string
		var rawJSON string
		if err := rows.Scan(&id, &rawJSON); err != nil {
			return err
		}
		var payload songJSON
		if err := json.Unmarshal([]byte(rawJSON), &payload); err != nil {
			continue
		}
		number := payload.SongNumber
		if number == nil && payload.Metadata.Hymnal.Number != nil {
			number = payload.Metadata.Hymnal.Number
		}
		if number == nil || *number <= 0 {
			continue
		}
		numbers[id] = *number
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if err := rows.Close(); err != nil {
		return err
	}
	for id, number := range numbers {
		if _, err := s.db.Exec(`UPDATE songs SET song_number = ? WHERE id = ?`, number, id); err != nil {
			return err
		}
	}
	return nil
}

func songNumberArg(value *int) interface{} {
	if value == nil || *value <= 0 {
		return nil
	}
	return *value
}

func normalizedSongMeter(value string) string {
	return strings.Join(strings.Fields(value), " ")
}

func songMeterArg(value string) interface{} {
	meter := normalizedSongMeter(value)
	if meter == "" {
		return nil
	}
	return meter
}

func scanNullableInt(value sql.NullInt64) *int {
	if !value.Valid || value.Int64 <= 0 {
		return nil
	}
	number := int(value.Int64)
	return &number
}

func nullableString(value *string) interface{} {
	if value == nil || strings.TrimSpace(*value) == "" {
		return nil
	}
	return strings.TrimSpace(*value)
}

func stringPtrFromAny(value any) *string {
	text, ok := value.(string)
	if !ok || strings.TrimSpace(text) == "" {
		return nil
	}
	trimmed := strings.TrimSpace(text)
	return &trimmed
}

func numericAny(value any) (float64, bool) {
	switch v := value.(type) {
	case float64:
		return v, true
	case float32:
		return float64(v), true
	case int:
		return float64(v), true
	case int64:
		return float64(v), true
	case json.Number:
		n, err := v.Float64()
		return n, err == nil
	default:
		return 0, false
	}
}

func intFromAny(value any) *int {
	n, ok := numericAny(value)
	if !ok || n <= 0 {
		return nil
	}
	number := int(n)
	return &number
}

func scanNullableString(value sql.NullString) *string {
	if !value.Valid || strings.TrimSpace(value.String) == "" {
		return nil
	}
	trimmed := strings.TrimSpace(value.String)
	return &trimmed
}

func scanNullableText(value sql.NullString) string {
	if !value.Valid {
		return ""
	}
	return strings.TrimSpace(value.String)
}

func setASTMetadataString(ast map[string]interface{}, key string, value string) {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return
	}
	metadata, ok := ast["metadata"].(map[string]interface{})
	if !ok {
		metadata = map[string]interface{}{}
		ast["metadata"] = metadata
	}
	metadata[key] = trimmed
	if key == "meter" {
		hymnal, ok := metadata["hymnal"].(map[string]interface{})
		if !ok {
			hymnal = map[string]interface{}{}
			metadata["hymnal"] = hymnal
		}
		hymnal["meter"] = trimmed
	}
}

func metadataFromDocument(document map[string]interface{}) map[string]interface{} {
	metadata, ok := document["metadata"].(map[string]interface{})
	if !ok {
		metadata = map[string]interface{}{}
		document["metadata"] = metadata
	}
	return metadata
}

func documentAuthors(document map[string]interface{}) []string {
	metadata := metadataFromDocument(document)
	switch authors := metadata["authors"].(type) {
	case []string:
		return authors
	case []interface{}:
		values := make([]string, 0, len(authors))
		for _, author := range authors {
			if text, ok := author.(string); ok && strings.TrimSpace(text) != "" {
				values = append(values, strings.TrimSpace(text))
			}
		}
		return values
	default:
		return []string{}
	}
}

func documentString(document map[string]interface{}, key string) string {
	if value, ok := document[key].(string); ok {
		return strings.TrimSpace(value)
	}
	return ""
}

func metadataString(document map[string]interface{}, key string) string {
	if value, ok := metadataFromDocument(document)[key].(string); ok {
		return strings.TrimSpace(value)
	}
	return ""
}

func documentMeter(document map[string]interface{}) string {
	if meter := metadataString(document, "meter"); meter != "" {
		return normalizedSongMeter(meter)
	}
	if hymnal, ok := metadataFromDocument(document)["hymnal"].(map[string]interface{}); ok {
		if meter, ok := hymnal["meter"].(string); ok {
			return normalizedSongMeter(meter)
		}
	}
	return ""
}

func normalizeSongDocument(raw map[string]interface{}) (map[string]interface{}, error) {
	if raw == nil {
		return nil, fmt.Errorf("song document is required")
	}
	if documentString(raw, "schema") == slideDeckSchemaVersion {
		raw["schema"] = slideDeckSchemaVersion
		raw["documentType"] = "song"
		raw["type"] = "song"
		if documentString(raw, "id") == "" {
			return nil, fmt.Errorf("song id is required")
		}
		if documentString(raw, "title") == "" {
			raw["title"] = "Untitled Song"
		}
		if _, ok := raw["pages"].([]interface{}); !ok {
			if _, ok := raw["pages"].([]map[string]interface{}); !ok {
				raw["pages"] = []interface{}{}
			}
		}
		return raw, nil
	}

	payload, err := json.Marshal(raw)
	if err != nil {
		return nil, err
	}
	var song Song
	if err := json.Unmarshal(payload, &song); err != nil {
		return nil, err
	}
	return (&SongStore{}).ConvertToDeck(song), nil
}

func cloneDocument(document map[string]interface{}) map[string]interface{} {
	return normalizedDocumentMap(document)
}

func genericSlice(value interface{}) []interface{} {
	switch items := value.(type) {
	case []interface{}:
		return items
	case []map[string]interface{}:
		result := make([]interface{}, 0, len(items))
		for _, item := range items {
			result = append(result, item)
		}
		return result
	default:
		return nil
	}
}

func normalizeCanonicalSongDocument(raw map[string]interface{}) (map[string]interface{}, error) {
	document := cloneDocument(raw)
	if documentString(document, "schema") != canonicalSongSchemaVersion {
		return nil, fmt.Errorf("song schema must be %s", canonicalSongSchemaVersion)
	}
	if documentString(document, "id") == "" {
		return nil, fmt.Errorf("song id is required")
	}
	if documentString(document, "title") == "" {
		document["title"] = "Untitled Song"
	}
	sections := genericSlice(document["sections"])
	if sections == nil {
		return nil, fmt.Errorf("song sections are required")
	}
	for sectionIndex, sectionValue := range sections {
		section, ok := sectionValue.(map[string]interface{})
		if !ok {
			return nil, fmt.Errorf("song section %d must be an object", sectionIndex+1)
		}
		if documentString(section, "id") == "" {
			return nil, fmt.Errorf("song section %d id is required", sectionIndex+1)
		}
		if documentString(section, "kind") == "" {
			section["kind"] = "verse"
		} else {
			section["kind"] = strings.ToLower(documentString(section, "kind"))
		}
		blocks := genericSlice(section["blocks"])
		if blocks == nil {
			return nil, fmt.Errorf("song section %q blocks are required", documentString(section, "id"))
		}
		for blockIndex, blockValue := range blocks {
			block, ok := blockValue.(map[string]interface{})
			if !ok {
				return nil, fmt.Errorf("song section %q block %d must be an object", documentString(section, "id"), blockIndex+1)
			}
			blockType := documentString(block, "type")
			switch blockType {
			case "lyricLine", "spacer", "comment", "speaker":
			default:
				return nil, fmt.Errorf("song block %d has invalid type %q", blockIndex+1, blockType)
			}
			if documentString(block, "id") == "" {
				return nil, fmt.Errorf("song section %q block %d id is required", documentString(section, "id"), blockIndex+1)
			}
			primary, ok := block["primary"].(map[string]interface{})
			if !ok || documentString(primary, "lang") == "" || genericSlice(primary["segments"]) == nil {
				return nil, fmt.Errorf("song block %q primary language and segments are required", documentString(block, "id"))
			}
			for segmentIndex, segmentValue := range genericSlice(primary["segments"]) {
				segment, ok := segmentValue.(map[string]interface{})
				if !ok || documentString(segment, "type") != "text" {
					return nil, fmt.Errorf("song block %q segment %d must be text", documentString(block, "id"), segmentIndex+1)
				}
				if _, ok := segment["text"].(string); !ok {
					return nil, fmt.Errorf("song block %q segment %d text is required", documentString(block, "id"), segmentIndex+1)
				}
			}
		}
		section["blocks"] = blocks
	}
	document["sections"] = sections
	metadataFromDocument(document)
	if rawPlayOrder, present := document["playOrder"]; present {
		entries := genericSlice(rawPlayOrder)
		if entries == nil {
			return nil, fmt.Errorf("song playOrder must be an array")
		}
		normalized := make([]interface{}, 0, len(entries))
		for index, entryValue := range entries {
			if sectionID, ok := entryValue.(string); ok {
				if strings.TrimSpace(sectionID) == "" {
					return nil, fmt.Errorf("song playOrder entry %d sectionId is required", index+1)
				}
				normalized = append(normalized, map[string]interface{}{"sectionId": strings.TrimSpace(sectionID)})
				continue
			}
			entry, ok := entryValue.(map[string]interface{})
			if !ok || documentString(entry, "sectionId") == "" {
				return nil, fmt.Errorf("song playOrder entry %d sectionId is required", index+1)
			}
			normalized = append(normalized, entry)
		}
		document["playOrder"] = normalized
	} else {
		playOrder := make([]interface{}, 0, len(sections))
		for _, value := range sections {
			section, ok := value.(map[string]interface{})
			if !ok {
				continue
			}
			if id := documentString(section, "id"); id != "" {
				playOrder = append(playOrder, map[string]interface{}{
					"sectionId": id,
					"enabled":   true,
				})
			}
		}
		document["playOrder"] = playOrder
	}
	return document, nil
}

func deckBlocks(page map[string]interface{}) []interface{} {
	var blocks []interface{}
	for _, objectValue := range genericSlice(page["objects"]) {
		object, ok := objectValue.(map[string]interface{})
		if !ok {
			continue
		}
		if kind := documentString(object, "kind"); kind != "" && kind != "text" {
			continue
		}
		blocks = append(blocks, genericSlice(object["blocks"])...)
	}
	if blocks == nil {
		return []interface{}{}
	}
	return blocks
}

func deckBlocksContainText(blocks []interface{}) bool {
	localizedRunContainsText := func(value interface{}) bool {
		run, ok := value.(map[string]interface{})
		if !ok {
			return false
		}
		if text, ok := run["text"].(string); ok && strings.TrimSpace(text) != "" {
			return true
		}
		for _, segmentValue := range genericSlice(run["segments"]) {
			segment, ok := segmentValue.(map[string]interface{})
			if !ok {
				continue
			}
			if text, ok := segment["text"].(string); ok && strings.TrimSpace(text) != "" {
				return true
			}
		}
		return false
	}

	for _, blockValue := range blocks {
		block, ok := blockValue.(map[string]interface{})
		if !ok || documentString(block, "type") == "spacer" {
			continue
		}
		if localizedRunContainsText(block["primary"]) {
			return true
		}
		for _, translation := range genericSlice(block["translations"]) {
			if localizedRunContainsText(translation) {
				return true
			}
		}
	}
	return false
}

// Current editor decks mark every page background as explicit or inherited.
// Legacy decks retain the override metadata supplied with their canonical song.
func syncDeckPageBackgrounds(document map[string]interface{}, pages []interface{}) {
	presentation, _ := document["presentation"].(map[string]interface{})
	if presentation == nil {
		presentation = map[string]interface{}{}
	}
	overrides, _ := presentation["pageOverrides"].(map[string]interface{})
	overrides = cloneDocument(overrides)
	if overrides == nil {
		overrides = map[string]interface{}{}
	}
	ids := []interface{}{}
	for _, value := range pages {
		page, _ := value.(map[string]interface{})
		explicit, ok := page["backgroundOverride"].(bool)
		if !ok {
			return
		}
		id := documentString(page, "id")
		override, _ := overrides[id].(map[string]interface{})
		if explicit {
			if override == nil {
				override = map[string]interface{}{}
			}
			override["background"] = page["background"]
			ids = append(ids, id)
		} else {
			delete(override, "background")
		}
		if len(override) == 0 {
			delete(overrides, id)
		} else {
			overrides[id] = override
		}
	}
	presentation["pageOverrides"] = overrides
	presentation["pageBackgroundOverrideIds"] = ids
	document["presentation"] = presentation
}

func deckToCanonicalSongDocument(raw map[string]interface{}) (map[string]interface{}, error) {
	deck := cloneDocument(raw)
	if documentString(deck, "id") == "" {
		return nil, fmt.Errorf("song id is required")
	}
	document := map[string]interface{}{}
	if source, ok := deck["canonicalSong"].(map[string]interface{}); ok &&
		documentString(source, "schema") == canonicalSongSchemaVersion {
		document = cloneDocument(source)
	}
	existingSections := map[string]map[string]interface{}{}
	for _, sectionValue := range genericSlice(document["sections"]) {
		if section, ok := sectionValue.(map[string]interface{}); ok {
			if id := documentString(section, "id"); id != "" {
				existingSections[id] = section
			}
		}
	}
	pages := genericSlice(deck["pages"])
	sections := make([]interface{}, 0, len(pages))
	for index, pageValue := range pages {
		page, ok := pageValue.(map[string]interface{})
		if !ok {
			continue
		}
		id := documentString(page, "id")
		if id == "" {
			id = fmt.Sprintf("section_%d", index+1)
		}
		kind := documentString(page, "kind")
		if kind == "" {
			kind = "verse"
		}
		label := documentString(page, "label")
		if label == "" {
			label = fmt.Sprintf("Section %d", index+1)
		}
		section := map[string]interface{}{}
		existing, hasExisting := existingSections[id]
		if hasExisting {
			section = cloneDocument(existing)
		}
		section["id"] = id
		section["kind"] = strings.ToLower(kind)
		section["label"] = label
		pageBlocks := deckBlocks(page)
		// A slide deck carries both visual objects and its canonical song. Empty
		// placeholder text objects are not an instruction to erase canonical
		// lyrics. An explicit canonical edit still wins because it is the section
		// cloned above.
		if !hasExisting || deckBlocksContainText(pageBlocks) || !deckBlocksContainText(genericSlice(section["blocks"])) {
			section["blocks"] = pageBlocks
		}
		section["slideObjects"] = cloneDocument(map[string]interface{}{"value": genericSlice(page["objects"])})["value"]
		if background, ok := page["background"].(map[string]interface{}); ok {
			section["slideBackground"] = cloneDocument(background)
		}
		if notes := documentString(page, "notes"); notes != "" {
			section["notes"] = notes
		}
		sections = append(sections, section)
	}
	metadata := map[string]interface{}{}
	if sourceMetadata, ok := deck["metadata"].(map[string]interface{}); ok {
		metadata = cloneDocument(sourceMetadata)
	}
	if _, ok := metadata["authors"]; !ok {
		metadata["authors"] = []interface{}{}
	}
	if _, ok := metadata["copyright"]; !ok {
		metadata["copyright"] = ""
	}
	document["schema"] = canonicalSongSchemaVersion
	document["id"] = documentString(deck, "id")
	document["title"] = documentString(deck, "title")
	document["metadata"] = metadata
	document["sections"] = sections
	for _, key := range []string{"songNumber", "folderId", "playOrder", "arrangements", "languages", "presentation"} {
		if value, ok := deck[key]; ok {
			document[key] = value
		}
	}
	syncDeckPageBackgrounds(document, pages)
	theme, _ := deck["theme"].(map[string]interface{})
	if theme != nil {
		defaultRender := map[string]interface{}{}
		if existing, ok := document["defaultRender"].(map[string]interface{}); ok {
			defaultRender = cloneDocument(existing)
		}
		for _, key := range []string{"fontFamily", "fontSize", "minFontSize", "autosizeMode", "textColor", "backgroundColor", "backgroundPath", "fontFamilyOverride", "fontSizeOverride", "backgroundColorOverride", "backgroundPathOverride"} {
			if value := theme[key]; value != nil {
				defaultRender[key] = value
			}
		}
		if value, ok := theme["colorOverride"].(bool); ok {
			defaultRender["textColorOverride"] = value
			delete(defaultRender, "colorOverride")
		}
		// Keep the nested canonical background in sync when an edited deck
		// changes its color or clears a previously saved media path.
		if background, ok := defaultRender["background"].(map[string]interface{}); ok {
			if color, ok := theme["backgroundColor"].(string); ok {
				background["color"] = color
			}
			if path, ok := theme["backgroundPath"].(string); ok {
				background["path"] = path
				background["mode"] = "color"
				if path != "" {
					background["mode"] = "custom"
				}
			}
			if _, hasColor := theme["backgroundColorOverride"].(bool); hasColor {
				color, _ := defaultRender["backgroundColorOverride"].(bool)
				path, _ := defaultRender["backgroundPathOverride"].(bool)
				background["override"] = color || path
			}
		}
		document["defaultRender"] = defaultRender
	}
	return normalizeCanonicalSongDocument(document)
}

func canonicalSongFromDocument(raw map[string]interface{}) (map[string]interface{}, error) {
	switch documentString(raw, "schema") {
	case canonicalSongSchemaVersion:
		return normalizeCanonicalSongDocument(raw)
	case slideDeckSchemaVersion:
		return deckToCanonicalSongDocument(raw)
	default:
		if genericSlice(raw["sections"]) != nil {
			canonical := cloneDocument(raw)
			canonical["schema"] = canonicalSongSchemaVersion
			return normalizeCanonicalSongDocument(canonical)
		}
		if genericSlice(raw["pages"]) != nil {
			deck := cloneDocument(raw)
			deck["schema"] = slideDeckSchemaVersion
			return deckToCanonicalSongDocument(deck)
		}
		return nil, fmt.Errorf("unsupported song schema %q", documentString(raw, "schema"))
	}
}

func canonicalToDerivedDeck(document map[string]interface{}) (map[string]interface{}, error) {
	typedDocument := cloneDocument(document)
	// ConvertToDeck only needs canonical playOrder. Ignoring arrangements here
	// avoids narrowing valid object-form arrangement entries to []string.
	delete(typedDocument, "arrangements")
	payload, err := json.Marshal(typedDocument)
	if err != nil {
		return nil, err
	}
	var song Song
	if err := json.Unmarshal(payload, &song); err != nil {
		return nil, fmt.Errorf("could not generate derived song deck: %w", err)
	}
	deck := (&SongStore{}).ConvertToDeck(song)
	if metadata, ok := document["metadata"].(map[string]interface{}); ok {
		deck["metadata"] = cloneDocument(metadata)
	}
	sections := genericSlice(document["sections"])
	pages := deck["pages"].([]map[string]interface{})
	presentation, _ := document["presentation"].(map[string]interface{})
	overrides, _ := presentation["pageOverrides"].(map[string]interface{})
	ids := genericSlice(presentation["pageBackgroundOverrideIds"])
	explicitBackgrounds := make(map[string]bool, len(ids))
	for _, value := range ids {
		if id, ok := value.(string); ok {
			explicitBackgrounds[id] = true
		}
	}
	for index, sectionValue := range sections {
		if index >= len(pages) {
			break
		}
		section, ok := sectionValue.(map[string]interface{})
		if !ok {
			continue
		}
		if objects := genericSlice(section["slideObjects"]); objects != nil {
			pages[index]["objects"] = objects
		} else if blocks := genericSlice(section["blocks"]); blocks != nil {
			// Use the original rich blocks, including fields beyond the Go projection.
			pages[index]["objects"].([]map[string]interface{})[0]["blocks"] = blocks
		}
		id := documentString(section, "id")
		override, _ := overrides[id].(map[string]interface{})
		background, _ := override["background"].(map[string]interface{})
		if ids != nil {
			pages[index]["backgroundOverride"] = explicitBackgrounds[id]
		}
		if ids == nil || explicitBackgrounds[id] {
			if background == nil {
				background, _ = section["slideBackground"].(map[string]interface{})
			}
			if background != nil {
				pages[index]["background"] = cloneDocument(background)
			}
		}
		if notes := documentString(section, "notes"); notes != "" {
			pages[index]["notes"] = notes
		}
	}
	deck["pages"] = pages
	return deck, nil
}

func songSectionKind(section SongSection) string {
	kind := strings.TrimSpace(section.Kind)
	if kind == "" {
		kind = "verse"
	}
	return strings.ToLower(kind)
}

func songBlockText(block SongBlock) string {
	if block.Type != "lyricLine" {
		return ""
	}
	var builder strings.Builder
	for _, segment := range block.Primary.Segments {
		builder.WriteString(segment.Text)
	}
	return builder.String()
}

func songSectionBlockTexts(section SongSection) []string {
	texts := make([]string, 0, len(section.Blocks))
	for _, block := range section.Blocks {
		texts = append(texts, songBlockText(block))
	}
	return texts
}

func songSectionLyricsText(section SongSection) string {
	return strings.Join(songSectionBlockTexts(section), "\n")
}

func songHasBlocks(song Song) bool {
	for _, section := range song.Sections {
		if len(section.Blocks) > 0 {
			return true
		}
	}
	return false
}

func normalizedDocumentMap(document map[string]interface{}) map[string]interface{} {
	payload, err := json.Marshal(document)
	if err != nil {
		return document
	}
	var normalized map[string]interface{}
	if err := json.Unmarshal(payload, &normalized); err != nil {
		return document
	}
	return normalized
}

func textFromGenericBlock(block map[string]interface{}) string {
	if blockType, _ := block["type"].(string); blockType != "" && blockType != "lyricLine" {
		return ""
	}
	primary, ok := block["primary"].(map[string]interface{})
	if !ok {
		return ""
	}
	return localizedLyrics(primary)
}

func localizedLyrics(run map[string]interface{}) string {
	segments, ok := run["segments"].([]interface{})
	if !ok {
		return ""
	}
	var builder strings.Builder
	for _, segmentValue := range segments {
		segment, ok := segmentValue.(map[string]interface{})
		if !ok {
			continue
		}
		if text, ok := segment["text"].(string); ok {
			builder.WriteString(text)
		}
	}
	return builder.String()
}

func textFromGenericBlocks(blocksValue interface{}) string {
	blocks, ok := blocksValue.([]interface{})
	if !ok {
		return ""
	}
	var builder strings.Builder
	for _, blockValue := range blocks {
		block, ok := blockValue.(map[string]interface{})
		if !ok {
			continue
		}
		builder.WriteString(textFromGenericBlock(block))
		builder.WriteString("\n")
	}
	return builder.String()
}

func documentLyricsText(document map[string]interface{}) string {
	normalized := normalizedDocumentMap(document)
	var builder strings.Builder
	if pages, ok := normalized["pages"].([]interface{}); ok {
		for _, pageValue := range pages {
			page, ok := pageValue.(map[string]interface{})
			if !ok {
				continue
			}
			objects, _ := page["objects"].([]interface{})
			for _, objectValue := range objects {
				object, ok := objectValue.(map[string]interface{})
				if !ok {
					continue
				}
				if kind, _ := object["kind"].(string); kind != "" && kind != "text" {
					continue
				}
				builder.WriteString(textFromGenericBlocks(object["blocks"]))
			}
		}
	}
	if sections, ok := normalized["sections"].([]interface{}); ok {
		for _, sectionValue := range sections {
			section, ok := sectionValue.(map[string]interface{})
			if !ok {
				continue
			}
			builder.WriteString(textFromGenericBlocks(section["blocks"]))
		}
	}
	return builder.String()
}

func appendSearchValues(builder *strings.Builder, value interface{}) {
	switch current := value.(type) {
	case string:
		if text := strings.TrimSpace(current); text != "" {
			builder.WriteString(text)
			builder.WriteString("\n")
		}
	case []interface{}:
		for _, item := range current {
			appendSearchValues(builder, item)
		}
	case map[string]interface{}:
		for _, item := range current {
			appendSearchValues(builder, item)
		}
	}
}

func canonicalSearchText(document map[string]interface{}) string {
	var builder strings.Builder
	builder.WriteString(documentString(document, "title"))
	builder.WriteString("\n")
	if songNumber := intFromAny(document["songNumber"]); songNumber != nil {
		builder.WriteString(fmt.Sprintf("#%d\n%d\n", *songNumber, *songNumber))
	}
	appendSearchValues(&builder, metadataFromDocument(document))
	for _, sectionValue := range genericSlice(document["sections"]) {
		section, ok := sectionValue.(map[string]interface{})
		if !ok {
			continue
		}
		builder.WriteString(documentString(section, "label"))
		builder.WriteString("\n")
		appendSearchValues(&builder, section["blocks"])
	}
	return strings.Join(strings.Fields(builder.String()), " ")
}

func insertSearchDocument(tx *sql.Tx, document map[string]interface{}) error {
	authors := documentAuthors(document)
	_, err := tx.Exec(`
		INSERT INTO song_fts (song_id, title, author, lyrics)
		VALUES (?, ?, ?, ?)
	`, documentString(document, "id"), documentString(document, "title"), strings.Join(authors, ", "), canonicalSearchText(document))
	return err
}

func (s *SongStore) SaveSong(song Song, originalImportJSON string) error {
	return s.SaveSongDocument(s.ConvertToAST(song), originalImportJSON)
}

func (s *SongStore) SaveSongDocument(raw map[string]interface{}, originalImportJSON string) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	document, err := canonicalSongFromDocument(raw)
	if err != nil {
		return err
	}
	// Folder membership is changed through MoveSongToFolder. Preserve the
	// current database value for existing songs so an editor opened before a
	// folder move cannot undo that move with a later content save.
	var existingFolderID sql.NullString
	err = tx.QueryRow(`SELECT folder_id FROM songs WHERE id = ?`, documentString(document, "id")).Scan(&existingFolderID)
	if err == nil {
		if folderID := scanNullableString(existingFolderID); folderID != nil {
			document["folderId"] = *folderID
		} else {
			document["folderId"] = nil
		}
	} else if err != sql.ErrNoRows {
		return err
	}
	if err := s.saveSongDocumentTx(tx, document, originalImportJSON); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.wakeIndexer()
	return nil
}

func (s *SongStore) saveSongDocumentTx(tx *sql.Tx, document map[string]interface{}, originalImportJSON string) error {
	canonicalJSON, err := json.Marshal(document)
	if err != nil {
		return err
	}
	derived, err := canonicalToDerivedDeck(document)
	if err != nil {
		return err
	}
	derivedJSON, err := json.Marshal(derived)
	if err != nil {
		return err
	}

	authors := documentAuthors(document)
	authorStr := strings.Join(authors, ", ")
	id := documentString(document, "id")
	title := documentString(document, "title")
	ccliNumber := metadataString(document, "ccliNumber")
	copyright := metadataString(document, "copyright")
	meter := documentMeter(document)
	folderID := stringPtrFromAny(document["folderId"])
	songNumber := intFromAny(document["songNumber"])

	_, err = tx.Exec(`
		INSERT INTO songs (id, title, normalized_title, author, ccli_number, copyright, meter, folder_id, song_number, original_import_json, song_json, ast_json, schema_version, canonical_json, derived_deck_json, derived_deck_version, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
		ON CONFLICT(id) DO UPDATE SET
			title=excluded.title,
			normalized_title=excluded.normalized_title,
			author=excluded.author,
			ccli_number=excluded.ccli_number,
			copyright=excluded.copyright,
			meter=excluded.meter,
			folder_id=excluded.folder_id,
			song_number=excluded.song_number,
			original_import_json=CASE
				WHEN excluded.original_import_json != '' THEN excluded.original_import_json
				ELSE songs.original_import_json
			END,
			song_json=excluded.song_json,
			ast_json=excluded.ast_json,
			schema_version=excluded.schema_version,
			canonical_json=excluded.canonical_json,
			derived_deck_json=excluded.derived_deck_json,
			derived_deck_version=excluded.derived_deck_version,
			updated_at=CURRENT_TIMESTAMP
	`, id, title, title, authorStr, ccliNumber, copyright, songMeterArg(meter), nullableString(folderID), songNumberArg(songNumber), originalImportJSON, string(canonicalJSON), string(canonicalJSON), canonicalSongSchemaVersion, string(canonicalJSON), string(derivedJSON), derivedDeckCacheVersion)

	if err != nil {
		return err
	}

	if _, err := tx.Exec("DELETE FROM song_fts WHERE song_id = ?", id); err != nil {
		return err
	}
	if _, err := tx.Exec("DELETE FROM song_embeddings WHERE song_id = ? AND content_hash != ?", id, passageHash(songPassages(document))); err != nil {
		return err
	}
	return insertSearchDocument(tx, document)
}

func (s *SongStore) GetSong(id string) (interface{}, error) {
	var canonicalJSON sql.NullString
	var astJSON sql.NullString
	var songJSON sql.NullString
	var folderID sql.NullString
	var songNumber sql.NullInt64
	var meter sql.NullString
	err := s.db.QueryRow("SELECT canonical_json, ast_json, song_json, folder_id, song_number, meter FROM songs WHERE id = ?", id).Scan(&canonicalJSON, &astJSON, &songJSON, &folderID, &songNumber, &meter)
	if err != nil {
		if err == sql.ErrNoRows {
			return nil, fmt.Errorf("song not found")
		}
		return nil, err
	}

	for _, candidate := range []sql.NullString{canonicalJSON, astJSON, songJSON} {
		if !candidate.Valid || strings.TrimSpace(candidate.String) == "" {
			continue
		}
		var document map[string]interface{}
		if err := json.Unmarshal([]byte(candidate.String), &document); err == nil {
			canonical, conversionErr := canonicalSongFromDocument(document)
			if conversionErr != nil {
				continue
			}
			if dbFolder := scanNullableString(folderID); dbFolder != nil {
				canonical["folderId"] = *dbFolder
			} else {
				canonical["folderId"] = nil
			}
			if dbNumber := scanNullableInt(songNumber); dbNumber != nil {
				canonical["songNumber"] = *dbNumber
			}
			setASTMetadataString(canonical, "meter", scanNullableText(meter))
			return canonical, nil
		}
	}
	return nil, fmt.Errorf("song data is invalid")
}

func (s *SongStore) DeleteSong(id string) error {
	if id == "" {
		return fmt.Errorf("song id is required")
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	var exists int
	err = tx.QueryRow("SELECT 1 FROM songs WHERE id = ?", id).Scan(&exists)
	if err != nil {
		if err == sql.ErrNoRows {
			return fmt.Errorf("song not found")
		}
		return err
	}

	_, err = tx.Exec("DELETE FROM song_fts WHERE song_id = ?", id)
	if err != nil {
		return err
	}
	_, err = tx.Exec("DELETE FROM songs WHERE id = ?", id)
	if err != nil {
		return err
	}
	return tx.Commit()
}

// ResetDatabase removes every song, folder, and search-index row, leaving the
// schema intact so the library is immediately ready to load new songs.
func (s *SongStore) ResetDatabase() error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	if _, err := tx.Exec(`DELETE FROM song_fts`); err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM songs`); err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM song_folders`); err != nil {
		return err
	}
	// Membership tables suppress re-importing songs the user deleted locally.
	// A full reset means "start over", so clear them too; otherwise every
	// installed EasyWorship song would be skipped as locally deleted forever.
	if _, err := tx.Exec(`DELETE FROM installed_ew_songs`); err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM ew_demo_songs`); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}

	// Reclaim the freed pages so the on-disk file shrinks. VACUUM cannot run
	// inside a transaction, and a failure here is not fatal to the reset.
	_, _ = s.db.Exec(`VACUUM`)
	return nil
}

func (s *SongStore) Search(opts SearchOptions) ([]SearchResult, error) {
	return s.SearchContext(context.Background(), opts)
}

func (s *SongStore) SearchContext(ctx context.Context, opts SearchOptions) ([]SearchResult, error) {
	query := strings.TrimSpace(opts.Query)
	if len(query) > 4096 {
		return nil, fmt.Errorf("song search query exceeds 4096 bytes")
	}
	if query != "" {
		key, vector := s.queryVector(ctx, query, opts)
		if len(vector) == 0 {
			return s.searchWithQuery(ctx, s.db, query, opts)
		}
		// Read both rankings from the same snapshot after inference. Edits can
		// commit while the encoder is running.
		tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
		if err != nil {
			return nil, err
		}
		defer tx.Rollback()
		lexical, err := s.searchWithQuery(ctx, tx, query, opts)
		if err != nil {
			return nil, err
		}
		hits, err := s.nearestSongs(ctx, tx, key, vector, opts)
		if err != nil {
			return lexical, ctx.Err()
		}
		return fuseResults(query, lexical, hits), nil
	}

	filter, args := s.folderFilterSQL(opts)
	rows, err := s.db.QueryContext(ctx, `SELECT s.id,s.title,s.author,s.folder_id,s.song_number,s.meter FROM songs s WHERE 1=1`+filter+
		` ORDER BY CASE WHEN song_number IS NULL THEN 1 ELSE 0 END, song_number, title`, args...)
	if err != nil {
		return nil, err
	}
	return scanSearchResults(rows)
}

func (s *SongStore) folderFilterSQL(opts SearchOptions) (string, []interface{}) {
	if opts.All {
		return "", nil
	}
	if opts.Unfiled {
		return " AND s.folder_id IS NULL", nil
	}
	if opts.FolderID != nil && strings.TrimSpace(*opts.FolderID) != "" {
		folderID := strings.TrimSpace(*opts.FolderID)
		if folderID == ewDemoFolder.id {
			return " AND s.id IN (SELECT song_id FROM " + ewDemoFolder.table + ")", nil
		}
		if folderID == installedEWFolderID {
			return " AND s.id IN (SELECT song_id FROM " + installedEWTable + ")", nil
		}
		if label, ok := strings.CutPrefix(folderID, installedEWFolderPrefix); ok {
			return " AND s.id IN (SELECT song_id FROM " + installedEWTable + " WHERE source_label = ?)", []interface{}{label}
		}
		return " AND s.folder_id = ?", []interface{}{folderID}
	}
	return "", nil
}

type searchReader interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

func (s *SongStore) searchWithQuery(ctx context.Context, db searchReader, query string, opts SearchOptions) ([]SearchResult, error) {
	folderSQL, folderArgs := s.folderFilterSQL(opts)

	words := strings.Fields(query)
	var escaped []string
	var rawWords []string
	for _, word := range words {
		hasSearchable := false
		for _, r := range word {
			if unicode.IsLetter(r) || unicode.IsDigit(r) {
				hasSearchable = true
				break
			}
		}
		if !hasSearchable {
			continue
		}
		word = strings.ReplaceAll(word, `"`, `""`)
		if word != "" {
			escaped = append(escaped, `"`+word+`"*`)
			rawWords = append(rawWords, word)
		}
	}

	var ftsQuery string
	if len(escaped) == 0 {
		ftsQuery = `""`
	} else if len(escaped) == 1 {
		ftsQuery = escaped[0]
	} else {
		phrase := `"` + strings.Join(rawWords, " ") + `"*`
		andWords := strings.Join(escaped, " AND ")
		ftsQuery = phrase + ` OR (` + andWords + `)`
	}

	queryClean := strings.TrimSpace(query)
	if strings.HasPrefix(queryClean, "#") {
		queryClean = strings.TrimSpace(queryClean[1:])
	}

	if number, err := strconv.Atoi(queryClean); err == nil {
		sqlText := `
			SELECT id, title, author, folder_id, song_number, meter
			FROM (
				SELECT s.id, s.title, s.author, s.folder_id, s.song_number, s.meter, -1000.0 as rank
				FROM songs s
				WHERE s.song_number = ? ` + folderSQL + `
				UNION ALL
				SELECT s.id, s.title, s.author, s.folder_id, s.song_number, s.meter, bm25(song_fts, 0.0, 100.0, 10.0, 1.0) as rank
				FROM songs s
				JOIN song_fts ON s.id = song_fts.song_id
				WHERE song_fts MATCH ? ` + folderSQL + `
			)
			GROUP BY id
			ORDER BY MIN(rank) ASC, CASE WHEN song_number IS NULL THEN 1 ELSE 0 END, song_number, title
		` + sqlLimitClause(searchQueryResultLimit)

		var args []interface{}
		args = append(args, number)
		args = append(args, folderArgs...)
		args = append(args, ftsQuery)
		args = append(args, folderArgs...)

		rows, err := db.QueryContext(ctx, sqlText, args...)
		if err != nil {
			return nil, err
		}
		return scanSearchResults(rows)
	}

	sqlText := `
		SELECT s.id, s.title, s.author, s.folder_id, s.song_number, s.meter
		FROM songs s
		JOIN song_fts ON s.id = song_fts.song_id
		WHERE song_fts MATCH ?` + folderSQL + ` 
		ORDER BY bm25(song_fts, 0.0, 100.0, 10.0, 1.0) ASC, CASE WHEN s.song_number IS NULL THEN 1 ELSE 0 END, s.song_number, s.title
	` + sqlLimitClause(searchQueryResultLimit)

	args := append([]interface{}{ftsQuery}, folderArgs...)
	rows, err := db.QueryContext(ctx, sqlText, args...)
	if err != nil {
		return nil, err
	}
	return scanSearchResults(rows)
}

func scanSearchResults(rows *sql.Rows) ([]SearchResult, error) {
	defer rows.Close()

	results := make([]SearchResult, 0)
	for rows.Next() {
		var res SearchResult
		var folderID sql.NullString
		var songNumber sql.NullInt64
		var meter sql.NullString
		if err := rows.Scan(&res.ID, &res.Title, &res.Author, &folderID, &songNumber, &meter); err != nil {
			return nil, err
		}
		res.FolderID = scanNullableString(folderID)
		res.SongNumber = scanNullableInt(songNumber)
		res.Meter = scanNullableText(meter)
		results = append(results, res)
	}
	return results, rows.Err()
}

func (s *SongStore) ListFolders() ([]Folder, error) {
	rows, err := s.db.Query(`
		SELECT f.id, f.name, f.parent_id, f.sort_order,
			(SELECT COUNT(*) FROM songs s WHERE s.folder_id = f.id) AS song_count
		FROM song_folders f
		ORDER BY f.sort_order, f.name
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	folders := make([]Folder, 0)
	for rows.Next() {
		var folder Folder
		var parentID sql.NullString
		if err := rows.Scan(&folder.ID, &folder.Name, &parentID, &folder.SortOrder, &folder.SongCount); err != nil {
			return nil, err
		}
		folder.ParentID = scanNullableString(parentID)
		folders = append(folders, folder)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	folders, err = s.appendInstalledEWFolders(folders)
	if err != nil {
		return nil, err
	}
	for _, source := range []ewVirtualFolder{ewDemoFolder} {
		var count int
		if err := s.db.QueryRow("SELECT count(*) FROM " + source.table + " i JOIN songs s ON s.id=i.song_id").Scan(&count); err != nil {
			return nil, err
		}
		if count > 0 {
			folders = append(folders, Folder{ID: source.id, Name: source.name, SongCount: count, Virtual: true})
		}
	}
	return folders, nil
}

// appendInstalledEWFolders lists one virtual folder per imported EasyWorship
// library generation (for example "EasyWorship 2009 Imported Songs").
func (s *SongStore) appendInstalledEWFolders(folders []Folder) ([]Folder, error) {
	rows, err := s.db.Query("SELECT i.source_label, count(*) FROM " + installedEWTable + " i JOIN songs s ON s.id=i.song_id GROUP BY i.source_label ORDER BY i.source_label")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var label string
		var count int
		if err := rows.Scan(&label, &count); err != nil {
			return nil, err
		}
		folders = append(folders, Folder{ID: installedEWFolderIDForLabel(label), Name: installedEWFolderNameForLabel(label), SongCount: count, Virtual: true})
	}
	return folders, rows.Err()
}

func newFolderID() string {
	buf := make([]byte, 8)
	if _, err := rand.Read(buf); err != nil {
		return fmt.Sprintf("folder_%d", os.Getpid())
	}
	return "folder_" + hex.EncodeToString(buf)
}

func (s *SongStore) CreateFolder(name string) (*Folder, error) {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return nil, fmt.Errorf("folder name is required")
	}

	var existing Folder
	var parentID sql.NullString
	err := s.db.QueryRow(`
		SELECT id, name, parent_id, sort_order
		FROM song_folders
		WHERE lower(name) = lower(?)
		LIMIT 1
	`, trimmed).Scan(&existing.ID, &existing.Name, &parentID, &existing.SortOrder)
	if err == nil {
		existing.ParentID = scanNullableString(parentID)
		var count int
		_ = s.db.QueryRow(`SELECT COUNT(*) FROM songs WHERE folder_id = ?`, existing.ID).Scan(&count)
		existing.SongCount = count
		return &existing, nil
	}
	if err != nil && err != sql.ErrNoRows {
		return nil, err
	}

	id := newFolderID()
	folder := &Folder{
		ID:        id,
		Name:      trimmed,
		SortOrder: 0,
		SongCount: 0,
	}
	_, err = s.db.Exec(`
		INSERT INTO song_folders (id, name, parent_id, sort_order, updated_at)
		VALUES (?, ?, NULL, 0, CURRENT_TIMESTAMP)
	`, folder.ID, folder.Name)
	if err != nil {
		return nil, err
	}
	return folder, nil
}

func (s *SongStore) RenameFolder(id, name string) error {
	trimmed := strings.TrimSpace(name)
	if id == "" {
		return fmt.Errorf("folder id is required")
	}
	if trimmed == "" {
		return fmt.Errorf("folder name is required")
	}
	result, err := s.db.Exec(`
		UPDATE song_folders
		SET name = ?, updated_at = CURRENT_TIMESTAMP
		WHERE id = ?
	`, trimmed, id)
	if err != nil {
		return err
	}
	rows, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if rows == 0 {
		return fmt.Errorf("folder not found")
	}
	return nil
}

func (s *SongStore) DeleteFolder(id string) error {
	if id == "" {
		return fmt.Errorf("folder id is required")
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	var exists int
	err = tx.QueryRow("SELECT 1 FROM song_folders WHERE id = ?", id).Scan(&exists)
	if err != nil {
		if err == sql.ErrNoRows {
			return fmt.Errorf("folder not found")
		}
		return err
	}

	if _, err = tx.Exec(`UPDATE songs SET folder_id = NULL WHERE folder_id = ?`, id); err != nil {
		return err
	}
	if _, err = tx.Exec(`DELETE FROM song_folders WHERE id = ?`, id); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *SongStore) MoveSongToFolder(songID string, folderID *string) error {
	if songID == "" {
		return fmt.Errorf("song id is required")
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	var normalizedFolderID *string
	if folderID != nil && strings.TrimSpace(*folderID) != "" {
		trimmed := strings.TrimSpace(*folderID)
		normalizedFolderID = &trimmed
		var exists int
		err := tx.QueryRow("SELECT 1 FROM song_folders WHERE id = ?", trimmed).Scan(&exists)
		if err != nil {
			if err == sql.ErrNoRows {
				return fmt.Errorf("folder not found")
			}
			return err
		}
	}

	var canonicalJSON sql.NullString
	var astJSON sql.NullString
	var songJSON sql.NullString
	var songNumber sql.NullInt64
	var meter sql.NullString
	err = tx.QueryRow(`
		SELECT canonical_json, ast_json, song_json, song_number, meter
		FROM songs WHERE id = ?
	`, songID).Scan(&canonicalJSON, &astJSON, &songJSON, &songNumber, &meter)
	if err != nil {
		if err == sql.ErrNoRows {
			return fmt.Errorf("song not found")
		}
		return err
	}

	var document map[string]interface{}
	for _, candidate := range []sql.NullString{canonicalJSON, astJSON, songJSON} {
		rawDocument := decodeSongDocument(candidate)
		if rawDocument == nil {
			continue
		}
		converted, conversionErr := canonicalSongFromDocument(rawDocument)
		if conversionErr == nil {
			document = converted
			break
		}
	}
	if document == nil {
		return fmt.Errorf("song data is invalid")
	}
	if normalizedFolderID != nil {
		document["folderId"] = *normalizedFolderID
	} else {
		document["folderId"] = nil
	}
	if dbNumber := scanNullableInt(songNumber); dbNumber != nil {
		document["songNumber"] = *dbNumber
	}
	setASTMetadataString(document, "meter", scanNullableText(meter))
	if err := s.saveSongDocumentTx(tx, document, ""); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.wakeIndexer()
	return nil
}
