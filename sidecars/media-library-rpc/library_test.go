package main

import (
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io/fs"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestClassifyPowerPointFormats(t *testing.T) {
	for _, name := range []string{"deck.pptx", "legacy.PPT"} {
		class, ok := classifyMedia(name)
		if !ok || class.Kind != "presentation" {
			t.Fatalf("%s: class=%#v supported=%v", name, class, ok)
		}
	}
}

func writePNG(t *testing.T, filePath string) {
	t.Helper()
	file, err := os.Create(filePath)
	if err != nil {
		t.Fatal(err)
	}
	img := image.NewRGBA(image.Rect(0, 0, 120, 60))
	for y := 0; y < 60; y++ {
		for x := 0; x < 120; x++ {
			img.Set(x, y, color.RGBA{R: uint8(x), G: uint8(y), B: 90, A: 255})
		}
	}
	if err := png.Encode(file, img); err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
}

func assertThumbnailRemoved(t *testing.T, service *libraryService, itemID, cachePath string) {
	t.Helper()
	var count int
	if err := service.db.QueryRow(`SELECT COUNT(*) FROM thumbnails WHERE item_id=?`, itemID).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("thumbnail rows for %s = %d", itemID, count)
	}
	if _, err := os.Stat(cachePath); !os.IsNotExist(err) {
		t.Fatalf("cached thumbnail still exists at %s (err=%v)", cachePath, err)
	}
}

func TestLibraryOwnsDatabaseScanningSearchRecentAndThumbnails(t *testing.T) {
	root := t.TempDir()
	sourceRoot := filepath.Join(root, "source")
	if err := os.MkdirAll(filepath.Join(sourceRoot, "nested"), 0o755); err != nil {
		t.Fatal(err)
	}
	imagePath := filepath.Join(sourceRoot, "nested", "Sunday Welcome.png")
	writePNG(t, imagePath)
	if err := os.WriteFile(filepath.Join(sourceRoot, "notes.pdf"), []byte("not supported"), 0o644); err != nil {
		t.Fatal(err)
	}

	service := newLibraryService(nil)
	t.Cleanup(service.Close)
	snapshot, err := service.Ready(readyOptions{
		DatabasePath:       filepath.Join(root, "state", "library.sqlite"),
		ThumbnailCachePath: filepath.Join(root, "state", "thumbs"),
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshot.Sources) != 1 || snapshot.Sources[0].ID != addedFilesSourceID {
		t.Fatalf("unexpected initial sources: %#v", snapshot.Sources)
	}
	var journalMode string
	if err := service.db.QueryRow(`PRAGMA journal_mode`).Scan(&journalMode); err != nil || journalMode != "wal" {
		t.Fatalf("journal mode=%q err=%v", journalMode, err)
	}

	source, err := service.AddSource(sourceRoot)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.ScanSource(source.ID); err != nil {
		t.Fatal(err)
	}
	result, err := service.Query(queryOptions{Query: "welcome", SourceID: source.ID, Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	if result.Total != 1 || result.Items[0].Kind != "image" {
		t.Fatalf("unexpected query: %#v", result)
	}
	item := result.Items[0]
	all, err := service.Query(queryOptions{SourceID: source.ID, Limit: 10})
	if err != nil || all.Total != 1 {
		t.Fatalf("PDF should be excluded: %#v err=%v", all, err)
	}

	thumb, err := service.Thumbnail(thumbnailRequest{ItemID: item.ID, Size: 96})
	if err != nil || !thumb.OK {
		t.Fatalf("thumbnail=%#v err=%v", thumb, err)
	}
	if info, err := os.Stat(thumb.Output); err != nil || info.Size() == 0 {
		t.Fatalf("cached thumbnail missing: %v", err)
	}
	cached, err := service.Thumbnail(thumbnailRequest{ItemID: item.ID, Size: 96})
	if err != nil || cached.Output != thumb.Output {
		t.Fatalf("thumbnail cache miss: %#v %v", cached, err)
	}
	future := time.Now().Add(2 * time.Second)
	if err := os.Chtimes(imagePath, future, future); err != nil {
		t.Fatal(err)
	}
	if _, err := service.ScanSource(source.ID); err != nil {
		t.Fatal(err)
	}
	replacement, err := service.Thumbnail(thumbnailRequest{ItemID: item.ID, Size: 96})
	if err != nil || !replacement.OK || replacement.Output == thumb.Output {
		t.Fatalf("replacement thumbnail=%#v old=%#v err=%v", replacement, thumb, err)
	}
	if _, err := os.Stat(thumb.Output); !os.IsNotExist(err) {
		t.Fatalf("superseded thumbnail still exists at %s (err=%v)", thumb.Output, err)
	}
	var thumbnailRows int
	if err := service.db.QueryRow(`SELECT COUNT(*) FROM thumbnails WHERE item_id=? AND size_class=?`, item.ID, 96).Scan(&thumbnailRows); err != nil || thumbnailRows != 1 {
		t.Fatalf("thumbnail rows=%d err=%v", thumbnailRows, err)
	}
	thumb = replacement

	activity, err := service.RecordActivity(activityInput{ItemID: item.ID, ActionKind: "previewed"})
	if err != nil || activity == nil {
		t.Fatalf("activity=%#v err=%v", activity, err)
	}
	recent, err := service.Query(queryOptions{SourceID: recentSourceID, Sort: "recent", Limit: 10})
	if err != nil || recent.Total != 1 || recent.Items[0].ID != item.ID {
		t.Fatalf("recent=%#v err=%v", recent, err)
	}

	oldID := item.ID
	time.Sleep(2 * time.Millisecond)
	if _, err := service.ScanSource(source.ID); err != nil {
		t.Fatal(err)
	}
	stable, _ := service.Query(queryOptions{SourceID: source.ID, Limit: 10})
	if stable.Items[0].ID != oldID {
		t.Fatalf("stable id changed: %s -> %s", oldID, stable.Items[0].ID)
	}

	if err := os.Remove(imagePath); err != nil {
		t.Fatal(err)
	}
	if _, err := service.ScanSource(source.ID); err != nil {
		t.Fatal(err)
	}
	missing, err := service.GetItem(item.ID)
	if err != nil || missing == nil || missing.Availability != "missing" {
		t.Fatalf("missing item=%#v err=%v", missing, err)
	}
	assertThumbnailRemoved(t, service, item.ID, thumb.Output)
}

func TestSourceScanDoesNotBlockLibraryQueriesDuringFilesystemWalk(t *testing.T) {
	root := t.TempDir()
	sourceRoot := filepath.Join(root, "source")
	if err := os.MkdirAll(sourceRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	writePNG(t, filepath.Join(sourceRoot, "still-visible.png"))

	service := newLibraryService(nil)
	t.Cleanup(service.Close)
	originalWalk := service.walkDir
	var blockWalk atomic.Bool
	initialWalkDone := make(chan struct{})
	walkStarted := make(chan struct{})
	releaseWalk := make(chan struct{})
	var signalInitialWalkDone, signalWalkStarted sync.Once
	service.walkDir = func(root string, visit fs.WalkDirFunc) error {
		if blockWalk.Load() {
			signalWalkStarted.Do(func() { close(walkStarted) })
			<-releaseWalk
		}
		err := originalWalk(root, visit)
		signalInitialWalkDone.Do(func() { close(initialWalkDone) })
		return err
	}
	if _, err := service.Ready(readyOptions{
		DatabasePath:       filepath.Join(root, "state", "library.sqlite"),
		ThumbnailCachePath: filepath.Join(root, "state", "thumbs"),
	}); err != nil {
		t.Fatal(err)
	}
	source, err := service.AddSource(sourceRoot)
	if err != nil {
		t.Fatal(err)
	}
	// AddSource launches its first scan asynchronously. Wait until that goroutine
	// has entered the injected walker, then a synchronous scan guarantees it has
	// released the per-source scan lock before we arm the walk gate.
	<-initialWalkDone
	if _, err := service.ScanSource(source.ID); err != nil {
		t.Fatal(err)
	}

	blockWalk.Store(true)
	scanDone := make(chan error, 1)
	go func() {
		_, scanErr := service.ScanSource(source.ID)
		scanDone <- scanErr
	}()
	<-walkStarted

	queryDone := make(chan error, 1)
	go func() {
		result, queryErr := service.Query(queryOptions{SourceID: source.ID, Limit: 10})
		if queryErr == nil && result.Total != 1 {
			queryErr = fmt.Errorf("query total while scanning = %d", result.Total)
		}
		queryDone <- queryErr
	}()

	select {
	case queryErr := <-queryDone:
		if queryErr != nil {
			close(releaseWalk)
			<-scanDone
			t.Fatal(queryErr)
		}
	case <-time.After(time.Second):
		close(releaseWalk)
		<-scanDone
		t.Fatal("media library query was blocked by the filesystem scan")
	}
	close(releaseWalk)
	if scanErr := <-scanDone; scanErr != nil {
		t.Fatal(scanErr)
	}
}

func TestFolderQueriesEscapeSQLLikeWildcards(t *testing.T) {
	root := t.TempDir()
	sourceRoot := filepath.Join(root, "source")
	for _, folder := range []string{"Week_1", "WeekA1", "Set%2", "SetZZ2"} {
		if err := os.MkdirAll(filepath.Join(sourceRoot, folder), 0o755); err != nil {
			t.Fatal(err)
		}
		writePNG(t, filepath.Join(sourceRoot, folder, folder+".png"))
	}

	service := newLibraryService(nil)
	t.Cleanup(service.Close)
	if _, err := service.Ready(readyOptions{
		DatabasePath:       filepath.Join(root, "state", "library.sqlite"),
		ThumbnailCachePath: filepath.Join(root, "state", "thumbs"),
	}); err != nil {
		t.Fatal(err)
	}
	source, err := service.AddSource(sourceRoot)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.ScanSource(source.ID); err != nil {
		t.Fatal(err)
	}

	for _, folder := range []string{"Week_1", "Set%2"} {
		result, err := service.Query(queryOptions{
			SourceID: source.ID,
			ParentID: folder,
			Limit:    10,
		})
		if err != nil {
			t.Fatal(err)
		}
		if result.Total != 1 || len(result.Items) != 1 || result.Items[0].ParentID != folder {
			t.Fatalf("folder %q matched unrelated items: %#v", folder, result.Items)
		}
	}
}

func TestIncompleteScanPreservesExistingMediaAndThumbnails(t *testing.T) {
	root := t.TempDir()
	sourceRoot := filepath.Join(root, "source")
	if err := os.MkdirAll(sourceRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	imagePath := filepath.Join(sourceRoot, "preserved.png")
	writePNG(t, imagePath)

	service := newLibraryService(nil)
	var denyImage atomic.Bool
	service.walkDir = func(root string, visit fs.WalkDirFunc) error {
		return filepath.WalkDir(root, func(localPath string, entry fs.DirEntry, walkErr error) error {
			if denyImage.Load() && localPath == imagePath {
				return visit(localPath, entry, fs.ErrPermission)
			}
			return visit(localPath, entry, walkErr)
		})
	}
	t.Cleanup(service.Close)
	if _, err := service.Ready(readyOptions{
		DatabasePath:       filepath.Join(root, "state", "library.sqlite"),
		ThumbnailCachePath: filepath.Join(root, "state", "thumbs"),
	}); err != nil {
		t.Fatal(err)
	}
	source, err := service.AddSource(sourceRoot)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.ScanSource(source.ID); err != nil {
		t.Fatal(err)
	}
	result, err := service.Query(queryOptions{SourceID: source.ID, Limit: 10})
	if err != nil || result.Total != 1 {
		t.Fatalf("query=%#v err=%v", result, err)
	}
	item := result.Items[0]
	thumb, err := service.Thumbnail(thumbnailRequest{ItemID: item.ID, Size: 96})
	if err != nil || !thumb.OK {
		t.Fatalf("thumbnail=%#v err=%v", thumb, err)
	}

	denyImage.Store(true)
	partial, err := service.ScanSource(source.ID)
	if err != nil {
		t.Fatal(err)
	}
	if partial.Status != "error" || partial.Error == "" {
		t.Fatalf("partial source=%#v", partial)
	}
	preserved, err := service.GetItem(item.ID)
	if err != nil || preserved == nil || preserved.Availability != "available" {
		t.Fatalf("preserved item=%#v err=%v", preserved, err)
	}
	if _, err := os.Stat(thumb.Output); err != nil {
		t.Fatalf("thumbnail was removed after incomplete scan: %v", err)
	}
	var thumbnailRows int
	if err := service.db.QueryRow(`SELECT COUNT(*) FROM thumbnails WHERE item_id=?`, item.ID).Scan(&thumbnailRows); err != nil || thumbnailRows != 1 {
		t.Fatalf("thumbnail rows=%d err=%v", thumbnailRows, err)
	}

	denyImage.Store(false)
	recovered, err := service.ScanSource(source.ID)
	if err != nil || recovered.Status != "ready" || recovered.Error != "" {
		t.Fatalf("recovered source=%#v err=%v", recovered, err)
	}
}

func TestExplicitRemovalDeletesThumbnailRowsAndFiles(t *testing.T) {
	root := t.TempDir()
	service := newLibraryService(nil)
	t.Cleanup(service.Close)
	if _, err := service.Ready(readyOptions{
		DatabasePath:       filepath.Join(root, "state", "library.sqlite"),
		ThumbnailCachePath: filepath.Join(root, "state", "thumbs"),
	}); err != nil {
		t.Fatal(err)
	}

	t.Run("RemoveSource", func(t *testing.T) {
		sourceRoot := filepath.Join(root, "source-to-remove")
		if err := os.MkdirAll(sourceRoot, 0o755); err != nil {
			t.Fatal(err)
		}
		writePNG(t, filepath.Join(sourceRoot, "source-image.png"))
		source, err := service.AddSource(sourceRoot)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := service.ScanSource(source.ID); err != nil {
			t.Fatal(err)
		}
		result, err := service.Query(queryOptions{SourceID: source.ID, Limit: 10})
		if err != nil || result.Total != 1 {
			t.Fatalf("query=%#v err=%v", result, err)
		}
		item := result.Items[0]
		thumb, err := service.Thumbnail(thumbnailRequest{ItemID: item.ID, Size: 96})
		if err != nil || !thumb.OK {
			t.Fatalf("thumbnail=%#v err=%v", thumb, err)
		}
		removed, err := service.RemoveSource(source.ID)
		if err != nil || !removed {
			t.Fatalf("removed=%v err=%v", removed, err)
		}
		assertThumbnailRemoved(t, service, item.ID, thumb.Output)
	})

	t.Run("RemoveAddedItems", func(t *testing.T) {
		imagePath := filepath.Join(root, "added-image.png")
		writePNG(t, imagePath)
		items, err := service.AddFiles([]string{imagePath})
		if err != nil || len(items) != 1 {
			t.Fatalf("items=%#v err=%v", items, err)
		}
		item := items[0]
		thumb, err := service.Thumbnail(thumbnailRequest{ItemID: item.ID, Size: 96})
		if err != nil || !thumb.OK {
			t.Fatalf("thumbnail=%#v err=%v", thumb, err)
		}
		removed, err := service.RemoveAddedItems([]string{item.ID})
		if err != nil || removed != 1 {
			t.Fatalf("removed=%d err=%v", removed, err)
		}
		assertThumbnailRemoved(t, service, item.ID, thumb.Output)
	})

	t.Run("RemoveMissingItems", func(t *testing.T) {
		sourceRoot := filepath.Join(root, "source-with-missing")
		if err := os.MkdirAll(sourceRoot, 0o755); err != nil {
			t.Fatal(err)
		}
		imagePath := filepath.Join(sourceRoot, "soon-missing.png")
		writePNG(t, imagePath)
		source, err := service.AddSource(sourceRoot)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := service.ScanSource(source.ID); err != nil {
			t.Fatal(err)
		}
		result, err := service.Query(queryOptions{SourceID: source.ID, Limit: 10})
		if err != nil || result.Total != 1 {
			t.Fatalf("query=%#v err=%v", result, err)
		}
		item := result.Items[0]
		if removed, err := service.RemoveMissingItems([]string{item.ID}); err != nil || removed != 0 {
			t.Fatalf("available item was removed: removed=%d err=%v", removed, err)
		}
		if err := os.Remove(imagePath); err != nil {
			t.Fatal(err)
		}
		if _, err := service.ScanSource(source.ID); err != nil {
			t.Fatal(err)
		}
		missing, err := service.GetItem(item.ID)
		if err != nil || missing == nil || missing.Availability != "missing" {
			t.Fatalf("missing item=%#v err=%v", missing, err)
		}
		removed, err := service.RemoveMissingItems([]string{item.ID})
		if err != nil || removed != 1 {
			t.Fatalf("removed=%d err=%v", removed, err)
		}
		gone, err := service.GetItem(item.ID)
		if err != nil || gone != nil {
			t.Fatalf("item still present=%#v err=%v", gone, err)
		}
		var thumbnailRows int
		if err := service.db.QueryRow(`SELECT COUNT(*) FROM thumbnails WHERE item_id=?`, item.ID).Scan(&thumbnailRows); err != nil || thumbnailRows != 0 {
			t.Fatalf("thumbnail rows=%d err=%v", thumbnailRows, err)
		}
		var sourceCount int
		if err := service.db.QueryRow(`SELECT item_count FROM sources WHERE id=?`, source.ID).Scan(&sourceCount); err != nil || sourceCount != 0 {
			t.Fatalf("source item_count=%d err=%v", sourceCount, err)
		}
	})
}

func TestRemoveSourceRollsBackEveryRelatedTableOnDeleteFailure(t *testing.T) {
	root := t.TempDir()
	sourceRoot := filepath.Join(root, "source-with-forced-delete-failure")
	if err := os.MkdirAll(sourceRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	writePNG(t, filepath.Join(sourceRoot, "source-image.png"))

	service := newLibraryService(nil)
	t.Cleanup(service.Close)
	if _, err := service.Ready(readyOptions{
		DatabasePath:       filepath.Join(root, "state", "library.sqlite"),
		ThumbnailCachePath: filepath.Join(root, "state", "thumbs"),
	}); err != nil {
		t.Fatal(err)
	}
	source, err := service.AddSource(sourceRoot)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.ScanSource(source.ID); err != nil {
		t.Fatal(err)
	}
	result, err := service.Query(queryOptions{SourceID: source.ID, Limit: 10})
	if err != nil || result.Total != 1 {
		t.Fatalf("query=%#v err=%v", result, err)
	}
	item := result.Items[0]
	thumb, err := service.Thumbnail(thumbnailRequest{ItemID: item.ID, Size: 96})
	if err != nil || !thumb.OK {
		t.Fatalf("thumbnail=%#v err=%v", thumb, err)
	}
	if _, err := service.RecordActivity(activityInput{ItemID: item.ID, ActionKind: "previewed"}); err != nil {
		t.Fatal(err)
	}
	if _, err := service.db.Exec(`CREATE TEMP TRIGGER force_item_delete_failure
		BEFORE DELETE ON items BEGIN SELECT RAISE(ABORT, 'forced delete failure'); END`); err != nil {
		t.Fatal(err)
	}

	removed, err := service.RemoveSource(source.ID)
	if err == nil || removed {
		t.Fatalf("removed=%v err=%v, want a transactional delete error", removed, err)
	}

	checks := []struct {
		name  string
		query string
		arg   string
	}{
		{"source", `SELECT COUNT(*) FROM sources WHERE id=?`, source.ID},
		{"item", `SELECT COUNT(*) FROM items WHERE id=?`, item.ID},
		{"search row", `SELECT COUNT(*) FROM items_fts WHERE item_id=?`, item.ID},
		{"recent activity", `SELECT COUNT(*) FROM recent_activity WHERE item_id=?`, item.ID},
		{"thumbnail", `SELECT COUNT(*) FROM thumbnails WHERE item_id=?`, item.ID},
	}
	for _, check := range checks {
		var count int
		if err := service.db.QueryRow(check.query, check.arg).Scan(&count); err != nil {
			t.Fatalf("%s count: %v", check.name, err)
		}
		if count != 1 {
			t.Fatalf("%s count=%d, want 1 after rollback", check.name, count)
		}
	}
	if _, err := os.Stat(thumb.Output); err != nil {
		t.Fatalf("thumbnail file was removed despite rollback: %v", err)
	}
	var removalChanges int
	if err := service.db.QueryRow(`SELECT COUNT(*) FROM change_journal WHERE kind='source-removed'`).Scan(&removalChanges); err != nil {
		t.Fatal(err)
	}
	if removalChanges != 0 {
		t.Fatalf("source-removal journal rows=%d, want 0 after rollback", removalChanges)
	}
}

func TestRemoveAddedItemsReportsNothingRemovedWhenADeleteFails(t *testing.T) {
	root := t.TempDir()
	imagePath := filepath.Join(root, "added-image.png")
	writePNG(t, imagePath)

	service := newLibraryService(nil)
	t.Cleanup(service.Close)
	if _, err := service.Ready(readyOptions{
		DatabasePath:       filepath.Join(root, "state", "library.sqlite"),
		ThumbnailCachePath: filepath.Join(root, "state", "thumbs"),
	}); err != nil {
		t.Fatal(err)
	}
	items, err := service.AddFiles([]string{imagePath})
	if err != nil || len(items) != 1 {
		t.Fatalf("items=%#v err=%v", items, err)
	}
	item := items[0]
	thumb, err := service.Thumbnail(thumbnailRequest{ItemID: item.ID, Size: 96})
	if err != nil || !thumb.OK {
		t.Fatalf("thumbnail=%#v err=%v", thumb, err)
	}
	if _, err := service.db.Exec(`CREATE TEMP TRIGGER force_added_item_delete_failure
		BEFORE DELETE ON items BEGIN SELECT RAISE(ABORT, 'forced delete failure'); END`); err != nil {
		t.Fatal(err)
	}

	removed, err := service.RemoveAddedItems([]string{item.ID})
	if err == nil || removed != 0 {
		t.Fatalf("removed=%d err=%v, want a transactional delete error", removed, err)
	}

	checks := []struct {
		name  string
		query string
	}{
		{"item", `SELECT COUNT(*) FROM items WHERE id=?`},
		{"search row", `SELECT COUNT(*) FROM items_fts WHERE item_id=?`},
		{"thumbnail", `SELECT COUNT(*) FROM thumbnails WHERE item_id=?`},
	}
	for _, check := range checks {
		var count int
		if err := service.db.QueryRow(check.query, item.ID).Scan(&count); err != nil {
			t.Fatalf("%s count: %v", check.name, err)
		}
		if count != 1 {
			t.Fatalf("%s count=%d, want 1 after rollback", check.name, count)
		}
	}
	if _, err := os.Stat(thumb.Output); err != nil {
		t.Fatalf("thumbnail file was removed despite rollback: %v", err)
	}
	var removalChanges int
	if err := service.db.QueryRow(`SELECT COUNT(*) FROM change_journal WHERE kind='items-removed'`).Scan(&removalChanges); err != nil {
		t.Fatal(err)
	}
	if removalChanges != 0 {
		t.Fatalf("items-removed journal rows=%d, want 0 after rollback", removalChanges)
	}
}

func TestScanSourceRecordsFailureInsteadOfLeavingTheSourceIndexing(t *testing.T) {
	root := t.TempDir()
	sourceRoot := filepath.Join(root, "source-with-forced-scan-failure")
	if err := os.MkdirAll(sourceRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	writePNG(t, filepath.Join(sourceRoot, "slide.png"))

	service := newLibraryService(nil)
	t.Cleanup(service.Close)
	if _, err := service.Ready(readyOptions{
		DatabasePath:       filepath.Join(root, "state", "library.sqlite"),
		ThumbnailCachePath: filepath.Join(root, "state", "thumbs"),
	}); err != nil {
		t.Fatal(err)
	}
	source, err := service.AddSource(sourceRoot)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.ScanSource(source.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := service.db.Exec(`CREATE TEMP TRIGGER force_scan_failure
		BEFORE UPDATE ON items BEGIN SELECT RAISE(ABORT, 'forced scan failure'); END`); err != nil {
		t.Fatal(err)
	}

	if _, err := service.ScanSource(source.ID); err == nil {
		t.Fatal("want an error from a scan that cannot write its results")
	}

	var status, sourceError string
	if err := service.db.QueryRow(`SELECT status, error FROM sources WHERE id=?`, source.ID).
		Scan(&status, &sourceError); err != nil {
		t.Fatal(err)
	}
	if status != "error" || sourceError == "" {
		t.Fatalf("source status=%q error=%q, want a recorded failure", status, sourceError)
	}
}

func TestLibraryWatcherFindsFilesAddedWhileRunning(t *testing.T) {
	root := t.TempDir()
	sourceRoot := filepath.Join(root, "watched")
	if err := os.MkdirAll(sourceRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	service := newLibraryService(nil)
	t.Cleanup(service.Close)
	if _, err := service.Ready(readyOptions{
		DatabasePath:       filepath.Join(root, "state", "library.sqlite"),
		ThumbnailCachePath: filepath.Join(root, "state", "thumbs"),
	}); err != nil {
		t.Fatal(err)
	}
	source, err := service.AddSource(sourceRoot)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.ScanSource(source.ID); err != nil {
		t.Fatal(err)
	}

	newFolder := filepath.Join(sourceRoot, "new-folder")
	if err := os.Mkdir(newFolder, 0o755); err != nil {
		t.Fatal(err)
	}
	writePNG(t, filepath.Join(newFolder, "added-while-running.png"))
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		result, queryErr := service.Query(queryOptions{SourceID: source.ID, Query: "added-while-running", Limit: 10})
		if queryErr == nil && result.Total == 1 {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("watched file did not appear without a manual rescan")
}

func TestDroppedPathsAreClassifiedWithoutFolderProbeErrors(t *testing.T) {
	root := t.TempDir()
	folder := filepath.Join(root, "folder-source")
	if err := os.Mkdir(folder, 0o755); err != nil {
		t.Fatal(err)
	}
	looseImage := filepath.Join(root, "loose.png")
	writePNG(t, looseImage)
	unsupported := filepath.Join(root, "notes.txt")
	if err := os.WriteFile(unsupported, []byte("ignore me"), 0o644); err != nil {
		t.Fatal(err)
	}

	service := newLibraryService(nil)
	t.Cleanup(service.Close)
	if _, err := service.Ready(readyOptions{
		DatabasePath:       filepath.Join(root, "state", "library.sqlite"),
		ThumbnailCachePath: filepath.Join(root, "state", "thumbs"),
	}); err != nil {
		t.Fatal(err)
	}
	result, err := service.AddDroppedPaths([]string{folder, looseImage, unsupported})
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Sources) != 1 {
		t.Fatalf("sources=%d", len(result.Sources))
	}
	if len(result.Items) != 1 || result.Items[0].FileName != "loose.png" {
		t.Fatalf("items=%#v", result.Items)
	}
}

func TestAddFilesReturnsErrorWhenNothingCanBeAdded(t *testing.T) {
	root := t.TempDir()
	service := newLibraryService(nil)
	t.Cleanup(service.Close)
	if _, err := service.Ready(readyOptions{
		DatabasePath:       filepath.Join(root, "state", "library.sqlite"),
		ThumbnailCachePath: filepath.Join(root, "state", "thumbs"),
	}); err != nil {
		t.Fatal(err)
	}

	items, err := service.AddFiles([]string{"", filepath.Join(root, "missing.png")})
	if err == nil {
		t.Fatalf("items=%#v, want an error when every path fails", items)
	}
	var count int
	if queryErr := service.db.QueryRow(`SELECT COUNT(*) FROM items WHERE source_id=?`, addedFilesSourceID).Scan(&count); queryErr != nil {
		t.Fatal(queryErr)
	}
	if count != 0 {
		t.Fatalf("added-files rows = %d, want 0", count)
	}
}

func TestRecordActivityUsesRequestedSourceForDuplicatePath(t *testing.T) {
	root := t.TempDir()
	sourceRoot := filepath.Join(root, "source")
	if err := os.MkdirAll(sourceRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	imagePath := filepath.Join(sourceRoot, "shared.png")
	writePNG(t, imagePath)

	service := newLibraryService(nil)
	t.Cleanup(service.Close)
	if _, err := service.Ready(readyOptions{
		DatabasePath:       filepath.Join(root, "state", "library.sqlite"),
		ThumbnailCachePath: filepath.Join(root, "state", "thumbs"),
	}); err != nil {
		t.Fatal(err)
	}
	source, err := service.AddSource(sourceRoot)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.ScanSource(source.ID); err != nil {
		t.Fatal(err)
	}
	folderItems, err := service.Query(queryOptions{SourceID: source.ID, Limit: 10})
	if err != nil || len(folderItems.Items) != 1 {
		t.Fatalf("folder items=%#v err=%v", folderItems, err)
	}
	addedItems, err := service.AddFiles([]string{imagePath})
	if err != nil || len(addedItems) != 1 {
		t.Fatalf("added items=%#v err=%v", addedItems, err)
	}

	activity, err := service.RecordActivity(activityInput{
		SourceID:   source.ID,
		LocalPath:  imagePath,
		ActionKind: "previewed",
	})
	if err != nil || activity == nil || activity.ItemID != folderItems.Items[0].ID {
		t.Fatalf("source-specific activity=%#v err=%v", activity, err)
	}

	activity, err = service.RecordActivity(activityInput{LocalPath: imagePath, ActionKind: "previewed"})
	if err != nil || activity == nil || activity.ItemID != addedItems[0].ID {
		t.Fatalf("default duplicate-path activity=%#v err=%v", activity, err)
	}
}

func TestWatcherErrorSchedulesImmediateSourceRescan(t *testing.T) {
	root := t.TempDir()
	sourceRoot := filepath.Join(root, "source")
	if err := os.MkdirAll(sourceRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	service := newLibraryService(nil)
	t.Cleanup(service.Close)
	if _, err := service.Ready(readyOptions{
		DatabasePath:       filepath.Join(root, "state", "library.sqlite"),
		ThumbnailCachePath: filepath.Join(root, "state", "thumbs"),
	}); err != nil {
		t.Fatal(err)
	}
	source, err := service.AddSource(sourceRoot)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.ScanSource(source.ID); err != nil {
		t.Fatal(err)
	}
	if err := service.watcher.Close(); err != nil {
		t.Fatal(err)
	}

	imagePath := filepath.Join(sourceRoot, "recovered.png")
	writePNG(t, imagePath)
	service.recoverFromWatcherError()

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		result, queryErr := service.Query(queryOptions{SourceID: source.ID, Query: "recovered", Limit: 10})
		if queryErr == nil && result.Total == 1 {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatal("watcher error recovery did not rescan the source")
}

func TestPromotingRecentItemRemovesThumbnailRowsAndFiles(t *testing.T) {
	root := t.TempDir()
	imagePath := filepath.Join(root, "promoted.png")
	writePNG(t, imagePath)
	service := newLibraryService(nil)
	t.Cleanup(service.Close)
	if _, err := service.Ready(readyOptions{
		DatabasePath:       filepath.Join(root, "state", "library.sqlite"),
		ThumbnailCachePath: filepath.Join(root, "state", "thumbs"),
	}); err != nil {
		t.Fatal(err)
	}
	activity, err := service.RecordActivity(activityInput{LocalPath: imagePath, ActionKind: "previewed"})
	if err != nil || activity == nil {
		t.Fatalf("activity=%#v err=%v", activity, err)
	}
	thumb, err := service.Thumbnail(thumbnailRequest{ItemID: activity.ItemID, Size: 96})
	if err != nil || !thumb.OK {
		t.Fatalf("thumbnail=%#v err=%v", thumb, err)
	}
	items, err := service.AddFiles([]string{imagePath})
	if err != nil || len(items) != 1 {
		t.Fatalf("items=%#v err=%v", items, err)
	}
	assertThumbnailRemoved(t, service, activity.ItemID, thumb.Output)
}

func TestAddFilesRollsBackOneFailedPromotionBeforeCommittingAnotherFile(t *testing.T) {
	root := t.TempDir()
	failedPath := filepath.Join(root, "promotion-fails.png")
	successPath := filepath.Join(root, "promotion-succeeds.png")
	writePNG(t, failedPath)
	writePNG(t, successPath)

	service := newLibraryService(nil)
	t.Cleanup(service.Close)
	if _, err := service.Ready(readyOptions{
		DatabasePath:       filepath.Join(root, "state", "library.sqlite"),
		ThumbnailCachePath: filepath.Join(root, "state", "thumbs"),
	}); err != nil {
		t.Fatal(err)
	}
	activity, err := service.RecordActivity(activityInput{
		LocalPath:  failedPath,
		ActionKind: "previewed",
	})
	if err != nil || activity == nil {
		t.Fatalf("activity=%#v err=%v", activity, err)
	}
	thumb, err := service.Thumbnail(thumbnailRequest{ItemID: activity.ItemID, Size: 96})
	if err != nil || !thumb.OK {
		t.Fatalf("thumbnail=%#v err=%v", thumb, err)
	}
	if _, err := service.db.Exec(`CREATE TEMP TRIGGER force_one_added_file_failure
		BEFORE INSERT ON items
		WHEN NEW.source_id='added-files' AND NEW.file_name='promotion-fails.png'
		BEGIN SELECT RAISE(ABORT, 'forced promotion failure'); END`); err != nil {
		t.Fatal(err)
	}

	items, err := service.AddFiles([]string{failedPath, successPath})
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 1 || items[0].FileName != "promotion-succeeds.png" {
		t.Fatalf("items=%#v, want only the successful file", items)
	}

	var recentItemCount, recentActivityCount, recentThumbnailCount int
	if err := service.db.QueryRow(`SELECT COUNT(*) FROM items WHERE id=? AND source_id=? AND transient=1`, activity.ItemID, recentSourceID).Scan(&recentItemCount); err != nil {
		t.Fatal(err)
	}
	if err := service.db.QueryRow(`SELECT COUNT(*) FROM recent_activity WHERE item_id=?`, activity.ItemID).Scan(&recentActivityCount); err != nil {
		t.Fatal(err)
	}
	if err := service.db.QueryRow(`SELECT COUNT(*) FROM thumbnails WHERE item_id=?`, activity.ItemID).Scan(&recentThumbnailCount); err != nil {
		t.Fatal(err)
	}
	if recentItemCount != 1 || recentActivityCount != 1 || recentThumbnailCount != 1 {
		t.Fatalf(
			"failed promotion leaked changes: item=%d activity=%d thumbnail=%d",
			recentItemCount,
			recentActivityCount,
			recentThumbnailCount,
		)
	}
	if _, err := os.Stat(thumb.Output); err != nil {
		t.Fatalf("failed promotion removed its thumbnail file: %v", err)
	}
	var failedAddedCount int
	if err := service.db.QueryRow(`SELECT COUNT(*) FROM items WHERE source_id=? AND path_key=?`, addedFilesSourceID, pathKey(failedPath)).Scan(&failedAddedCount); err != nil {
		t.Fatal(err)
	}
	if failedAddedCount != 0 {
		t.Fatalf("failed Added Files row count=%d, want 0", failedAddedCount)
	}
}

func TestRecentEvictionRemovesThumbnailRowsAndFiles(t *testing.T) {
	root := t.TempDir()
	victimPath := filepath.Join(root, "victim.png")
	triggerPath := filepath.Join(root, "trigger.png")
	writePNG(t, victimPath)
	writePNG(t, triggerPath)
	service := newLibraryService(nil)
	t.Cleanup(service.Close)
	if _, err := service.Ready(readyOptions{
		DatabasePath:       filepath.Join(root, "state", "library.sqlite"),
		ThumbnailCachePath: filepath.Join(root, "state", "thumbs"),
	}); err != nil {
		t.Fatal(err)
	}
	victim, err := service.RecordActivity(activityInput{LocalPath: victimPath, ActionKind: "previewed"})
	if err != nil || victim == nil {
		t.Fatalf("victim=%#v err=%v", victim, err)
	}
	thumb, err := service.Thumbnail(thumbnailRequest{ItemID: victim.ItemID, Size: 96})
	if err != nil || !thumb.OK {
		t.Fatalf("thumbnail=%#v err=%v", thumb, err)
	}
	if _, err := service.db.Exec(`UPDATE recent_activity SET last_used_at='0000-01-01T00:00:00Z' WHERE item_id=?`, victim.ItemID); err != nil {
		t.Fatal(err)
	}
	baseTime := time.Now().Add(time.Minute)
	for index := 0; index < maxRecentItems-1; index++ {
		id := newID()
		localPath := filepath.Join(root, "synthetic", id+".png")
		_, err = service.db.Exec(`INSERT INTO items(id,source_id,provider_item_id,parent_id,kind,display_name,file_name,mime_type,size_bytes,modified_at,content_identity,availability,local_path,path_key,transient)
			VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)`, id, recentSourceID, localPath, "", "image", id, id+".png", "image/png", 1,
			baseTime.Format(time.RFC3339Nano), "synthetic", "available", localPath, pathKey(localPath))
		if err != nil {
			t.Fatal(err)
		}
		_, err = service.db.Exec(`INSERT INTO recent_activity(item_id,action_kind,project_id,last_used_at,retention_state) VALUES(?,?,?,?,?)`,
			id, "previewed", "", baseTime.Add(time.Duration(index)*time.Second).Format(time.RFC3339Nano), "transient")
		if err != nil {
			t.Fatal(err)
		}
	}
	time.Sleep(2 * time.Millisecond)
	trigger, err := service.RecordActivity(activityInput{LocalPath: triggerPath, ActionKind: "previewed"})
	if err != nil {
		t.Fatal(err)
	}
	var recentCount int
	var victimActivityCount int
	if err := service.db.QueryRow(`SELECT COUNT(*) FROM recent_activity`).Scan(&recentCount); err != nil {
		t.Fatal(err)
	}
	if err := service.db.QueryRow(`SELECT COUNT(*) FROM recent_activity WHERE item_id=?`, victim.ItemID).Scan(&victimActivityCount); err != nil {
		t.Fatal(err)
	}
	if recentCount != maxRecentItems || victimActivityCount != 0 {
		var triggerActivityCount int
		_ = service.db.QueryRow(`SELECT COUNT(*) FROM recent_activity WHERE item_id=?`, trigger.ItemID).Scan(&triggerActivityCount)
		t.Fatalf("recent count=%d victim activity count=%d trigger activity count=%d", recentCount, victimActivityCount, triggerActivityCount)
	}
	assertThumbnailRemoved(t, service, victim.ItemID, thumb.Output)
}

func TestScanSourceReconcilesFilesCreatedAndDeletedDuringWalk(t *testing.T) {
	root := t.TempDir()
	sourceRoot := filepath.Join(root, "source")
	dirA := filepath.Join(sourceRoot, "a-first")
	dirB := filepath.Join(sourceRoot, "b-second")
	for _, dir := range []string{dirA, dirB} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	deletedDuringWalk := filepath.Join(dirA, "deleted-during-walk.png")
	createdDuringWalk := filepath.Join(dirA, "created-during-walk.png")
	steadyFile := filepath.Join(dirB, "steady.png")
	writePNG(t, deletedDuringWalk)
	writePNG(t, steadyFile)

	service := newLibraryService(nil)
	t.Cleanup(service.Close)
	if _, err := service.Ready(readyOptions{
		DatabasePath:       filepath.Join(root, "state", "library.sqlite"),
		ThumbnailCachePath: filepath.Join(root, "state", "thumbs"),
	}); err != nil {
		t.Fatal(err)
	}

	var mutated atomic.Bool
	service.walkDir = func(walkRoot string, visit fs.WalkDirFunc) error {
		return filepath.WalkDir(walkRoot, func(localPath string, entry fs.DirEntry, walkErr error) error {
			if localPath == steadyFile && mutated.CompareAndSwap(false, true) {
				// dirA has already been listed by WalkDir; mutate it before the scan commits.
				if err := os.Remove(deletedDuringWalk); err != nil {
					t.Errorf("remove during walk: %v", err)
				}
				writePNG(t, createdDuringWalk)
			}
			return visit(localPath, entry, walkErr)
		})
	}

	source, err := service.AddSource(sourceRoot)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.ScanSource(source.ID); err != nil {
		t.Fatal(err)
	}

	available, err := service.Query(queryOptions{
		SourceID:     source.ID,
		Availability: "available",
		Limit:        20,
	})
	if err != nil {
		t.Fatal(err)
	}
	names := make(map[string]bool, len(available.Items))
	for _, item := range available.Items {
		names[item.FileName] = true
	}
	if !names["created-during-walk.png"] {
		t.Fatalf("file created after its directory was listed is missing: %#v", available.Items)
	}
	if names["deleted-during-walk.png"] {
		t.Fatalf("file deleted after being walked was committed as available: %#v", available.Items)
	}
}

func TestNotificationsDoNotHoldServiceLock(t *testing.T) {
	root := t.TempDir()
	sourceRoot := filepath.Join(root, "source")
	if err := os.MkdirAll(sourceRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	writePNG(t, filepath.Join(sourceRoot, "item.png"))

	var blockNotify atomic.Bool
	notifyEntered := make(chan struct{})
	releaseNotify := make(chan struct{})
	var notifyOnce sync.Once
	service := newLibraryService(func(change changeRecord) {
		if blockNotify.Load() && change.Kind == "source-scanned" {
			notifyOnce.Do(func() {
				close(notifyEntered)
				<-releaseNotify
			})
		}
	})
	t.Cleanup(service.Close)
	if _, err := service.Ready(readyOptions{
		DatabasePath:       filepath.Join(root, "state", "library.sqlite"),
		ThumbnailCachePath: filepath.Join(root, "state", "thumbs"),
	}); err != nil {
		t.Fatal(err)
	}
	source, err := service.AddSource(sourceRoot)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.ScanSource(source.ID); err != nil {
		t.Fatal(err)
	}

	blockNotify.Store(true)
	scanDone := make(chan error, 1)
	go func() {
		_, scanErr := service.ScanSource(source.ID)
		scanDone <- scanErr
	}()
	<-notifyEntered

	queryDone := make(chan error, 1)
	go func() {
		_, queryErr := service.Query(queryOptions{SourceID: source.ID, Limit: 10})
		queryDone <- queryErr
	}()

	select {
	case queryErr := <-queryDone:
		if queryErr != nil {
			close(releaseNotify)
			<-scanDone
			t.Fatal(queryErr)
		}
	case <-time.After(time.Second):
		close(releaseNotify)
		<-scanDone
		t.Fatal("Query stalled while notifyChange was writing")
	}

	close(releaseNotify)
	if scanErr := <-scanDone; scanErr != nil {
		t.Fatal(scanErr)
	}
}

func TestFTSQuerySkipsPunctuationOnlyTokens(t *testing.T) {
	if got := ftsQuery("Amazing Grace - Acoustic & Live"); got != `"Amazing"* AND "Grace"* AND "Acoustic"* AND "Live"*` {
		t.Fatalf("ftsQuery() = %q", got)
	}
	if got := ftsQuery("- & !"); got != "" {
		t.Fatalf("ftsQuery(punctuation only) = %q, want empty", got)
	}
}

func insertTestFolderSource(t *testing.T, service *libraryService, id, name, root string) {
	t.Helper()
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	writePNG(t, filepath.Join(root, name+".png"))
	if _, err := service.db.Exec(`INSERT INTO sources(id,provider_type,display_name,root_locator,root_key,enabled,status,capabilities_json)
		VALUES(?,'local-folder',?,?,?,1,'ready',?)`, id, name, root, pathKey(root), capabilitiesJSON()); err != nil {
		t.Fatal(err)
	}
}

func TestDifferentSourcesScanInParallel(t *testing.T) {
	service := newRefreshTestService(t)
	root := t.TempDir()
	slowRoot := filepath.Join(root, "slow")
	fastRoot := filepath.Join(root, "fast")
	insertTestFolderSource(t, service, "slow", "Slow", slowRoot)
	insertTestFolderSource(t, service, "fast", "Fast", fastRoot)

	slowEntered := make(chan struct{})
	releaseSlow := make(chan struct{})
	var slowOnce sync.Once
	originalWalk := service.walkDir
	service.walkDir = func(walkRoot string, visit fs.WalkDirFunc) error {
		if walkRoot == slowRoot {
			slowOnce.Do(func() { close(slowEntered) })
			<-releaseSlow
		}
		return originalWalk(walkRoot, visit)
	}

	slowDone := make(chan error, 1)
	go func() {
		_, err := service.ScanSource("slow")
		slowDone <- err
	}()
	<-slowEntered

	fastDone := make(chan error, 1)
	go func() {
		_, err := service.ScanSource("fast")
		fastDone <- err
	}()

	select {
	case err := <-fastDone:
		if err != nil {
			close(releaseSlow)
			<-slowDone
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		close(releaseSlow)
		<-slowDone
		t.Fatal("fast source scan was blocked by slow source scan")
	}

	close(releaseSlow)
	if err := <-slowDone; err != nil {
		t.Fatal(err)
	}
	snapshot, err := service.Snapshot()
	if err != nil {
		t.Fatal(err)
	}
	counts := map[string]int64{}
	for _, source := range snapshot.Sources {
		counts[source.ID] = source.ItemCount
	}
	if counts["slow"] != 1 || counts["fast"] != 1 {
		t.Fatalf("expected both sources indexed, got counts=%#v", counts)
	}
}

func TestSameSourceScansRemainSerialized(t *testing.T) {
	service := newRefreshTestService(t)
	sourceRoot := filepath.Join(t.TempDir(), "single")
	insertTestFolderSource(t, service, "single", "Single", sourceRoot)

	var active, maxActive atomic.Int64
	originalWalk := service.walkDir
	service.walkDir = func(walkRoot string, visit fs.WalkDirFunc) error {
		current := active.Add(1)
		for {
			prev := maxActive.Load()
			if current <= prev || maxActive.CompareAndSwap(prev, current) {
				break
			}
		}
		defer active.Add(-1)
		time.Sleep(40 * time.Millisecond)
		return originalWalk(walkRoot, visit)
	}

	var wg sync.WaitGroup
	errs := make([]error, 2)
	for i := range 2 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			_, errs[idx] = service.ScanSource("single")
		}(i)
	}
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Fatalf("scan %d failed: %v", i, err)
		}
	}
	if got := maxActive.Load(); got != 1 {
		t.Fatalf("concurrent walks for same source = %d, want 1", got)
	}
}

func TestRefreshAllBoundsConcurrentSourceScans(t *testing.T) {
	const totalSources = 6
	service := newRefreshTestService(t)
	root := t.TempDir()
	for i := range totalSources {
		id := fmt.Sprintf("src-%d", i)
		insertTestFolderSource(t, service, id, id, filepath.Join(root, id))
	}

	var (
		active    atomic.Int64
		maxActive atomic.Int64
		seenMu    sync.Mutex
		seenRoots = make(map[string]bool, totalSources)
	)
	entered := make(chan struct{}, totalSources)
	release := make(chan struct{})
	originalWalk := service.walkDir
	service.walkDir = func(walkRoot string, visit fs.WalkDirFunc) error {
		current := active.Add(1)
		for {
			prev := maxActive.Load()
			if current <= prev || maxActive.CompareAndSwap(prev, current) {
				break
			}
		}
		defer active.Add(-1)

		seenMu.Lock()
		first := !seenRoots[walkRoot]
		seenRoots[walkRoot] = true
		seenMu.Unlock()
		if first {
			entered <- struct{}{}
			<-release
		}
		return originalWalk(walkRoot, visit)
	}

	type refreshResult struct {
		snapshot snapshotResult
		err      error
	}
	done := make(chan refreshResult, 1)
	go func() {
		snapshot, err := service.RefreshAll()
		done <- refreshResult{snapshot: snapshot, err: err}
	}()

	for i := range maxConcurrentSourceScans {
		select {
		case <-entered:
		case <-time.After(2 * time.Second):
			close(release)
			<-done
			t.Fatalf("expected %d concurrent walks, only observed %d", maxConcurrentSourceScans, i)
		}
	}
	select {
	case <-entered:
		close(release)
		<-done
		t.Fatalf("more than %d source scans ran concurrently", maxConcurrentSourceScans)
	case <-time.After(100 * time.Millisecond):
	}
	close(release)

	res := <-done
	if res.err != nil {
		t.Fatal(res.err)
	}
	if got := maxActive.Load(); got != maxConcurrentSourceScans {
		t.Fatalf("max concurrent source scans = %d, want %d", got, maxConcurrentSourceScans)
	}
	readyFolders := 0
	for _, source := range res.snapshot.Sources {
		if source.ID == addedFilesSourceID {
			continue
		}
		if source.Status != "ready" || source.ItemCount != 1 {
			t.Fatalf("source %s not ready with 1 item: %#v", source.ID, source)
		}
		readyFolders++
	}
	if readyFolders != totalSources {
		t.Fatalf("ready folder sources = %d, want %d", readyFolders, totalSources)
	}
}

func TestConcurrentScanSourceCallsAreBoundedBySemaphore(t *testing.T) {
	const totalSources = 6
	service := newRefreshTestService(t)
	root := t.TempDir()
	ids := make([]string, totalSources)
	for i := range totalSources {
		id := fmt.Sprintf("sem-%d", i)
		ids[i] = id
		insertTestFolderSource(t, service, id, id, filepath.Join(root, id))
	}

	var (
		active    atomic.Int64
		maxActive atomic.Int64
		seenMu    sync.Mutex
		seenRoots = make(map[string]bool, totalSources)
	)
	entered := make(chan struct{}, totalSources)
	release := make(chan struct{})
	originalWalk := service.walkDir
	service.walkDir = func(walkRoot string, visit fs.WalkDirFunc) error {
		current := active.Add(1)
		for {
			prev := maxActive.Load()
			if current <= prev || maxActive.CompareAndSwap(prev, current) {
				break
			}
		}
		defer active.Add(-1)

		seenMu.Lock()
		first := !seenRoots[walkRoot]
		seenRoots[walkRoot] = true
		seenMu.Unlock()
		if first {
			entered <- struct{}{}
			<-release
		}
		return originalWalk(walkRoot, visit)
	}

	errs := make([]error, totalSources)
	var wg sync.WaitGroup
	for i, id := range ids {
		wg.Add(1)
		go func(idx int, sourceID string) {
			defer wg.Done()
			_, errs[idx] = service.ScanSource(sourceID)
		}(i, id)
	}

	for i := range maxConcurrentSourceScans {
		select {
		case <-entered:
		case <-time.After(2 * time.Second):
			close(release)
			wg.Wait()
			t.Fatalf("expected %d concurrent walks, only observed %d", maxConcurrentSourceScans, i)
		}
	}
	select {
	case <-entered:
		close(release)
		wg.Wait()
		t.Fatalf("more than %d direct ScanSource calls ran concurrently", maxConcurrentSourceScans)
	case <-time.After(100 * time.Millisecond):
	}
	close(release)
	wg.Wait()

	for i, err := range errs {
		if err != nil {
			t.Fatalf("ScanSource(%s) failed: %v", ids[i], err)
		}
	}
	if got := maxActive.Load(); got != maxConcurrentSourceScans {
		t.Fatalf("max concurrent ScanSource calls = %d, want %d", got, maxConcurrentSourceScans)
	}
}

func TestRefreshAllIgnoresSourceRemovedMidRefresh(t *testing.T) {
	service := newRefreshTestService(t)
	root := t.TempDir()
	keepRoot := filepath.Join(root, "keep")
	removedRoot := filepath.Join(root, "removed")
	insertTestFolderSource(t, service, "keep", "Keep", keepRoot)
	insertTestFolderSource(t, service, "removed", "Removed", removedRoot)

	removedEntered := make(chan struct{})
	releaseRemoved := make(chan struct{})
	var enteredOnce sync.Once
	originalWalk := service.walkDir
	service.walkDir = func(walkRoot string, visit fs.WalkDirFunc) error {
		if walkRoot == removedRoot {
			enteredOnce.Do(func() { close(removedEntered) })
			<-releaseRemoved
		}
		return originalWalk(walkRoot, visit)
	}

	type refreshResult struct {
		snapshot snapshotResult
		err      error
	}
	done := make(chan refreshResult, 1)
	go func() {
		snapshot, err := service.RefreshAll()
		done <- refreshResult{snapshot: snapshot, err: err}
	}()

	<-removedEntered
	removed, err := service.RemoveSource("removed")
	if err != nil || !removed {
		close(releaseRemoved)
		<-done
		t.Fatalf("RemoveSource(removed) = (%v, %v)", removed, err)
	}
	close(releaseRemoved)

	res := <-done
	if res.err != nil {
		t.Fatalf("RefreshAll returned error for source removed mid-refresh: %v", res.err)
	}
	var foundKeep bool
	for _, source := range res.snapshot.Sources {
		if source.ID == "removed" {
			t.Fatalf("removed source still present in snapshot: %#v", source)
		}
		if source.ID == "keep" {
			foundKeep = true
			if source.Status != "ready" || source.ItemCount != 1 {
				t.Fatalf("kept source not ready with 1 item: %#v", source)
			}
		}
	}
	if !foundKeep {
		t.Fatalf("kept source missing from snapshot: %#v", res.snapshot.Sources)
	}
}
