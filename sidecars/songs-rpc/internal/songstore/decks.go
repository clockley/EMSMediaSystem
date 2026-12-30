package songstore

import (
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

const (
	deckFileSuffix      = ".ems-slide.json"
	deckMetaMigratedKey = "legacy_decks_migrated"
	deckTimestampLayout = "2006-01-02T15:04:05.000Z"
)

var generatedDeckIDRe = regexp.MustCompile(`^deck_[0-9a-f]{32}$`)

type DeckListOptions struct {
	Search   string  `json:"search,omitempty"`
	FolderID *string `json:"folderId,omitempty"`
}

type DeckSummary struct {
	ID        string  `json:"id"`
	Title     string  `json:"title"`
	FolderID  *string `json:"folderId"`
	PageCount int     `json:"pageCount"`
	UpdatedAt *string `json:"updatedAt"`
	CreatedAt *string `json:"createdAt"`
}

type DeckSaveResult struct {
	ID        string  `json:"id"`
	Title     string  `json:"title"`
	FolderID  *string `json:"folderId"`
	PageCount int     `json:"pageCount"`
	UpdatedAt *string `json:"updatedAt"`
	CreatedAt *string `json:"createdAt"`
	DraftID   string  `json:"draftId,omitempty"`
}

type DeckFolder struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

func (s *SongStore) createDeckSchema() error {
	query := `
	CREATE TABLE IF NOT EXISTS deck_folders (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		sort_order INTEGER NOT NULL DEFAULT 0,
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL
	);

	CREATE TABLE IF NOT EXISTS decks (
		id TEXT PRIMARY KEY,
		draft_id TEXT,
		title TEXT NOT NULL,
		folder_id TEXT,
		page_count INTEGER NOT NULL DEFAULT 0,
		deck_json TEXT NOT NULL,
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL
	);
	CREATE INDEX IF NOT EXISTS decks_draft_id ON decks(draft_id);
	CREATE INDEX IF NOT EXISTS decks_folder_id ON decks(folder_id);

	CREATE VIRTUAL TABLE IF NOT EXISTS deck_fts USING fts5(
		deck_id UNINDEXED,
		title,
		body_text,
		tokenize = 'unicode61'
	);

	CREATE TABLE IF NOT EXISTS deck_meta (
		key TEXT PRIMARY KEY,
		value TEXT NOT NULL
	);
	`
	if _, err := s.db.Exec(query); err != nil {
		return fmt.Errorf("deck schema creation failed: %w", err)
	}
	return s.refreshDeckIndex()
}

// Rebuild once for databases populated by the old block.segments extractor.
// Publish the index and its version in the same transaction.
func (s *SongStore) refreshDeckIndex() error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	const version = "2"
	var current string
	err = tx.QueryRow(`SELECT value FROM deck_meta WHERE key='deck_fts_version'`).Scan(&current)
	if err == nil && current == version {
		return nil
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if _, err = tx.Exec(`DELETE FROM deck_fts`); err != nil {
		return err
	}
	rows, err := tx.Query(`SELECT id,title,deck_json FROM decks`)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var id, title, raw string
		if err := rows.Scan(&id, &title, &raw); err != nil {
			return err
		}
		var deck map[string]any
		if err := json.Unmarshal([]byte(raw), &deck); err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT INTO deck_fts (deck_id,title,body_text) VALUES (?,?,?)`, id, title, extractDeckBodyText(deck)); err != nil {
			return err
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if _, err := tx.Exec(`INSERT OR REPLACE INTO deck_meta (key,value) VALUES ('deck_fts_version',?)`, version); err != nil {
		return err
	}
	return tx.Commit()
}

func randomHexBytes(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func newDeckID() string {
	return "deck_" + randomHexBytes(16)
}

func newDeckFolderID() string {
	return "folder_" + randomHexBytes(6)
}

func nowDeckTimestamp() string {
	return time.Now().UTC().Format(deckTimestampLayout)
}

func normalizeDeckPageSequence(deck map[string]any) []string {
	var pages []any
	if raw, ok := deck["pages"].([]any); ok {
		pages = raw
	}
	pageIDs := make([]string, 0, len(pages))
	validIDs := make(map[string]struct{}, len(pages))
	for _, entry := range pages {
		m, ok := entry.(map[string]any)
		if !ok {
			continue
		}
		id, ok := m["id"].(string)
		if !ok || id == "" {
			continue
		}
		pageIDs = append(pageIDs, id)
		validIDs[id] = struct{}{}
	}
	source := pageIDs
	if rawSeq, ok := deck["pageSequence"].([]any); ok {
		seq := make([]string, 0, len(rawSeq))
		for _, item := range rawSeq {
			if item == nil {
				continue
			}
			id := fmt.Sprint(item)
			if id != "" {
				seq = append(seq, id)
			}
		}
		source = seq
	}
	seen := make(map[string]struct{}, len(pageIDs))
	out := make([]string, 0, len(pageIDs))
	for _, id := range source {
		if _, ok := validIDs[id]; !ok {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	for _, id := range pageIDs {
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	return out
}

func deckTitleOf(deck map[string]any) string {
	if t, ok := deck["title"].(string); ok && t != "" {
		return t
	}
	return "Untitled Deck"
}

func deckFolderIDOf(deck map[string]any) *string {
	if f, ok := deck["folderId"].(string); ok && f != "" {
		v := f
		return &v
	}
	return nil
}

func deckStringField(deck map[string]any, key string) *string {
	if v, ok := deck[key].(string); ok && v != "" {
		out := v
		return &out
	}
	return nil
}

func extractDeckBodyText(deck map[string]any) string {
	rawPages, ok := deck["pages"].([]any)
	if !ok {
		return ""
	}
	var parts []string
	for _, rawPage := range rawPages {
		page, ok := rawPage.(map[string]any)
		if !ok {
			continue
		}
		rawObjects, ok := page["objects"].([]any)
		if !ok {
			continue
		}
		for _, rawObj := range rawObjects {
			obj, ok := rawObj.(map[string]any)
			if !ok {
				continue
			}
			if hidden, _ := obj["hidden"].(bool); hidden {
				continue
			}
			if kind, _ := obj["kind"].(string); kind != "text" {
				continue
			}
			if text, ok := obj["text"].(string); ok && strings.TrimSpace(text) != "" {
				parts = append(parts, text)
			}
			if blocks, ok := obj["blocks"].([]any); ok {
				for _, rawBlock := range blocks {
					block, ok := rawBlock.(map[string]any)
					if !ok {
						continue
					}
					if text, ok := block["text"].(string); ok && strings.TrimSpace(text) != "" {
						parts = append(parts, text)
					}
					primary, _ := block["primary"].(map[string]any)
					segments, ok := primary["segments"].([]any)
					if !ok {
						segments, _ = block["segments"].([]any)
					}
					// Adjacent styled runs can split a single searchable word.
					var line strings.Builder
					for _, rawSeg := range segments {
						seg, _ := rawSeg.(map[string]any)
						text, _ := seg["text"].(string)
						line.WriteString(text)
					}
					if line.Len() > 0 {
						parts = append(parts, line.String())
					}
				}
			}
		}
	}
	return strings.Join(parts, "\n")
}

func deckFTSQuery(raw string) string {
	tokens := strings.Fields(strings.ToLower(raw))
	var terms []string
	for _, tok := range tokens {
		var b strings.Builder
		for _, r := range tok {
			if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r >= 0x80 {
				b.WriteRune(r)
			}
		}
		if cleaned := b.String(); cleaned != "" {
			terms = append(terms, `"`+cleaned+`"*`)
		}
	}
	return strings.Join(terms, " AND ")
}

func escapeLikePattern(raw string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return "%" + r.Replace(strings.ToLower(raw)) + "%"
}

func copyDeckMap(src map[string]any) map[string]any {
	raw, _ := json.Marshal(src)
	var dst map[string]any
	_ = json.Unmarshal(raw, &dst)
	return dst
}

func upsertDeckTx(tx *sql.Tx, deck map[string]any, id, draftID string) (*DeckSaveResult, error) {
	delete(deck, "_draftId")
	deck["id"] = id
	if schema, _ := deck["schema"].(string); schema == "" {
		deck["schema"] = slideDeckSchemaVersion
	}
	seq := normalizeDeckPageSequence(deck)
	deck["pageSequence"] = seq
	pageCount := len(seq)
	title := deckTitleOf(deck)
	folderID := deckFolderIDOf(deck)
	updatedAt := deckStringField(deck, "updatedAt")
	createdAt := deckStringField(deck, "createdAt")
	if updatedAt == nil {
		ts := nowDeckTimestamp()
		updatedAt = &ts
		deck["updatedAt"] = ts
	}
	if createdAt == nil {
		ts := *updatedAt
		createdAt = &ts
		deck["createdAt"] = ts
	}
	rawJSON, err := json.Marshal(deck)
	if err != nil {
		return nil, err
	}

	var draftArg any
	if draftID != "" {
		draftArg = draftID
	}
	var folderArg any
	if folderID != nil {
		folderArg = *folderID
	}
	if _, err := tx.Exec(`
		INSERT INTO decks (id, draft_id, title, folder_id, page_count, deck_json, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			draft_id = excluded.draft_id,
			title = excluded.title,
			folder_id = excluded.folder_id,
			page_count = excluded.page_count,
			deck_json = excluded.deck_json,
			created_at = excluded.created_at,
			updated_at = excluded.updated_at
	`, id, draftArg, title, folderArg, pageCount, string(rawJSON), *createdAt, *updatedAt); err != nil {
		return nil, err
	}
	if _, err := tx.Exec(`DELETE FROM deck_fts WHERE deck_id = ?`, id); err != nil {
		return nil, err
	}
	if _, err := tx.Exec(`INSERT INTO deck_fts (deck_id, title, body_text) VALUES (?, ?, ?)`, id, title, extractDeckBodyText(deck)); err != nil {
		return nil, err
	}
	return &DeckSaveResult{
		ID:        id,
		Title:     title,
		FolderID:  folderID,
		PageCount: pageCount,
		UpdatedAt: updatedAt,
		CreatedAt: createdAt,
		DraftID:   draftID,
	}, nil
}

// MigrateLegacyDecksDir performs a one-time import of loose `*.ems-slide.json`
// files and `.folders.json` from `<userData>/decks/` into SQLite.
func (s *SongStore) MigrateLegacyDecksDir(decksDir string) error {
	if strings.TrimSpace(decksDir) == "" {
		return nil
	}
	var migrated string
	err := s.db.QueryRow(`SELECT value FROM deck_meta WHERE key = ?`, deckMetaMigratedKey).Scan(&migrated)
	if err == nil && migrated == "1" {
		return nil
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}

	// Partial imports retain just the pending names. Rescanning successful
	// files would resurrect decks or folders the operator has since deleted.
	pending := make(map[string]bool)
	if migrated != "" {
		if err := json.Unmarshal([]byte(migrated), &pending); err != nil {
			return err
		}
	} else {
		entries, err := os.ReadDir(decksDir)
		if err != nil && !os.IsNotExist(err) {
			return err
		}
		for _, entry := range entries {
			if entry.Type().IsRegular() && (entry.Name() == ".folders.json" || strings.HasSuffix(entry.Name(), deckFileSuffix)) {
				pending[entry.Name()] = true
			}
		}
	}

	var folders []DeckFolder
	var corruptFolders string
	if pending[".folders.json"] {
		foldersFile := filepath.Join(decksDir, ".folders.json")
		if rawFolders, err := readLegacyFile(foldersFile); err == nil {
			var parsed struct {
				Folders []DeckFolder `json:"folders"`
			}
			if jsonErr := json.Unmarshal(rawFolders, &parsed); jsonErr != nil || parsed.Folders == nil {
				corruptFolders = foldersFile
			} else {
				folders = parsed.Folders
				delete(pending, ".folders.json")
			}
		} else {
			fmt.Fprintf(os.Stderr, "songs-rpc: cannot read slide folders: %v\n", err)
		}
	}

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	now := nowDeckTimestamp()
	for i, f := range folders {
		if strings.TrimSpace(f.ID) == "" || strings.TrimSpace(f.Name) == "" {
			continue
		}
		if _, err := tx.Exec(`
			INSERT OR IGNORE INTO deck_folders (id, name, sort_order, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?)
		`, f.ID, strings.TrimSpace(f.Name), i, now, now); err != nil {
			return err
		}
	}

	names := make([]string, 0, len(pending))
	for name := range pending {
		if filepath.Base(name) == name && strings.HasSuffix(name, deckFileSuffix) {
			names = append(names, name)
		}
	}
	sort.Strings(names)
	for _, name := range names {
		raw, err := readLegacyFile(filepath.Join(decksDir, name))
		if err != nil {
			fmt.Fprintf(os.Stderr, "songs-rpc: cannot read deck %s: %v\n", name, err)
			continue
		}
		var deck map[string]any
		if err := json.Unmarshal(raw, &deck); err != nil || deck == nil {
			fmt.Fprintf(os.Stderr, "songs-rpc: corrupt deck %s\n", name)
			continue
		}
		id, _ := deck["id"].(string)
		if strings.TrimSpace(id) == "" {
			fmt.Fprintf(os.Stderr, "songs-rpc: missing deck ID in %s\n", name)
			continue
		}
		var existing int
		err = tx.QueryRow(`SELECT 1 FROM decks WHERE id = ?`, id).Scan(&existing)
		if errors.Is(err, sql.ErrNoRows) {
			draftID, _ := deck["_draftId"].(string)
			if _, err := upsertDeckTx(tx, deck, id, draftID); err != nil {
				return err
			}
		} else if err != nil {
			return err
		}
		delete(pending, name)
	}

	state := "1"
	if len(pending) != 0 {
		raw, err := json.Marshal(pending)
		if err != nil {
			return err
		}
		state = string(raw)
	}
	if _, err := tx.Exec(`INSERT OR REPLACE INTO deck_meta (key,value) VALUES (?,?)`, deckMetaMigratedKey, state); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	// Save the retry marker before moving corrupt metadata out of the way.
	if corruptFolders != "" {
		backupPath := fmt.Sprintf("%s.corrupt-%d-%s", corruptFolders, time.Now().UnixMilli(), randomHexBytes(6))
		if err := os.Rename(corruptFolders, backupPath); err != nil {
			return err
		}
		fmt.Fprintf(os.Stderr, "songs-rpc: preserved corrupt slide folder metadata at %s\n", backupPath)
	}
	if len(pending) != 0 {
		names = names[:0]
		for name := range pending {
			names = append(names, name)
		}
		sort.Strings(names)
		return fmt.Errorf("could not import %d legacy slide file(s). Check %s in %s and restart to retry", len(pending), strings.Join(names[:min(len(names), 3)], ", "), decksDir)
	}
	return nil
}

func readLegacyFile(name string) ([]byte, error) {
	info, err := os.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("not a regular file: %s", name)
	}
	f, err := os.OpenFile(name, os.O_RDONLY|legacyOpenFlags, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	current, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !current.Mode().IsRegular() || !os.SameFile(info, current) {
		return nil, fmt.Errorf("slide file changed while opening: %s", name)
	}
	return io.ReadAll(f)
}

func (s *SongStore) ListDecks(opts DeckListOptions) ([]DeckSummary, error) {
	conditions := []string{}
	args := []any{}

	if opts.FolderID != nil {
		if *opts.FolderID == "" {
			conditions = append(conditions, `(d.folder_id IS NULL OR d.folder_id = '')`)
		} else {
			conditions = append(conditions, `d.folder_id = ?`)
			args = append(args, *opts.FolderID)
		}
	}

	search := strings.TrimSpace(opts.Search)
	if search != "" {
		likePattern := escapeLikePattern(search)
		ftsExpr := deckFTSQuery(search)
		if ftsExpr != "" {
			conditions = append(conditions, `(LOWER(d.title) LIKE ? ESCAPE '\' OR d.id IN (SELECT deck_id FROM deck_fts WHERE deck_fts MATCH ?))`)
			args = append(args, likePattern, ftsExpr)
		} else {
			conditions = append(conditions, `LOWER(d.title) LIKE ? ESCAPE '\'`)
			args = append(args, likePattern)
		}
	}

	query := `SELECT d.id, d.title, d.folder_id, d.page_count, d.updated_at, d.created_at FROM decks d`
	if len(conditions) > 0 {
		query += ` WHERE ` + strings.Join(conditions, ` AND `)
	}
	rows, err := s.db.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]DeckSummary, 0)
	for rows.Next() {
		var item DeckSummary
		var folderID, updatedAt, createdAt sql.NullString
		if err := rows.Scan(&item.ID, &item.Title, &folderID, &item.PageCount, &updatedAt, &createdAt); err != nil {
			return nil, err
		}
		if folderID.Valid && folderID.String != "" {
			v := folderID.String
			item.FolderID = &v
		}
		if updatedAt.Valid && updatedAt.String != "" {
			v := updatedAt.String
			item.UpdatedAt = &v
		}
		if createdAt.Valid && createdAt.String != "" {
			v := createdAt.String
			item.CreatedAt = &v
		}
		out = append(out, item)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	sort.Slice(out, func(i, j int) bool {
		li := strings.ToLower(out[i].Title)
		lj := strings.ToLower(out[j].Title)
		if li != lj {
			return li < lj
		}
		return out[i].Title < out[j].Title
	})
	return out, nil
}

func (s *SongStore) GetDeck(id string) (map[string]any, error) {
	if strings.TrimSpace(id) == "" {
		return nil, nil
	}
	var raw string
	err := s.db.QueryRow(`SELECT deck_json FROM decks WHERE id = ?`, id).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var deck map[string]any
	if err := json.Unmarshal([]byte(raw), &deck); err != nil {
		return nil, err
	}
	delete(deck, "_draftId")
	return deck, nil
}

func (s *SongStore) SaveDeck(raw map[string]any) (*DeckSaveResult, error) {
	if raw == nil {
		return nil, fmt.Errorf("invalid deck")
	}
	if schema, ok := raw["schema"].(string); ok && schema != "" && schema != slideDeckSchemaVersion {
		return nil, fmt.Errorf("unsupported deck schema: %s", schema)
	}
	deck := copyDeckMap(raw)
	requestedID, _ := deck["id"].(string)

	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	var existingID string
	var existingDraft sql.NullString
	if requestedID != "" {
		err = tx.QueryRow(`SELECT id, draft_id FROM decks WHERE id = ?`, requestedID).Scan(&existingID, &existingDraft)
		if errors.Is(err, sql.ErrNoRows) {
			err = tx.QueryRow(`SELECT id, draft_id FROM decks WHERE draft_id = ? LIMIT 1`, requestedID).Scan(&existingID, &existingDraft)
		}
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return nil, err
		}
	}

	id := existingID
	draftID := ""
	if id != "" {
		if existingDraft.Valid {
			draftID = existingDraft.String
		}
	} else {
		id = newDeckID()
		draftID = requestedID
	}

	ts := nowDeckTimestamp()
	deck["updatedAt"] = ts
	if deckStringField(deck, "createdAt") == nil {
		deck["createdAt"] = ts
	}

	res, err := upsertDeckTx(tx, deck, id, draftID)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return res, nil
}

func (s *SongStore) DeleteDeck(id string) (bool, error) {
	if strings.TrimSpace(id) == "" {
		return false, nil
	}
	tx, err := s.db.Begin()
	if err != nil {
		return false, err
	}
	defer tx.Rollback()

	res, err := tx.Exec(`DELETE FROM decks WHERE id = ?`, id)
	if err != nil {
		return false, err
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return false, err
	}
	if affected == 0 {
		return false, nil
	}
	if _, err := tx.Exec(`DELETE FROM deck_fts WHERE deck_id = ?`, id); err != nil {
		return false, err
	}
	if err := tx.Commit(); err != nil {
		return false, err
	}
	return true, nil
}

func (s *SongStore) DuplicateDeck(id string, title string) (map[string]any, error) {
	src, err := s.GetDeck(id)
	if err != nil || src == nil {
		return nil, err
	}
	dup := copyDeckMap(src)
	delete(dup, "id")
	delete(dup, "_draftId")
	if strings.TrimSpace(title) != "" {
		dup["title"] = title
	} else {
		dup["title"] = deckTitleOf(src) + " (Copy)"
	}
	now := nowDeckTimestamp()
	dup["createdAt"] = now
	dup["updatedAt"] = now
	saved, err := s.SaveDeck(dup)
	if err != nil {
		return nil, err
	}
	return s.GetDeck(saved.ID)
}

func (s *SongStore) ListDeckFolders() ([]DeckFolder, error) {
	rows, err := s.db.Query(`SELECT id, name FROM deck_folders ORDER BY sort_order ASC, rowid ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]DeckFolder, 0)
	for rows.Next() {
		var f DeckFolder
		if err := rows.Scan(&f.ID, &f.Name); err != nil {
			return nil, err
		}
		out = append(out, f)
	}
	return out, rows.Err()
}

func (s *SongStore) CreateDeckFolder(name string) (*DeckFolder, error) {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return nil, fmt.Errorf("Folder name required")
	}
	var existing DeckFolder
	err := s.db.QueryRow(`SELECT id, name FROM deck_folders WHERE name = ? LIMIT 1`, trimmed).Scan(&existing.ID, &existing.Name)
	if err == nil {
		return &existing, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	var maxSort int
	_ = s.db.QueryRow(`SELECT COALESCE(MAX(sort_order), -1) FROM deck_folders`).Scan(&maxSort)
	now := nowDeckTimestamp()
	f := &DeckFolder{ID: newDeckFolderID(), Name: trimmed}
	if _, err := s.db.Exec(`
		INSERT INTO deck_folders (id, name, sort_order, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?)
	`, f.ID, f.Name, maxSort+1, now, now); err != nil {
		return nil, err
	}
	return f, nil
}

func (s *SongStore) RenameDeckFolder(id, name string) (*DeckFolder, error) {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return nil, fmt.Errorf("Folder name required")
	}
	res, err := s.db.Exec(`UPDATE deck_folders SET name = ?, updated_at = ? WHERE id = ?`, trimmed, nowDeckTimestamp(), id)
	if err != nil {
		return nil, err
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return nil, err
	}
	if affected == 0 {
		return nil, nil
	}
	return &DeckFolder{ID: id, Name: trimmed}, nil
}

func (s *SongStore) DeleteDeckFolder(id string) (bool, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return false, err
	}
	defer tx.Rollback()

	var exists int
	if err := tx.QueryRow(`SELECT 1 FROM deck_folders WHERE id = ?`, id).Scan(&exists); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return false, nil
		}
		return false, err
	}

	rows, err := tx.Query(`SELECT id, draft_id, deck_json FROM decks WHERE folder_id = ?`, id)
	if err != nil {
		return false, err
	}
	type affectedDeck struct {
		id      string
		draftID string
		rawJSON string
	}
	var affected []affectedDeck
	for rows.Next() {
		var row affectedDeck
		var draft sql.NullString
		if err := rows.Scan(&row.id, &draft, &row.rawJSON); err != nil {
			_ = rows.Close()
			return false, err
		}
		if draft.Valid {
			row.draftID = draft.String
		}
		affected = append(affected, row)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return false, err
	}
	_ = rows.Close()

	ts := nowDeckTimestamp()
	for _, row := range affected {
		var deck map[string]any
		if err := json.Unmarshal([]byte(row.rawJSON), &deck); err != nil {
			return false, err
		}
		deck["folderId"] = nil
		deck["updatedAt"] = ts
		if _, err := upsertDeckTx(tx, deck, row.id, row.draftID); err != nil {
			return false, err
		}
	}

	if _, err := tx.Exec(`DELETE FROM deck_folders WHERE id = ?`, id); err != nil {
		return false, err
	}
	if err := tx.Commit(); err != nil {
		return false, err
	}
	return true, nil
}

func (s *SongStore) MoveDeckToFolder(deckID string, folderID *string) (*DeckSaveResult, error) {
	if strings.TrimSpace(deckID) == "" {
		return nil, nil
	}
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	var rawJSON string
	var draft sql.NullString
	if err := tx.QueryRow(`SELECT draft_id, deck_json FROM decks WHERE id = ?`, deckID).Scan(&draft, &rawJSON); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, nil
		}
		return nil, err
	}
	var deck map[string]any
	if err := json.Unmarshal([]byte(rawJSON), &deck); err != nil {
		return nil, err
	}
	if folderID != nil && *folderID != "" {
		deck["folderId"] = *folderID
	} else {
		deck["folderId"] = nil
	}
	deck["updatedAt"] = nowDeckTimestamp()
	draftID := ""
	if draft.Valid {
		draftID = draft.String
	}
	res, err := upsertDeckTx(tx, deck, deckID, draftID)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return res, nil
}

func IsGeneratedDeckID(id string) bool {
	return generatedDeckIDRe.MatchString(id)
}
