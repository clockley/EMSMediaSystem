package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"

	"emsmediasystem/songs-rpc/internal/songimport"
	"emsmediasystem/songs-rpc/internal/songstore"
)

type nonAtomicPipeWriter struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (p *nonAtomicPipeWriter) Write(b []byte) (int, error) {
	const pipeBuf = 4096
	written := 0
	for written < len(b) {
		end := written + pipeBuf
		if end > len(b) {
			end = len(b)
		}
		p.mu.Lock()
		_, _ = p.buf.Write(b[written:end])
		p.mu.Unlock()
		written = end
		if written < len(b) {
			runtime.Gosched()
		}
	}
	return len(b), nil
}

func TestWriteResponseSerializesLargeConcurrentFrames(t *testing.T) {
	writer := &nonAtomicPipeWriter{}
	var sendLock sync.Mutex

	const workers = 4
	const perWorker = 25
	largeText := strings.Repeat("Amazing grace how sweet the sound ", 400)

	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		workerID := w
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < perWorker; i++ {
				writeResponse(writer, &sendLock, JSONRPCResponse{
					JSONRPC: "2.0",
					ID:      workerID*1000 + i,
					Result: map[string]any{
						"lyrics": largeText,
						"worker": workerID,
						"seq":    i,
					},
				})
			}
		}()
	}
	wg.Wait()

	lines := strings.Split(strings.TrimSpace(writer.buf.String()), "\n")
	if got, want := len(lines), workers*perWorker; got != want {
		t.Fatalf("line count = %d, want %d", got, want)
	}
	seenIDs := make(map[int]bool, workers*perWorker)
	for idx, line := range lines {
		var decoded struct {
			JSONRPC string         `json:"jsonrpc"`
			ID      int            `json:"id"`
			Result  map[string]any `json:"result"`
		}
		if err := json.Unmarshal([]byte(line), &decoded); err != nil {
			t.Fatalf("line %d failed to parse (torn frame): %v", idx, err)
		}
		seenIDs[decoded.ID] = true
	}
	if len(seenIDs) != workers*perWorker {
		t.Fatalf("unique decoded ids = %d, want %d", len(seenIDs), workers*perWorker)
	}
}

func TestInstalledLibraryPollRetriesPartialImportWithoutRediscovery(t *testing.T) {
	dir := t.TempDir()
	lib := filepath.Join(dir, "Songs.db")
	songs, err := sql.Open("sqlite", lib)
	if err != nil {
		t.Fatal(err)
	}
	defer songs.Close()
	if _, err := songs.Exec(`CREATE TABLE song(title,song_item_uid);
		INSERT INTO song VALUES ('Good hymn','good'),('Retry hymn','retry')`); err != nil {
		t.Fatal(err)
	}
	words, err := sql.Open("sqlite", filepath.Join(dir, "SongWords.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer words.Close()
	if _, err := words.Exec(`CREATE TABLE word(song_id,words);
		INSERT INTO word VALUES (1,'{\rtf1 Good}'),(2,'{\rtf1 Retry}')`); err != nil {
		t.Fatal(err)
	}
	dbPath := filepath.Join(dir, "ems.db")
	store, err := songstore.InitStore(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TRIGGER fail_retry BEFORE INSERT ON songs
		WHEN NEW.title='Retry hymn' BEGIN SELECT RAISE(ABORT, 'transient write failure'); END`); err != nil {
		t.Fatal(err)
	}
	discoveries := 0
	poll := newInstalledLibraryPoller(t.Context(), func() []string {
		discoveries++
		return []string{lib}
	}, songimport.LibrarySignature, store.ImportInstalledEW)
	assertCount := func(want int) {
		t.Helper()
		var count int
		if err := db.QueryRow(`SELECT COUNT(*) FROM songs`).Scan(&count); err != nil || count != want {
			t.Fatalf("songs=%d, want %d, err=%v", count, want, err)
		}
	}
	if !poll(true) {
		t.Fatal("partial import lost its successful row")
	}
	assertCount(1)
	sig := songimport.LibrarySignature(lib)
	if _, err := db.Exec(`DROP TRIGGER fail_retry`); err != nil {
		t.Fatal(err)
	}
	if songimport.LibrarySignature(lib) != sig {
		t.Fatal("source signature changed during recovery")
	}
	if !poll(false) {
		t.Fatal("ordinary poll did not retry failed library")
	}
	assertCount(2)
	if poll(false) {
		t.Fatal("successful import was not idempotent")
	}
	if discoveries != 1 {
		t.Fatalf("rediscovered %d times, want 1", discoveries)
	}
}

func TestInstalledLibraryPollRetainsUnreadablePathsAndPrunesRediscovery(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	paths := []string{"offline", "steady"}
	sigs := map[string]string{"offline": "", "steady": "v1"}
	var imports [][]string
	poll := newInstalledLibraryPoller(ctx, func() []string { return paths }, func(path string) string { return sigs[path] },
		func(_ context.Context, paths []string) (bool, []string) {
			imports = append(imports, append([]string(nil), paths...))
			return true, nil
		})
	if !poll(true) || len(imports) != 1 || len(imports[0]) != 1 || imports[0][0] != "steady" {
		t.Fatalf("initial import=%v", imports)
	}
	sigs["offline"] = "v1"
	if !poll(false) || len(imports) != 2 || len(imports[1]) != 1 || imports[1][0] != "offline" {
		t.Fatalf("recovered import=%v", imports)
	}
	paths = []string{"steady"}
	if poll(true) {
		t.Fatal("unchanged rediscovery imported songs")
	}
	sigs["offline"] = "v2"
	if poll(false) || len(imports) != 2 {
		t.Fatal("removed library remained in polling set")
	}
	paths = []string{"offline", "steady"}
	if !poll(true) || len(imports) != 3 {
		t.Fatal("rediscovered library was not imported")
	}
	cancel()
	sigs["steady"] = "v2"
	if poll(false) || len(imports) != 3 {
		t.Fatal("cancelled poll imported songs")
	}
}
