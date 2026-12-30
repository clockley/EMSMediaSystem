package songstore

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func testDeck(id, title, bodyText string) map[string]any {
	obj := map[string]any{
		"kind": "text",
		"blocks": []any{
			map[string]any{
				"primary": map[string]any{"segments": []any{map[string]any{"text": bodyText}}},
			},
		},
	}
	d := map[string]any{
		"schema": "ems.slideDeck.v1",
		"title":  title,
		"canvas": map[string]any{"width": 1920, "height": 1080},
		"pages": []any{
			map[string]any{"id": "page_1", "objects": []any{obj}},
		},
		"pageSequence": []any{"page_1"},
	}
	if id != "" {
		d["id"] = id
	}
	return d
}

func openTestDeckStore(t *testing.T) (*SongStore, string) {
	t.Helper()
	dbPath := filepath.Join(t.TempDir(), "songs-sqlite.db")
	store, err := InitStore(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	return store, dbPath
}

func TestDecksCRUDAndDraftIDPersistence(t *testing.T) {
	store, dbPath := openTestDeckStore(t)

	saved, err := store.SaveDeck(testDeck("provisional_id", "Welcome", "Good morning church"))
	if err != nil {
		t.Fatal(err)
	}
	if !IsGeneratedDeckID(saved.ID) {
		t.Fatalf("expected generated deck id, got %q", saved.ID)
	}
	if saved.DraftID != "provisional_id" {
		t.Fatalf("expected draftId provisional_id, got %q", saved.DraftID)
	}

	// Unsafe caller IDs never collide
	first, err := store.SaveDeck(testDeck("a/b", "First", ""))
	if err != nil {
		t.Fatal(err)
	}
	second, err := store.SaveDeck(testDeck("a?b", "Second", ""))
	if err != nil {
		t.Fatal(err)
	}
	if first.ID == second.ID {
		t.Fatal("distinct unsafe caller IDs collided")
	}

	// Restart resolves draftId to the same stored deck
	restarted, err := InitStore(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Close()
	updated, err := restarted.SaveDeck(testDeck("provisional_id", "Welcome Updated", "Grace and peace"))
	if err != nil {
		t.Fatal(err)
	}
	if updated.ID != saved.ID {
		t.Fatalf("draftId retry created new deck %q instead of updating %q", updated.ID, saved.ID)
	}

	got, err := restarted.GetDeck(saved.ID)
	if err != nil || got == nil {
		t.Fatalf("GetDeck failed: %v %+v", err, got)
	}
	if _, hasDraft := got["_draftId"]; hasDraft {
		t.Fatal("GetDeck leaked internal _draftId")
	}
	if got["title"] != "Welcome Updated" {
		t.Fatalf("unexpected title: %v", got["title"])
	}

	// Duplicate creates independent deck
	dup, err := restarted.DuplicateDeck(saved.ID, "")
	if err != nil || dup == nil {
		t.Fatalf("DuplicateDeck failed: %v", err)
	}
	if dup["id"] == saved.ID {
		t.Fatal("duplicate reused source ID")
	}
	if dup["title"] != "Welcome Updated (Copy)" {
		t.Fatalf("unexpected duplicate title: %v", dup["title"])
	}
}

func TestDecksFullTextSearchAndSubstringMatch(t *testing.T) {
	store, _ := openTestDeckStore(t)

	if _, err := store.SaveDeck(testDeck("", "Sunday Announcements", "Youth retreat starts Friday")); err != nil {
		t.Fatal(err)
	}
	if _, err := store.SaveDeck(testDeck("", "Evening Service", "Communion meditation")); err != nil {
		t.Fatal(err)
	}
	hiddenDeck := testDeck("", "Hidden Deck", "secretword")
	hiddenDeck["pages"].([]any)[0].(map[string]any)["objects"].([]any)[0].(map[string]any)["hidden"] = true
	if _, err := store.SaveDeck(hiddenDeck); err != nil {
		t.Fatal(err)
	}

	byBody, err := store.ListDecks(DeckListOptions{Search: "retreat"})
	if err != nil {
		t.Fatal(err)
	}
	if len(byBody) != 1 || byBody[0].Title != "Sunday Announcements" {
		t.Fatalf("FTS body search failed: %+v", byBody)
	}

	bySub, err := store.ListDecks(DeckListOptions{Search: "nounce"})
	if err != nil {
		t.Fatal(err)
	}
	if len(bySub) != 1 || bySub[0].Title != "Sunday Announcements" {
		t.Fatalf("title substring search failed: %+v", bySub)
	}

	hiddenRes, err := store.ListDecks(DeckListOptions{Search: "secretword"})
	if err != nil {
		t.Fatal(err)
	}
	if len(hiddenRes) != 0 {
		t.Fatalf("hidden text object should not be indexed: %+v", hiddenRes)
	}
}

func TestDeckFoldersAtomicDeleteMoveAndResetPreservesDecks(t *testing.T) {
	store, _ := openTestDeckStore(t)

	folder, err := store.CreateDeckFolder("Service")
	if err != nil {
		t.Fatal(err)
	}
	dupFolder, err := store.CreateDeckFolder("Service")
	if err != nil {
		t.Fatal(err)
	}
	if dupFolder.ID != folder.ID {
		t.Fatal("creating duplicate folder name should return existing folder")
	}
	if _, err := store.RenameDeckFolder(folder.ID, "Sunday Service"); err != nil {
		t.Fatal(err)
	}

	d, err := store.SaveDeck(testDeck("", "Sermon", "Psalm 23"))
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(5 * time.Millisecond)
	moved, err := store.MoveDeckToFolder(d.ID, &folder.ID)
	if err != nil || moved == nil {
		t.Fatalf("MoveDeckToFolder failed: %v", err)
	}
	if moved.FolderID == nil || *moved.FolderID != folder.ID {
		t.Fatalf("unexpected folderId after move: %+v", moved.FolderID)
	}
	persisted, err := store.GetDeck(d.ID)
	if err != nil {
		t.Fatal(err)
	}
	if persisted["updatedAt"] != *moved.UpdatedAt || *moved.UpdatedAt == *d.UpdatedAt {
		t.Fatalf("move updatedAt mismatch: moved=%v persisted=%v old=%v", *moved.UpdatedAt, persisted["updatedAt"], *d.UpdatedAt)
	}

	// ResetDatabase must NOT delete decks or deck folders
	if err := store.ResetDatabase(); err != nil {
		t.Fatal(err)
	}
	decksAfterReset, err := store.ListDecks(DeckListOptions{})
	if err != nil || len(decksAfterReset) != 1 {
		t.Fatalf("ResetDatabase wiped decks: %+v %v", decksAfterReset, err)
	}

	// DeleteFolder clears deck folderId atomically
	deleted, err := store.DeleteDeckFolder(folder.ID)
	if err != nil || !deleted {
		t.Fatalf("DeleteDeckFolder failed: %v %v", deleted, err)
	}
	afterDel, err := store.GetDeck(d.ID)
	if err != nil {
		t.Fatal(err)
	}
	if afterDel["folderId"] != nil {
		t.Fatalf("expected folderId cleared after folder delete, got %v", afterDel["folderId"])
	}
}

func TestMigrateLegacyDecksDirAndCorruptFoldersBackup(t *testing.T) {
	store, _ := openTestDeckStore(t)
	decksDir := filepath.Join(t.TempDir(), "decks")
	if err := os.MkdirAll(decksDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(decksDir, ".folders.json"), []byte("{broken"), 0o644); err != nil {
		t.Fatal(err)
	}
	legacy := testDeck("legacy/id", "Legacy Deck", "Imported slide text")
	legacy["_draftId"] = "draft_legacy"
	raw, _ := json.Marshal(legacy)
	if err := os.WriteFile(filepath.Join(decksDir, "legacy_id.ems-slide.json"), raw, 0o644); err != nil {
		t.Fatal(err)
	}

	if err := store.MigrateLegacyDecksDir(decksDir); err == nil || !strings.Contains(err.Error(), ".folders.json") {
		t.Fatalf("expected pending folder import, got %v", err)
	}
	entries, err := os.ReadDir(decksDir)
	if err != nil {
		t.Fatal(err)
	}
	foundBackup := false
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".folders.json.corrupt-") {
			foundBackup = true
		}
	}
	if !foundBackup {
		t.Fatal("corrupt .folders.json was not preserved as backup")
	}

	got, err := store.GetDeck("legacy/id")
	if err != nil || got == nil || got["title"] != "Legacy Deck" {
		t.Fatalf("legacy deck was not migrated: %+v %v", got, err)
	}
	res, err := store.ListDecks(DeckListOptions{Search: "Imported"})
	if err != nil || len(res) != 1 {
		t.Fatalf("migrated deck was not indexed in deck_fts: %+v %v", res, err)
	}

	// Retrying recovered folder metadata must not re-import deleted decks.
	if err := os.WriteFile(filepath.Join(decksDir, ".folders.json"), []byte(`{"folders":[{"id":"recovered","name":"Recovered"}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	deleted, err := store.DeleteDeck("legacy/id")
	if err != nil || !deleted {
		t.Fatalf("DeleteDeck failed: %v %v", deleted, err)
	}
	if err := store.MigrateLegacyDecksDir(decksDir); err != nil {
		t.Fatal(err)
	}
	if folders, err := store.ListDeckFolders(); err != nil || len(folders) != 1 || folders[0].ID != "recovered" {
		t.Fatalf("folder metadata not recovered: %+v, %v", folders, err)
	}
	if after, _ := store.GetDeck("legacy/id"); after != nil {
		t.Fatal("migration unexpectedly re-imported a deleted deck")
	}
}

func TestExistingDeckIndexUpgradedForStyledText(t *testing.T) {
	store, path := openTestDeckStore(t)
	deck := testDeck("", "Welcome", "")
	obj := deck["pages"].([]any)[0].(map[string]any)["objects"].([]any)[0].(map[string]any)
	obj["blocks"].([]any)[0].(map[string]any)["primary"] = map[string]any{"segments": []any{
		map[string]any{"text": "com"}, map[string]any{"text": "munity", "bold": true},
	}}
	if _, err := store.SaveDeck(deck); err != nil {
		t.Fatal(err)
	}
	if _, err := store.db.Exec("DELETE FROM deck_fts; DELETE FROM deck_meta WHERE key='deck_fts_version'"); err != nil {
		t.Fatal(err)
	}
	restarted, err := InitStore(path)
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Close()
	matches, err := restarted.ListDecks(DeckListOptions{Search: "community"})
	if err != nil || len(matches) != 1 {
		t.Fatalf("missing styled text after index upgrade: %+v, %v", matches, err)
	}
}
