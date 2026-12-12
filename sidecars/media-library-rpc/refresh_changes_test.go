package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Keep refresh tests deterministic without Ready's background refresh/polling.
func newRefreshTestService(t *testing.T) *libraryService {
	t.Helper()
	root := t.TempDir()
	s := newLibraryService(nil)
	var err error
	s.db, err = sql.Open("sqlite", filepath.Join(root, "library.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	s.db.SetMaxOpenConns(1)
	t.Cleanup(s.Close)
	s.thumbnailPath = filepath.Join(root, "thumbs")
	if err := os.Mkdir(s.thumbnailPath, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := s.createSchemaLocked(); err != nil {
		t.Fatal(err)
	}
	return s
}

func TestAddedFilesRefreshMetadataAvailabilityAndThumbnails(t *testing.T) {
	s := newRefreshTestService(t)
	path := filepath.Join(t.TempDir(), "added.png")
	writePNG(t, path)
	items, err := s.AddFiles([]string{path})
	if err != nil || len(items) != 1 {
		t.Fatalf("AddFiles: %v, %v", items, err)
	}
	item := items[0]
	thumb, err := s.Thumbnail(thumbnailRequest{ItemID: item.ID, Size: 96})
	if err != nil || !thumb.OK {
		t.Fatalf("Thumbnail: %+v, %v", thumb, err)
	}
	before, err := s.Snapshot()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.ScanSource(addedFilesSourceID); err != nil {
		t.Fatal(err)
	}
	unchanged, err := s.Snapshot()
	if err != nil || unchanged.Revision != before.Revision {
		t.Fatalf("unchanged refresh journal: %+v, %v", unchanged, err)
	}
	if _, err := os.Stat(thumb.Output); err != nil {
		t.Fatalf("unchanged thumbnail removed: %v", err)
	}

	future := time.Now().Add(time.Hour)
	if err := os.Chtimes(path, future, future); err != nil {
		t.Fatal(err)
	}
	if _, err := s.RefreshAll(); err != nil {
		t.Fatal(err)
	}
	updated, err := s.GetItem(item.ID)
	info, statErr := os.Stat(path)
	if err != nil || statErr != nil || updated == nil || updated.ID != item.ID ||
		updated.ModifiedAt != info.ModTime().UTC().Format(time.RFC3339Nano) ||
		updated.Size != info.Size() || updated.ContentIdentity == item.ContentIdentity {
		t.Fatalf("metadata not refreshed: %+v, err=%v stat=%v", updated, err, statErr)
	}
	assertThumbnailRemoved(t, s, item.ID, thumb.Output)
	changes, err := s.ChangesSince(before.Revision)
	if err != nil || len(changes.Changes) != 1 || len(changes.Changes[0].IDs) != 2 || changes.Changes[0].IDs[1] != item.ID {
		t.Fatalf("refresh not journaled: %+v, %v", changes, err)
	}
	thumb, err = s.Thumbnail(thumbnailRequest{ItemID: item.ID, Size: 96})
	if err != nil || !thumb.OK {
		t.Fatalf("replacement thumbnail: %+v, %v", thumb, err)
	}

	away := path + ".away"
	if err := os.Rename(path, away); err != nil {
		t.Fatal(err)
	}
	if _, err := s.RefreshAll(); err != nil {
		t.Fatal(err)
	}
	missing, err := s.GetItem(item.ID)
	if err != nil || missing == nil || missing.Availability != "missing" {
		t.Fatalf("missing item: %+v, %v", missing, err)
	}
	assertThumbnailRemoved(t, s, item.ID, thumb.Output)
	if err := os.Rename(away, path); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ScanSource(addedFilesSourceID); err != nil {
		t.Fatal(err)
	}
	restored, err := s.GetItem(item.ID)
	if err != nil || restored == nil || restored.Availability != "available" || restored.ID != item.ID {
		t.Fatalf("restored item: %+v, %v", restored, err)
	}
}

func TestAddedFilesRefreshRollsBackThumbnailInvalidation(t *testing.T) {
	s := newRefreshTestService(t)
	path := filepath.Join(t.TempDir(), "rollback.png")
	writePNG(t, path)
	items, err := s.AddFiles([]string{path})
	if err != nil {
		t.Fatal(err)
	}
	thumb, err := s.Thumbnail(thumbnailRequest{ItemID: items[0].ID, Size: 96})
	if err != nil || !thumb.OK {
		t.Fatalf("thumbnail: %+v, %v", thumb, err)
	}
	before, err := s.Snapshot()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.Exec(`CREATE TEMP TRIGGER fail_refresh_journal BEFORE INSERT ON change_journal
		BEGIN SELECT RAISE(ABORT, 'forced journal failure'); END`); err != nil {
		t.Fatal(err)
	}
	future := time.Now().Add(time.Hour)
	if err := os.Chtimes(path, future, future); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ScanSource(addedFilesSourceID); err == nil {
		t.Fatal("refresh should fail")
	}
	item, err := s.GetItem(items[0].ID)
	if err != nil || item.ContentIdentity != items[0].ContentIdentity {
		t.Fatalf("metadata escaped rollback: %+v, %v", item, err)
	}
	var count int
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM thumbnails WHERE item_id=?`, item.ID).Scan(&count); err != nil || count != 1 {
		t.Fatalf("thumbnail row escaped rollback: %d, %v", count, err)
	}
	if _, err := os.Stat(thumb.Output); err != nil {
		t.Fatalf("thumbnail file escaped rollback: %v", err)
	}
	after, err := s.Snapshot()
	if err != nil || after.Revision != before.Revision {
		t.Fatalf("journal escaped rollback: %+v, %v", after, err)
	}
	if len(after.Sources) != 1 || after.Sources[0].Status != "error" || !strings.Contains(after.Sources[0].Error, "forced journal failure") {
		t.Fatalf("scan failure status not recorded: %+v", after.Sources)
	}
}

func TestRefreshAllReportsAddedFilesStatFailuresAndContinues(t *testing.T) {
	for _, failure := range []string{"permission", "symlink-loop"} {
		t.Run(failure, func(t *testing.T) {
			s := newRefreshTestService(t)
			root := t.TempDir()
			path := filepath.Join(root, "blocked", "added.png")
			if err := os.Mkdir(filepath.Dir(path), 0o755); err != nil {
				t.Fatal(err)
			}
			writePNG(t, path)
			items, err := s.AddFiles([]string{path})
			if err != nil {
				t.Fatal(err)
			}
			thumb, err := s.Thumbnail(thumbnailRequest{ItemID: items[0].ID, Size: 96})
			if err != nil || !thumb.OK {
				t.Fatalf("thumbnail: %+v, %v", thumb, err)
			}
			healthyRoot := filepath.Join(root, "healthy")
			if err := os.Mkdir(healthyRoot, 0o755); err != nil {
				t.Fatal(err)
			}
			writePNG(t, filepath.Join(healthyRoot, "healthy.png"))
			if _, err := s.db.Exec(`INSERT INTO sources(id,provider_type,display_name,root_locator)
				VALUES('healthy','local-folder','Healthy',?)`, healthyRoot); err != nil {
				t.Fatal(err)
			}
			restore := func() error { return os.Chmod(filepath.Dir(path), 0o755) }
			if failure == "permission" {
				if err := os.Chmod(filepath.Dir(path), 0); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = restore() })
				if _, err := os.Stat(path); !os.IsPermission(err) {
					t.Skip("current user bypasses filesystem permission restrictions")
				}
			} else {
				away := path + ".away"
				if err := os.Rename(path, away); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(filepath.Base(path), path); err != nil {
					t.Fatal(err)
				}
				restore = func() error { return os.Rename(away, path) }
			}
			_, statErr := os.Stat(path)
			if statErr == nil || os.IsNotExist(statErr) {
				t.Fatalf("expected non-missing stat error: %v", statErr)
			}
			result, refreshErr := s.RefreshAll()
			var pathErr *os.PathError
			if refreshErr == nil || !errors.As(refreshErr, &pathErr) || pathErr.Path != path ||
				!strings.Contains(refreshErr.Error(), addedFilesSourceID) {
				t.Fatalf("refresh swallowed stat failure: %+v, %v", result, refreshErr)
			}
			statuses := map[string]sourceView{}
			for _, source := range result.Sources {
				statuses[source.ID] = source
			}
			if statuses[addedFilesSourceID].Status != "error" || statuses[addedFilesSourceID].Error != statErr.Error() {
				t.Fatalf("Added Files failure status: %+v", statuses[addedFilesSourceID])
			}
			if statuses["healthy"].Status != "ready" || statuses["healthy"].ItemCount != 1 {
				t.Fatalf("other source was not refreshed: %+v", statuses["healthy"])
			}
			item, err := s.GetItem(items[0].ID)
			if err != nil || item == nil || item.Availability != "available" || item.ContentIdentity != items[0].ContentIdentity {
				t.Fatalf("stat failure changed item: %+v, %v", item, err)
			}
			var count int
			if err := s.db.QueryRow(`SELECT COUNT(*) FROM thumbnails WHERE item_id=?`, item.ID).Scan(&count); err != nil || count != 1 {
				t.Fatalf("stat failure deleted thumbnail row: %d, %v", count, err)
			}
			if _, err := os.Stat(thumb.Output); err != nil {
				t.Fatalf("stat failure deleted thumbnail file: %v", err)
			}
			if err := restore(); err != nil {
				t.Fatal(err)
			}
			result, err = s.RefreshAll()
			if err != nil {
				t.Fatalf("recovery refresh: %v", err)
			}
			for _, source := range result.Sources {
				if source.Status != "ready" || source.Error != "" {
					t.Fatalf("failure status survived recovery: %+v", source)
				}
			}
		})
	}
}

func TestChangesSincePaginationCursor(t *testing.T) {
	for _, total := range []int{1501, 2005} {
		t.Run(fmt.Sprint(total), func(t *testing.T) {
			s := newRefreshTestService(t)
			tx, err := s.db.Begin()
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback()
			for i := 0; i < total; i++ {
				if _, err := recordChangeTx(tx, "test", []string{fmt.Sprint(i)}); err != nil {
					t.Fatal(err)
				}
			}
			if err := tx.Commit(); err != nil {
				t.Fatal(err)
			}
			first := int64(1)
			if total > 2000 {
				first = int64(total - 2000 + 1)
			}
			cursor, want := int64(0), first
			for page := 0; page < 3; page++ {
				result, err := s.ChangesSince(cursor)
				if err != nil {
					t.Fatal(err)
				}
				if result.CurrentRevision != int64(total) {
					t.Fatalf("current revision=%d, want %d on page %d", result.CurrentRevision, total, page)
				}
				if result.Compacted != (page == 0 && first > 1) {
					t.Fatalf("unexpected compaction: %+v", result)
				}
				if page == 0 && len(result.Changes) != 1000 {
					t.Fatalf("first page size = %d", len(result.Changes))
				}
				if page == 0 && result.Revision >= result.CurrentRevision {
					t.Fatalf("first-page cursor does not expose remaining changes: %+v", result)
				}
				for _, change := range result.Changes {
					if change.Revision != want {
						t.Fatalf("skipped revision: got %d, want %d", change.Revision, want)
					}
					want++
				}
				if len(result.Changes) > 0 && result.Revision != want-1 {
					t.Fatalf("cursor %d exceeds last returned revision %d", result.Revision, want-1)
				}
				if len(result.Changes) == 0 && result.Revision != cursor {
					t.Fatalf("empty page moved cursor: %+v", result)
				}
				cursor = result.Revision
			}
			if cursor != int64(total) || want != int64(total+1) {
				t.Fatalf("pagination lost changes: cursor=%d next=%d", cursor, want)
			}
		})
	}
}

func TestChangesSinceCurrentRevisionEmptyAndNewChanges(t *testing.T) {
	s := newRefreshTestService(t)
	assertResult := func(cursor, wantCursor, wantCurrent int64, wantChanges int) {
		t.Helper()
		result, err := s.ChangesSince(cursor)
		if err != nil {
			t.Fatal(err)
		}
		if result.Revision != wantCursor || result.CurrentRevision != wantCurrent ||
			len(result.Changes) != wantChanges || result.Compacted {
			t.Fatalf("ChangesSince(%d): %+v", cursor, result)
		}
		encoded, err := json.Marshal(result)
		if err != nil {
			t.Fatal(err)
		}
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(encoded, &fields); err != nil {
			t.Fatal(err)
		}
		if string(fields["currentRevision"]) != fmt.Sprint(wantCurrent) || string(fields["revision"]) != fmt.Sprint(wantCursor) {
			t.Fatalf("missing or incorrect wire revisions: %s", encoded)
		}
	}
	appendChange := func() {
		t.Helper()
		tx, err := s.db.Begin()
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback()
		if _, err := recordChangeTx(tx, "test", []string{"item"}); err != nil {
			t.Fatal(err)
		}
		if err := tx.Commit(); err != nil {
			t.Fatal(err)
		}
	}
	assertResult(0, 0, 0, 0)
	assertResult(10, 10, 0, 0)
	appendChange()
	assertResult(0, 1, 1, 1)
	assertResult(1, 1, 1, 0)
	assertResult(10, 10, 1, 0)
	appendChange()
	assertResult(1, 2, 2, 1)
	assertResult(2, 2, 2, 0)
}
