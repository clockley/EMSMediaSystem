package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/fsnotify/fsnotify"
)

func TestPinnedHashWithoutMtimeVerifiesInitialDigest(t *testing.T) {
	for _, withSize := range []bool{false, true} {
		for _, changed := range []bool{false, true} {
			name := "matching"
			if changed {
				name = "changed"
			}
			if withSize {
				name += "-with-size"
			}
			t.Run(name, func(t *testing.T) {
				watcher, err := fsnotify.NewWatcher()
				if err != nil {
					t.Fatal(err)
				}
				var out syncedBuffer
				server := newWatchServer(watcher, &out)
				t.Cleanup(server.close)
				path := filepath.Join(t.TempDir(), "clip.mp4")
				if err := os.WriteFile(path, []byte("version-A"), 0o600); err != nil {
					t.Fatal(err)
				}
				pin, err := hashLocalFile(path)
				if err != nil {
					t.Fatal(err)
				}
				if changed {
					if err := os.WriteFile(path, []byte("version-B"), 0o600); err != nil {
						t.Fatal(err)
					}
				}
				actual, err := hashLocalFile(path)
				if err != nil {
					t.Fatal(err)
				}
				item := watchItem{QueueItemID: "q1", OriginalPath: path, PinnedFileHash: pin}
				size := int64(len("version-A"))
				if withSize {
					item.PinnedSizeBytes = &size
				}
				opts := defaultWatchOptions()
				opts.DebounceMs = 5
				opts.StabilityIntervalMs = 1
				opts.StabilitySamples = 1
				// Polling disabled: watch.set must still verify an incomplete pin.
				server.setWatches([]watchItem{item}, opts)
				deadline := time.Now().Add(2 * time.Second)
				for time.Now().Before(deadline) {
					for _, line := range out.Lines() {
						var msg struct {
							Method string       `json:"method"`
							Params watchChanged `json:"params"`
						}
						if err := json.Unmarshal([]byte(line), &msg); err != nil {
							t.Fatal(err)
						}
						if msg.Method != "watch.changed" || (msg.Params.Status != "ready" && msg.Params.Status != "unchanged") {
							continue
						}
						wantStatus := "unchanged"
						if changed {
							wantStatus = "ready"
						}
						if msg.Params.Status != wantStatus || !stringSlicesEqual(msg.Params.QueueItemIDs, []string{"q1"}) {
							t.Fatalf("notification: %+v, want %s for q1", msg.Params, wantStatus)
						}
						observed, ok := server.observedSignature(comparablePathKey(path))
						if !ok || observed.FileHash != actual || (changed && msg.Params.FileHash != actual) {
							t.Fatalf("unverified digest: observed=%+v notification=%+v", observed, msg.Params)
						}
						return
					}
					time.Sleep(5 * time.Millisecond)
				}
				t.Fatalf("no initial digest verification: %v", out.Lines())
			})
		}
	}
}

func TestPollDoesNotSeedUnverifiedPinnedHash(t *testing.T) {
	watcher, err := fsnotify.NewWatcher()
	if err != nil {
		t.Fatal(err)
	}
	var out syncedBuffer
	server := newWatchServer(watcher, &out)
	t.Cleanup(server.close)
	path := filepath.Join(t.TempDir(), "clip.mp4")
	if err := os.WriteFile(path, []byte("current"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Isolate pollOnce from watch.set's initial check.
	targets, _ := targetsFromItems([]watchItem{{OriginalPath: path, PinnedFileHash: "old-digest"}})
	server.targetsByKey = targets
	server.options.DebounceMs = 10000
	server.generation = 1
	server.pollOnce(1)
	if sig, ok := server.observedSignature(comparablePathKey(path)); ok {
		t.Fatalf("poll seeded unverified signature: %+v", sig)
	}
	if !server.hasPendingOrInFlightCheck(comparablePathKey(path), 1) {
		t.Fatal("poll did not schedule digest verification")
	}
}
