package songstore

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"fmt"
	"log"
	"maps"
	"slices"
	"sync"
	"sync/atomic"

	"emsmediasystem/songs-rpc/internal/songimport"
)

type EWPageRequest struct {
	Path     string           `json:"path"`
	After    *int64           `json:"after,string"`
	Selected map[int64]string `json:"selected"`
	FolderID *string          `json:"folderId"`
}
type EWPageResult struct {
	Rows     []songimport.EWRow `json:"rows,omitempty"`
	Imported []string           `json:"imported,omitempty"`
	Failed   []ImportFailure    `json:"failed,omitempty"`
	Skipped  int                `json:"skipped,omitempty"`
}

func (s *SongStore) EWPage(p EWPageRequest, commit bool) (EWPageResult, error) {
	var result EWPageResult
	var selectedIDs []int64
	if commit {
		if len(p.Selected) == 0 {
			return result, nil
		}
		selectedIDs = slices.Collect(maps.Keys(p.Selected))
		p.Selected = maps.Clone(p.Selected)
		s.ewImportMu.Lock()
		defer s.ewImportMu.Unlock()
	}
	err := songimport.VisitEWPage(context.Background(), p.Path, p.After, selectedIDs, func(row songimport.EWRow) {
		if !commit {
			if row.Error == "" {
				action, _, err := ewImportAction(s.db, &row)
				if err != nil {
					row.Error = err.Error()
				} else {
					row.Action = action
					row.Fingerprint = ewPreviewToken(row, action)
				}
			}
			row.Document = nil
			row.OriginalRTF = nil
			result.Rows = append(result.Rows, row)
			return
		}
		expected, ok := p.Selected[row.RowID]
		if !ok {
			return
		}
		delete(p.Selected, row.RowID)
		var id string
		var err error
		if row.Error != "" {
			err = fmt.Errorf("%s", row.Error)
		} else {
			id, err = s.saveEWRow(row, p.FolderID, nil, expected)
		}
		if err != nil {
			result.Failed = append(result.Failed, ImportFailure{Path: row.Title, Error: err.Error()})
		} else if id == "" {
			result.Skipped++
		} else {
			result.Imported = append(result.Imported, id)
		}
	})
	if !commit {
		return result, err
	}
	message := "source row disappeared since preview"
	if err != nil {
		message = err.Error()
	}
	for id := range p.Selected {
		result.Failed = append(result.Failed, ImportFailure{Path: fmt.Sprintf("EasyWorship row %d", id), Error: message})
	}

	return result, nil
}

type ewBaseline struct {
	Fingerprint   string `json:"easyWorshipFingerprint"`
	Content       string `json:"contentHash"`
	ParserVersion int    `json:"parserVersion,omitempty"`
}

type ewStoredBaseline struct {
	ewBaseline
	// Preserve undecoded RTF bytes for a future conversion with more
	// layout support. Only the canonical lyric blocks enter search.
	RTF []byte `json:"rtfBase64"`
}

func ewContentHash(doc map[string]any) string {
	copy := cloneDocument(doc)
	delete(copy, "folderId")
	raw, _ := json.Marshal(copy)
	return fmt.Sprintf("%x", sha256.Sum256(raw))
}

// Bind the review to the resolved library, source content, and intended write.
func ewPreviewToken(row songimport.EWRow, action string) string {
	return fmt.Sprintf("%x", sha256.Sum256([]byte(documentString(row.Document, "id")+"\x00"+row.Fingerprint+"\x00"+action)))
}
func (s *SongStore) saveEWRow(row songimport.EWRow, folder *string, source *ewVirtualFolder, expected string) (string, error) {
	id := documentString(row.Document, "id")
	tx, err := s.db.Begin()
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	action, existingFolder, err := ewImportAction(tx, &row)
	if err != nil {
		return "", err
	}
	if source == nil && expected != ewPreviewToken(row, action) {
		// A committed request may be retried. Only an identical source that
		// has already landed is safe to acknowledge under its old action.
		if action == "Unchanged" && (expected == ewPreviewToken(row, "New") || expected == ewPreviewToken(row, "Update")) {
			return "", nil
		}
		return "", fmt.Errorf("source or destination changed since preview")
	}
	if source != nil {
		// Keep the source membership after a local deletion. A future
		// automatic scan can distinguish a deletion from a new source song.
		insertSQL := "INSERT OR IGNORE INTO " + source.table + "(song_id) VALUES (?)"
		args := []any{id}
		if source.table == installedEWTable {
			insertSQL = "INSERT OR IGNORE INTO " + installedEWTable + "(song_id, source_label) VALUES (?,?)"
			args = []any{id, source.label}
		}
		result, err := tx.Exec(insertSQL, args...)
		if err != nil {
			return "", err
		}
		added, err := result.RowsAffected()
		if err != nil {
			return "", err
		}
		if added == 0 && source.table == installedEWTable {
			// Membership predates version labels or the song now comes from a
			// different library; keep the virtual folder matching its source.
			if _, err := tx.Exec("UPDATE "+installedEWTable+" SET source_label=? WHERE song_id=? AND source_label<>?", source.label, id, source.label); err != nil {
				return "", err
			}
		}
		if action == "New" && added == 0 {
			return "", nil
		}
	}
	if action == "Unchanged" {
		return "", tx.Commit()
	}
	doc, err := normalizeCanonicalSongDocument(row.Document)
	if err != nil {
		return "", err
	}
	if action == "Update" {
		folder = existingFolder
	}
	if action == "New" && folder != nil {
		var exists bool
		if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM song_folders WHERE id=?)", *folder).Scan(&exists); err != nil {
			return "", err
		}
		if !exists {
			return "", fmt.Errorf("destination folder no longer exists")
		}
	}
	doc["folderId"] = folder
	baseline, _ := json.Marshal(ewStoredBaseline{
		ewBaseline: ewBaseline{
			Fingerprint:   row.Fingerprint,
			Content:       ewContentHash(doc),
			ParserVersion: songimport.EWParserVersion,
		},
		RTF: row.OriginalRTF,
	})
	if err = s.saveSongDocumentTx(tx, doc, string(baseline)); err != nil {
		return "", err
	}
	if err = tx.Commit(); err != nil {
		return "", err
	}
	s.wakeIndexer()
	return id, nil
}

// reparseUntouchedEWSongs upgrades already-imported EasyWorship songs from
// their stored RTF baseline whenever EWParserVersion advances, skipping any
// song that has been edited locally in EMS.
func (s *SongStore) reparseUntouchedEWSongs() error {
	rows, err := s.db.Query(`
		SELECT id, canonical_json, original_import_json, folder_id
		FROM songs
		WHERE canonical_json IS NOT NULL AND canonical_json != ''
		  AND original_import_json IS NOT NULL AND original_import_json != ''
	`)
	if err != nil {
		return err
	}
	type upgradeCandidate struct {
		id       string
		existing map[string]any
		stored   ewStoredBaseline
		folderID *string
	}
	var candidates []upgradeCandidate
	for rows.Next() {
		var id, canonicalRaw, originalRaw string
		var folder sql.NullString
		if err := rows.Scan(&id, &canonicalRaw, &originalRaw, &folder); err != nil {
			rows.Close()
			return err
		}
		var stored ewStoredBaseline
		if json.Unmarshal([]byte(originalRaw), &stored) != nil || stored.Fingerprint == "" || stored.Content == "" || stored.ParserVersion >= songimport.EWParserVersion || len(stored.RTF) == 0 {
			continue
		}
		var existing map[string]any
		if json.Unmarshal([]byte(canonicalRaw), &existing) != nil || ewContentHash(existing) != stored.Content {
			continue
		}
		candidates = append(candidates, upgradeCandidate{
			id:       id,
			existing: existing,
			stored:   stored,
			folderID: scanNullableString(folder),
		})
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	if err := rows.Close(); err != nil {
		return err
	}
	if len(candidates) == 0 {
		return nil
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, cand := range candidates {
		reparsed, err := songimport.ReparseEWDocument(cand.existing, cand.stored.RTF)
		if err != nil {
			continue
		}
		doc, err := normalizeCanonicalSongDocument(reparsed)
		if err != nil {
			continue
		}
		doc["id"] = cand.id
		if cand.folderID != nil {
			doc["folderId"] = *cand.folderID
		} else {
			doc["folderId"] = nil
		}
		cand.stored.Content = ewContentHash(doc)
		cand.stored.ParserVersion = songimport.EWParserVersion
		baseline, err := json.Marshal(cand.stored)
		if err != nil {
			return err
		}
		if err := s.saveSongDocumentTx(tx, doc, string(baseline)); err != nil {
			return err
		}
	}
	return tx.Commit()
}

type ewQueryer interface{ QueryRow(string, ...any) *sql.Row }

// Reuse the same decision in preview and inside the commit transaction.
func ewImportAction(db ewQueryer, row *songimport.EWRow) (string, *string, error) {
	var canonical, original string
	var existingFolder sql.NullString
	err := db.QueryRow("SELECT canonical_json,COALESCE(original_import_json,''),folder_id FROM songs WHERE id=?", documentString(row.Document, "id")).Scan(&canonical, &original, &existingFolder)
	if err == sql.ErrNoRows {
		return "New", nil, nil
	} else if err != nil {
		return "", nil, err
	}
	var base ewBaseline
	var existing map[string]any
	if json.Unmarshal([]byte(original), &base) != nil || base.Content == "" {
		return "", nil, fmt.Errorf("existing EMS song has no import baseline")
	}
	if base.Fingerprint == row.Fingerprint {
		return "Unchanged", nil, nil
	}
	if json.Unmarshal([]byte(canonical), &existing) != nil || ewContentHash(existing) != base.Content {
		return "", nil, fmt.Errorf("source and EMS song have both changed; local edits preserved")
	}
	uid := genericEWMetadata(row.Document)["song_item_uid"]
	if uid == nil || fmt.Sprint(uid) == "" {
		return "", nil, fmt.Errorf("changed source row has no stable item UID; existing song preserved")
	}
	return "Update", scanNullableString(existingFolder), nil
}
func genericEWMetadata(doc map[string]any) map[string]any {
	meta, _ := doc["metadata"].(map[string]any)
	extra, _ := meta["extra"].(map[string]any)
	ew, _ := extra["easyworship"].(map[string]any)
	return ew
}

const installedEWFolderID = "__installed_easyworship__"
const installedEWFolderPrefix = installedEWFolderID + ":"
const installedEWTable = "installed_ew_songs"

type ewVirtualFolder struct{ id, name, table, label string }

var ewDemoFolder = ewVirtualFolder{"__easyworship_demo__", "EasyWorship Demo Songs", "ew_demo_songs", ""}

func installedEWFolderIDForLabel(label string) string {
	if label == "" {
		return installedEWFolderID
	}
	return installedEWFolderPrefix + label
}

func installedEWFolderNameForLabel(label string) string {
	if label == "" {
		return "EasyWorship Songs"
	}
	return label + " Imported Songs"
}

func installedEWSource(label string) ewVirtualFolder {
	return ewVirtualFolder{installedEWFolderIDForLabel(label), installedEWFolderNameForLabel(label), installedEWTable, label}
}

// ImportInstalledEW syncs the given libraries, importing them in parallel.
// Each committed row is immediately searchable. Database writes serialize on
// the store's single connection, so the win is overlapping source reads and
// RTF parsing across libraries. Reports whether any song was added or updated
// and which libraries failed and should be retried.
func (s *SongStore) ImportInstalledEW(ctx context.Context, paths []string) (bool, []string) {
	var changed atomic.Bool
	var mu sync.Mutex
	var failed []string
	var wg sync.WaitGroup
	for _, path := range paths {
		if ctx.Err() != nil {
			break
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			libraryChanged, err := s.importInstalledEWLibrary(ctx, path)
			if libraryChanged {
				changed.Store(true)
			}
			if err != nil {
				mu.Lock()
				failed = append(failed, path)
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	return changed.Load(), failed
}

func (s *SongStore) importInstalledEWLibrary(ctx context.Context, path string) (bool, error) {
	var source *ewVirtualFolder
	if songimport.IsEWDemoPack(path) {
		source = &ewDemoFolder
	} else {
		installed := installedEWSource(songimport.LibraryProfileLabel(path))
		source = &installed
	}
	changed := false
	var rowFailure error
	var after *int64
	importRow := func(row songimport.EWRow) {
		after = &row.RowID
		if row.Error != "" {
			log.Printf("EasyWorship %s row %d: %s", path, row.RowID, row.Error)
			if rowFailure == nil {
				rowFailure = fmt.Errorf("EasyWorship row %d: %s", row.RowID, row.Error)
			}
			return
		}
		id, err := s.saveEWRow(row, nil, source, "")
		if err != nil {
			log.Printf("EasyWorship %s row %d: %v", path, row.RowID, err)
			if rowFailure == nil {
				rowFailure = fmt.Errorf("EasyWorship row %d: %w", row.RowID, err)
			}
			return
		}
		if id != "" {
			changed = true
		}
	}
	var err error
	if source == &ewDemoFolder {
		err = songimport.VisitEWLibrary(ctx, path, importRow)
	} else {
		for ctx.Err() == nil {
			before := after
			s.ewImportMu.Lock()
			err = songimport.VisitEWPage(ctx, path, after, nil, importRow)
			s.ewImportMu.Unlock()
			if err != nil || before == after {
				break
			}
		}
	}
	if err != nil && ctx.Err() == nil {
		log.Printf("EasyWorship library %s: %v", path, err)
	}
	if ctx.Err() != nil {
		err = ctx.Err()
	}
	if err == nil {
		err = rowFailure
	}
	return changed, err
}
