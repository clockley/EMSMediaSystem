package songstore

import (
	"database/sql"
	"path/filepath"
	"testing"
)

func TestInstalledEWRowFailuresRemainRetryable(t *testing.T) {
	for _, failure := range []string{"missing-lyrics", "database-write"} {
		t.Run(failure, func(t *testing.T) {
			dir := t.TempDir()
			lib := filepath.Join(dir, "Songs.db")
			songs, err := sql.Open("sqlite", lib)
			if err != nil {
				t.Fatal(err)
			}
			defer songs.Close()
			if _, err := songs.Exec(`CREATE TABLE song(title,song_item_uid);
				INSERT INTO song VALUES ('Good hymn','good-uid'),('Retry hymn','retry-uid')`); err != nil {
				t.Fatal(err)
			}
			words, err := sql.Open("sqlite", filepath.Join(dir, "SongWords.db"))
			if err != nil {
				t.Fatal(err)
			}
			defer words.Close()
			if _, err := words.Exec(`CREATE TABLE word(song_id,words); INSERT INTO word VALUES (1,'{\rtf1 Good}')`); err != nil {
				t.Fatal(err)
			}
			if failure == "database-write" {
				if _, err := words.Exec(`INSERT INTO word VALUES (2,'{\rtf1 Retry}')`); err != nil {
					t.Fatal(err)
				}
			}
			s, err := InitStore(filepath.Join(dir, "ems.db"))
			if err != nil {
				t.Fatal(err)
			}
			defer s.Close()
			if failure == "database-write" {
				if _, err := s.db.Exec(`CREATE TEMP TRIGGER fail_one_ew_song BEFORE INSERT ON songs
					WHEN NEW.title='Retry hymn' BEGIN SELECT RAISE(ABORT, 'forced row failure'); END`); err != nil {
					t.Fatal(err)
				}
			}
			assertCount := func(table string, want int) {
				t.Helper()
				var count int
				if err := s.db.QueryRow("SELECT COUNT(*) FROM " + table).Scan(&count); err != nil || count != want {
					t.Fatalf("%s count=%d, want %d, err=%v", table, count, want, err)
				}
			}
			changed, failed := s.ImportInstalledEW(t.Context(), []string{lib})
			if !changed || len(failed) != 1 || failed[0] != lib {
				t.Fatalf("partial import lost success or retry: changed=%v failed=%v", changed, failed)
			}
			assertCount("songs", 1)
			assertCount(installedEWTable, 1)
			if failure == "database-write" {
				if _, err := s.db.Exec(`DROP TRIGGER fail_one_ew_song`); err != nil {
					t.Fatal(err)
				}
			} else if _, err := words.Exec(`INSERT INTO word VALUES (2,'{\rtf1 Retry}')`); err != nil {
				t.Fatal(err)
			}
			changed, failed = s.ImportInstalledEW(t.Context(), []string{lib})
			if !changed || len(failed) != 0 {
				t.Fatalf("retry failed: changed=%v failed=%v", changed, failed)
			}
			assertCount("songs", 2)
			assertCount(installedEWTable, 2)
			changed, failed = s.ImportInstalledEW(t.Context(), []string{lib})
			if changed || len(failed) != 0 {
				t.Fatalf("successful retry is not idempotent: changed=%v failed=%v", changed, failed)
			}
		})
	}
}
