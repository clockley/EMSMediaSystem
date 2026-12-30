//go:build unix

package songstore

import (
	"path/filepath"
	"syscall"
	"testing"
)

func TestDeckMigrationSkipsPipes(t *testing.T) {
	store, _ := openTestDeckStore(t)
	dir := t.TempDir()
	for _, name := range []string{".folders.json", "block.ems-slide.json"} {
		if err := syscall.Mkfifo(filepath.Join(dir, name), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.MigrateLegacyDecksDir(dir); err != nil {
		t.Fatal(err)
	}
}
