package songstore

import (
	"archive/zip"
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestEasyWorshipLibraryImport(t *testing.T) {
	dir := t.TempDir()
	open := func(name string) *sql.DB {
		db, e := sql.Open("sqlite", filepath.Join(dir, name))
		if e != nil {
			t.Fatal(e)
		}
		t.Cleanup(func() { db.Close() })
		return db
	}
	exec := func(db *sql.DB, q string, args ...any) {
		t.Helper()
		if _, e := db.Exec(q, args...); e != nil {
			t.Fatal(e)
		}
	}
	src := open("Songs.db")
	exec(src, "CREATE TABLE song(title TEXT,song_item_uid TEXT)")
	exec(src, "INSERT INTO song VALUES ('Same','one'),('Same','two'),('Missing','three')")
	words := open("SongWords.db")
	exec(words, "CREATE TABLE word(song_id INTEGER,words TEXT)")
	exec(words, "INSERT INTO word VALUES (1,?),(2,?)", `{\rtf1 First}`, `{\rtf1 Other}`)
	store, e := InitStore(filepath.Join(dir, "ems.db"))
	if e != nil {
		t.Fatal(e)
	}
	defer store.Close()
	p := EWPageRequest{Path: filepath.Join(dir, "Songs.db")}
	preview := func() {
		t.Helper()
		r, e := store.EWPage(p, false)
		if e != nil {
			t.Fatal(e)
		}
		if len(r.Rows) != 3 || r.Rows[2].Error == "" {
			t.Fatal(r)
		}
		p.Selected = map[int64]string{1: r.Rows[0].Fingerprint, 2: r.Rows[1].Fingerprint}
	}
	commit := func() EWPageResult {
		t.Helper()
		r, e := store.EWPage(p, true)
		if e != nil {
			t.Fatal(e)
		}
		return r
	}
	preview()
	r := commit()
	if len(r.Imported) != 2 || r.Imported[0] == r.Imported[1] {
		t.Fatal(r)
	}
	id := r.Imported[0]
	// Retry the original request, including its pre-import fingerprints.
	if r = commit(); r.Skipped != 2 || len(r.Failed) != 0 {
		t.Fatalf("retry lost selections: %+v", r)
	}
	preview()
	if r = commit(); r.Skipped != 2 {
		t.Fatal(r)
	}
	preview()
	exec(words, "UPDATE word SET words=? WHERE song_id=1", `{\rtf1 Changed}`)
	if r = commit(); len(r.Failed) != 1 {
		t.Fatal(r)
	}
	preview()
	if r = commit(); len(r.Imported) != 1 || r.Imported[0] != id {
		t.Fatal(r)
	}
	doc, e := store.GetSong(id)
	if e != nil {
		t.Fatal(e)
	}
	song := doc.(map[string]any)
	song["title"] = "Local edit"
	if e = store.SaveSongDocument(song, ""); e != nil {
		t.Fatal(e)
	}
	exec(words, "UPDATE word SET words=? WHERE song_id=1", `{\rtf1 Changed again}`)
	preview()
	if r = commit(); len(r.Failed) != 1 || r.Skipped != 1 {
		t.Fatal(r)
	}
	doc, e = store.GetSong(id)
	if e != nil || doc.(map[string]any)["title"] != "Local edit" {
		t.Fatal(doc, e)
	}
	preview()
	// An unchanged song deleted while the review dialog was open must stay deleted.
	second, err := store.Search(SearchOptions{Query: "Other", LexicalOnly: true})
	if err != nil || len(second) != 1 {
		t.Fatal(second, err)
	}
	if err = store.DeleteSong(second[0].ID); err != nil {
		t.Fatal(err)
	}
	p.Selected = map[int64]string{2: p.Selected[2]}
	if r = commit(); len(r.Failed) != 1 || len(r.Imported) != 0 {
		t.Fatalf("stale selection resurrected a deletion: %+v", r)
	}
	preview()
	p.Selected = map[int64]string{2: p.Selected[2]}
	// Row IDs, rather than the previous page's location, identify reviewed records.
	staleCursor := int64(99)
	p.After = &staleCursor
	missing := "deleted-folder"
	p.FolderID = &missing
	if r = commit(); len(r.Failed) != 1 || len(r.Imported) != 0 {
		t.Fatalf("imported into a missing folder: %+v", r)
	}
	p.FolderID = nil
	if r = commit(); len(r.Imported) != 1 || len(r.Failed) != 0 {
		t.Fatalf("could not commit selected ID: %+v", r)
	}

}

func TestInstalledEWVirtualFolder(t *testing.T) {
	dir := t.TempDir()
	for name, ddl := range map[string]string{
		"Songs.db":     "CREATE TABLE song(title,song_item_uid); INSERT INTO song VALUES ('Installed hymn','abc')",
		"SongWords.db": `CREATE TABLE word(song_id,words); INSERT INTO word VALUES (1,'{\rtf1 Sing}')`,
	} {
		db, err := sql.Open("sqlite", filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		_, err = db.Exec(ddl)
		db.Close()
		if err != nil {
			t.Fatal(err)
		}
	}
	s, err := InitStore(filepath.Join(dir, "ems.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	pack := filepath.Join(dir, "demo.v4.ewpck")
	file, err := os.Create(pack)
	if err != nil {
		t.Fatal(err)
	}
	writer := zip.NewWriter(file)
	for _, name := range []string{"Songs.db", "SongWords.db"} {
		data, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		entry, err := writer.Create("Data/" + name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = entry.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	if err = writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err = file.Close(); err != nil {
		t.Fatal(err)
	}
	sync := func() { s.ImportInstalledEW(t.Context(), []string{filepath.Join(dir, "Songs.db"), pack}) }
	sync()
	sync()
	folders, err := s.ListFolders()
	if err != nil || len(folders) != 2 || folders[1].Name != "EasyWorship Demo Songs" || !folders[1].Virtual || folders[1].SongCount != 1 || !folders[0].Virtual || folders[0].SongCount != 1 {
		t.Fatal(folders, err)
	}
	scope := folders[0].ID
	search := func(query string) []SearchResult {
		r, err := s.Search(SearchOptions{FolderID: &scope, Query: query, LexicalOnly: true})
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	hits := search("Installed")
	if len(hits) != 1 {
		t.Fatal(hits)
	}
	id := hits[0].ID
	folder, err := s.CreateFolder("Sunday")
	if err != nil {
		t.Fatal(err)
	}
	if err = s.MoveSongToFolder(id, &folder.ID); err != nil {
		t.Fatal(err)
	}
	sync()
	hits = search("")
	if len(hits) != 1 || hits[0].FolderID == nil || *hits[0].FolderID != folder.ID {
		t.Fatal(hits)
	}
	if err = s.DeleteSong(id); err != nil {
		t.Fatal(err)
	}
	sync()
	if hits = search(""); len(hits) != 0 {
		t.Fatal(hits)
	}
	scope = folders[1].ID
	if hits = search("Installed"); len(hits) != 1 || hits[0].ID == id {
		t.Fatal("profile deletion affected demo song", hits)
	}

}

func TestInstalledEWVersionFolders(t *testing.T) {
	dir := t.TempDir()
	makeLib := func(sub, title string) string {
		data := filepath.Join(dir, sub, "Databases", "Data")
		if err := os.MkdirAll(data, 0755); err != nil {
			t.Fatal(err)
		}
		for name, ddl := range map[string]string{
			"Songs.db":     "CREATE TABLE song(title,song_item_uid); INSERT INTO song VALUES ('" + title + "','uid-" + title + "')",
			"SongWords.db": `CREATE TABLE word(song_id,words); INSERT INTO word VALUES (1,'{\rtf1 Sing}')`,
		} {
			db, err := sql.Open("sqlite", filepath.Join(data, name))
			if err != nil {
				t.Fatal(err)
			}
			_, err = db.Exec(ddl)
			db.Close()
			if err != nil {
				t.Fatal(err)
			}
		}
		return filepath.Join(data, "Songs.db")
	}
	legacy := makeLib("EasyWorship 2009", "Legacy hymn")
	modern := makeLib("EasyWorship.v7", "Modern hymn")
	s, err := InitStore(filepath.Join(dir, "ems.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	s.ImportInstalledEW(t.Context(), []string{legacy, modern})
	folders, err := s.ListFolders()
	if err != nil || len(folders) != 2 {
		t.Fatal(folders, err)
	}
	if folders[0].Name != "EasyWorship 2009 Imported Songs" || folders[1].Name != "EasyWorship 7 Imported Songs" ||
		!folders[0].Virtual || !folders[1].Virtual || folders[0].SongCount != 1 || folders[1].SongCount != 1 {
		t.Fatal(folders)
	}
	for i, want := range []string{"Legacy hymn", "Modern hymn"} {
		scope := folders[i].ID
		hits, err := s.Search(SearchOptions{FolderID: &scope, LexicalOnly: true, Query: "hymn"})
		if err != nil || len(hits) != 1 || hits[0].Title != want {
			t.Fatal(scope, hits, err)
		}
	}
	// Unlabeled memberships created before per-version folders adopt the
	// current library label on the next sync.
	if _, err := s.db.Exec("UPDATE installed_ew_songs SET source_label=''"); err != nil {
		t.Fatal(err)
	}
	s.ImportInstalledEW(t.Context(), []string{legacy, modern})
	folders, err = s.ListFolders()
	if err != nil || len(folders) != 2 || folders[0].Name != "EasyWorship 2009 Imported Songs" {
		t.Fatal(folders, err)
	}
}

func TestConcurrentEWCommitsShareReview(t *testing.T) {
	dir := t.TempDir()
	for name, ddl := range map[string]string{"Songs.db": "CREATE TABLE song(title); INSERT INTO song VALUES ('Song')", "SongWords.db": `CREATE TABLE word(song_id,words); INSERT INTO word VALUES(1,'{\rtf1 Words}')`} {
		db, err := sql.Open("sqlite", filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		_, err = db.Exec(ddl)
		db.Close()
		if err != nil {
			t.Fatal(err)
		}
	}
	store, err := InitStore(filepath.Join(dir, "ems.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	req := EWPageRequest{Path: filepath.Join(dir, "Songs.db")}
	review, err := store.EWPage(req, false)
	if err != nil || len(review.Rows) != 1 {
		t.Fatal(review, err)
	}
	req.Selected = map[int64]string{1: review.Rows[0].Fingerprint}
	type response struct {
		result EWPageResult
		err    error
	}
	done := make(chan response, 2)
	for range 2 {
		go func() { r, e := store.EWPage(req, true); done <- response{r, e} }()
	}
	saved, skipped := 0, 0
	for range 2 {
		r := <-done
		if r.err != nil || len(r.result.Failed) > 0 {
			t.Fatal(r)
		}
		saved += len(r.result.Imported)
		skipped += r.result.Skipped
	}
	if saved != 1 || skipped != 1 || len(req.Selected) != 1 {
		t.Fatalf("saved %d, skipped %d, selection %v", saved, skipped, req.Selected)
	}
}

func TestResetDatabaseResyncsInstalledEW(t *testing.T) {
	dir := t.TempDir()
	for name, ddl := range map[string]string{
		"Songs.db":     "CREATE TABLE song(title,song_item_uid); INSERT INTO song VALUES ('Reset hymn','reset-uid')",
		"SongWords.db": `CREATE TABLE word(song_id,words); INSERT INTO word VALUES (1,'{\rtf1 Sing}')`,
	} {
		db, err := sql.Open("sqlite", filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		_, err = db.Exec(ddl)
		db.Close()
		if err != nil {
			t.Fatal(err)
		}
	}
	lib := filepath.Join(dir, "Songs.db")
	emsPath := filepath.Join(dir, "ems.db")
	s, err := InitStore(emsPath)
	if err != nil {
		t.Fatal(err)
	}
	count := func() int {
		t.Helper()
		hits, err := s.Search(SearchOptions{All: true, LexicalOnly: true})
		if err != nil {
			t.Fatal(err)
		}
		return len(hits)
	}
	if changed, failed := s.ImportInstalledEW(t.Context(), []string{lib}); !changed || len(failed) != 0 || count() != 1 {
		t.Fatal(changed, failed, count())
	}
	if changed, failed := s.ImportInstalledEW(t.Context(), []string{lib}); changed || len(failed) != 0 {
		t.Fatal("unchanged sync reported changes", failed)
	}
	if _, failed := s.ImportInstalledEW(t.Context(), []string{filepath.Join(dir, "missing", "Songs.db")}); len(failed) != 1 {
		t.Fatal("unreadable library not reported for retry", failed)
	}
	// A full reset must clear import memberships so the next sync re-imports.
	if err := s.ResetDatabase(); err != nil {
		t.Fatal(err)
	}
	if count() != 0 {
		t.Fatal("reset left songs behind")
	}
	if changed, _ := s.ImportInstalledEW(t.Context(), []string{lib}); !changed || count() != 1 {
		t.Fatalf("reset blocked re-import: changed=%v count=%d", changed, count())
	}
	// Databases reset by an older build kept membership rows with an empty
	// songs table; reopening the store must heal that state once. Older
	// builds also predate the user_version marker, so roll it back.
	for _, q := range []string{"DELETE FROM song_fts", "DELETE FROM songs", "PRAGMA user_version = 0"} {
		if _, err := s.db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	s.Close()
	if s, err = InitStore(emsPath); err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if changed, _ := s.ImportInstalledEW(t.Context(), []string{lib}); !changed || count() != 1 {
		t.Fatalf("stale membership blocked re-import: changed=%v count=%d", changed, count())
	}
}

func TestReparseUntouchedEWSongsUpgradesLegacySections(t *testing.T) {
	dir := t.TempDir()
	emsPath := filepath.Join(dir, "ems.db")
	s, err := InitStore(emsPath)
	if err != nil {
		t.Fatal(err)
	}
	makeMangledRow := func(id, title string) {
		t.Helper()
		rawRTF := []byte(`{\rtf1\ansi Slide 1\par Behold the Lamb\par Who was slain\par}`)
		oldDoc := map[string]any{
			"schema":    "ems.song.v1",
			"id":        id,
			"title":     title,
			"languages": []any{map[string]any{"id": "und", "default": true}},
			"sections": []any{
				map[string]any{
					"id":    id + "-s1",
					"kind":  "section",
					"label": "",
					"blocks": []any{
						map[string]any{"id": id + "-b1", "type": "lyricLine", "primary": map[string]any{"lang": "und", "segments": []any{map[string]any{"type": "text", "text": "Slide 1"}}}},
						map[string]any{"id": id + "-b2", "type": "lyricLine", "primary": map[string]any{"lang": "und", "segments": []any{map[string]any{"type": "text", "text": "Behold the Lamb"}}}},
					},
				},
			},
			"playOrder":    []any{map[string]any{"id": id + "-s1-cue", "sectionId": id + "-s1"}},
			"presentation": map[string]any{"explicitPageBoundaries": true},
			"metadata": map[string]any{
				"authors":   []string{},
				"copyright": "",
				"extra": map[string]any{
					"easyworship": map[string]any{
						"library": "/legacy/Songs.DB",
						"rowId":   "1",
						"title":   title,
						"format":  "paradox",
					},
				},
			},
		}
		norm, err := normalizeCanonicalSongDocument(oldDoc)
		if err != nil {
			t.Fatal(err)
		}
		baseline, _ := json.Marshal(ewStoredBaseline{
			ewBaseline: ewBaseline{Fingerprint: "fp-" + id, Content: ewContentHash(norm)},
			RTF:        rawRTF,
		})
		tx, err := s.db.Begin()
		if err != nil {
			t.Fatal(err)
		}
		if err := s.saveSongDocumentTx(tx, norm, string(baseline)); err != nil {
			tx.Rollback()
			t.Fatal(err)
		}
		if err := tx.Commit(); err != nil {
			t.Fatal(err)
		}
	}

	makeMangledRow("ew-untouched", "Behold")
	makeMangledRow("ew-edited", "Edited Behold")
	editedDoc, err := s.GetSong("ew-edited")
	if err != nil {
		t.Fatal(err)
	}
	editedMap := editedDoc.(map[string]any)
	editedMap["title"] = "Operator Edited Title"
	if err := s.SaveSongDocument(editedMap, ""); err != nil {
		t.Fatal(err)
	}
	s.Close()

	s, err = InitStore(emsPath)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()

	upgraded, err := s.GetSong("ew-untouched")
	if err != nil {
		t.Fatal(err)
	}
	secs := genericSlice(upgraded.(map[string]any)["sections"])
	if len(secs) != 1 {
		t.Fatalf("expected 1 upgraded section, got %d", len(secs))
	}
	sec0 := secs[0].(map[string]any)
	blocks := genericSlice(sec0["blocks"])
	if sec0["label"] != "Slide 1" || len(blocks) != 2 || textFromGenericBlock(blocks[0].(map[string]any)) != "Behold the Lamb" {
		t.Fatalf("untouched song did not heal Slide 1 header: %+v", sec0)
	}

	preserved, err := s.GetSong("ew-edited")
	if err != nil {
		t.Fatal(err)
	}
	preservedMap := preserved.(map[string]any)
	if preservedMap["title"] != "Operator Edited Title" {
		t.Fatalf("local edits were overwritten: %+v", preservedMap)
	}
}
