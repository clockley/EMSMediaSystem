package main

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/fsnotify/fsnotify"
)

func TestDirectoryWatchInvalidationPreservesAndNotifiesSharedOwners(t *testing.T) {
	for _, op := range []fsnotify.Op{fsnotify.Remove, fsnotify.Rename} {
		t.Run(op.String(), func(t *testing.T) {
			service := newLibraryService(nil)
			t.Cleanup(service.Close)
			directory := filepath.Join(t.TempDir(), "nested")
			parent := filepath.Dir(directory)
			key, parentKey := pathKey(directory), pathKey(parent)
			service.ownersByDir[key] = map[string]struct{}{"one": {}, "two": {}}
			service.ownersByDir[parentKey] = map[string]struct{}{"one": {}}
			service.watchedBySource["one"] = map[string]string{key: directory, parentKey: parent}
			service.watchedBySource["two"] = map[string]string{key: directory}
			service.handleWatchEvent(fsnotify.Event{Name: directory, Op: op})
			service.mu.Lock()
			defer service.mu.Unlock()
			if len(service.ownersByDir[key]) != 0 {
				t.Fatal("dead directory watch retained owners")
			}
			for _, id := range []string{"one", "two"} {
				if _, retained := service.watchedBySource[id][key]; retained {
					t.Fatalf("dead watch retained by %s", id)
				}
				if service.sourceEventSeq[id] != 1 || service.rescanTimers[id] == nil {
					t.Fatalf("owner %s was not notified exactly once", id)
				}
			}
			if service.watchedBySource["one"][parentKey] != parent || len(service.ownersByDir[parentKey]) != 1 {
				t.Fatal("unrelated parent watch was removed")
			}
		})
	}
}

func TestReplacedDirectoryRescanRestoresLiveEvents(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("regression exercises Linux inode watch removal")
	}
	root := t.TempDir()
	directory := filepath.Join(root, "media")
	if err := os.Mkdir(directory, 0o755); err != nil {
		t.Fatal(err)
	}
	writePNG(t, filepath.Join(directory, "initial.png"))
	service := newLibraryService(nil)
	t.Cleanup(service.Close)
	if _, err := service.Ready(readyOptions{
		DatabasePath:       filepath.Join(root, "state", "library.sqlite"),
		ThumbnailCachePath: filepath.Join(root, "state", "thumbs"),
	}); err != nil {
		t.Fatal(err)
	}
	source, err := service.AddSource(directory)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.ScanSource(source.ID); err != nil {
		t.Fatal(err)
	}
	service.mu.Lock()
	before := service.sourceEventSeq[source.ID]
	service.mu.Unlock()
	if err := os.Rename(directory, filepath.Join(root, "old-media")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(directory, 0o755); err != nil {
		t.Fatal(err)
	}
	// Wait for the backend's move event, not the periodic RefreshAll fallback.
	deadline := time.Now().Add(5 * time.Second)
	for {
		service.mu.Lock()
		observed := service.sourceEventSeq[source.ID] > before
		service.mu.Unlock()
		if observed {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("directory move event was not observed")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, err := service.ScanSource(source.ID); err != nil {
		t.Fatal(err)
	}
	service.mu.Lock()
	before = service.sourceEventSeq[source.ID]
	service.mu.Unlock()
	writePNG(t, filepath.Join(directory, "replacement.png"))
	deadline = time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		result, err := service.Query(queryOptions{SourceID: source.ID, Query: "replacement"})
		if err != nil {
			t.Fatal(err)
		}
		service.mu.Lock()
		observed := service.sourceEventSeq[source.ID] > before
		service.mu.Unlock()
		if observed && result.Total == 1 && result.Items[0].Availability == "available" {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("rescan did not restore event-driven indexing on the replacement directory")
}
