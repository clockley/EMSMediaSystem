package main

import (
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/fsnotify/fsnotify"
	_ "modernc.org/sqlite"
)

const (
	addedFilesSourceID = "added-files"
	recentSourceID     = "recent"
	maxFilesPerSource        = 100000
	maxScanDepth             = 64
	maxRecentItems           = 500
	maxConcurrentSourceScans = 4
)

var localCapabilities = []string{"browse", "search", "read", "thumbnail", "watch"}

type readyOptions struct {
	DatabasePath       string `json:"databasePath"`
	ThumbnailCachePath string `json:"thumbnailCachePath"`
}

type sourceView struct {
	ID           string   `json:"id"`
	ProviderType string   `json:"providerType"`
	DisplayName  string   `json:"displayName"`
	Enabled      bool     `json:"enabled"`
	Status       string   `json:"status"`
	Capabilities []string `json:"capabilities"`
	LastSyncAt   *string  `json:"lastSyncAt"`
	ItemCount    int64    `json:"itemCount"`
	RootLabel    string   `json:"rootLabel"`
	Error        string   `json:"error"`
}

type sourceRecord struct {
	sourceView
	RootLocator string
}

type itemView struct {
	ID              string  `json:"id"`
	SourceID        string  `json:"sourceId"`
	ProviderItemID  string  `json:"providerItemId"`
	ParentID        string  `json:"parentId"`
	Kind            string  `json:"kind"`
	DisplayName     string  `json:"displayName"`
	FileName        string  `json:"fileName"`
	MimeType        string  `json:"mimeType"`
	Size            int64   `json:"size"`
	ModifiedAt      string  `json:"modifiedAt"`
	Availability    string  `json:"availability"`
	SourceName      string  `json:"sourceName"`
	LocalPath       string  `json:"localPath"`
	ContentIdentity string  `json:"contentIdentity"`
	RecentAt        *string `json:"recentAt"`
}

type mediaClass struct {
	Kind     string
	MimeType string
}

type scannedItem struct {
	itemView
	PathKey string
}

type queryOptions struct {
	Query        string   `json:"query"`
	SourceID     string   `json:"sourceId"`
	ParentID     string   `json:"parentId"`
	Kinds        []string `json:"kinds"`
	Availability string   `json:"availability"`
	Sort         string   `json:"sort"`
	Offset       int      `json:"offset"`
	Limit        int      `json:"limit"`
}

type queryResult struct {
	Revision int64      `json:"revision"`
	Items    []itemView `json:"items"`
	Total    int        `json:"total"`
	Offset   int        `json:"offset"`
	Limit    int        `json:"limit"`
	HasMore  bool       `json:"hasMore"`
}

type folderView struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	ItemCount int    `json:"itemCount"`
}

type activityInput struct {
	ItemID         string `json:"itemId"`
	SourceID       string `json:"sourceId"`
	LocalPath      string `json:"localPath"`
	ActionKind     string `json:"actionKind"`
	ProjectID      string `json:"projectId"`
	RetentionState string `json:"retentionState"`
}

type activityResult struct {
	ItemID     string `json:"itemId"`
	LastUsedAt string `json:"lastUsedAt"`
}

type droppedPathsResult struct {
	Sources []sourceView `json:"sources"`
	Items   []itemView   `json:"items"`
}

type changeRecord struct {
	Revision int64    `json:"revision"`
	Kind     string   `json:"kind"`
	IDs      []string `json:"ids"`
}

type snapshotResult struct {
	Revision int64            `json:"revision"`
	Sources  []sourceView     `json:"sources"`
	Counts   map[string]int64 `json:"counts"`
}

type changesResult struct {
	Revision        int64          `json:"revision"`
	CurrentRevision int64          `json:"currentRevision"`
	Changes         []changeRecord `json:"changes"`
	Compacted       bool           `json:"compacted"`
}

type thumbnailRequest struct {
	ItemID string `json:"itemId"`
	Size   int    `json:"size"`
}

type thumbnailResult struct {
	OK      bool   `json:"ok"`
	Output  string `json:"output,omitempty"`
	Mtime   int64  `json:"mtime,omitempty"`
	Code    string `json:"code,omitempty"`
	Message string `json:"message,omitempty"`
}

type sourceScanLock struct {
	mu   sync.Mutex
	refs int
}

type libraryService struct {
	mu              sync.Mutex
	sourceScanLocks map[string]*sourceScanLock
	scanSem         chan struct{}
	db              *sql.DB
	databasePath    string
	thumbnailPath   string
	excludedRoots   []string
	notify          func(changeRecord)
	watcher         *fsnotify.Watcher
	watchedBySource map[string]map[string]string
	ownersByDir     map[string]map[string]struct{}
	rescanTimers    map[string]*time.Timer
	activeScanToken map[string]uint64
	nextScanToken   uint64
	sourceEventSeq  map[string]uint64
	walkDir         func(string, fs.WalkDirFunc) error
	stop            chan struct{}
	closed          bool
}

func newLibraryService(notify func(changeRecord)) *libraryService {
	return &libraryService{
		notify:          notify,
		sourceScanLocks: make(map[string]*sourceScanLock),
		scanSem:         make(chan struct{}, maxConcurrentSourceScans),
		watchedBySource: make(map[string]map[string]string),
		ownersByDir:     make(map[string]map[string]struct{}),
		rescanTimers:    make(map[string]*time.Timer),
		activeScanToken: make(map[string]uint64),
		sourceEventSeq:  make(map[string]uint64),
		walkDir:         filepath.WalkDir,
		stop:            make(chan struct{}),
	}
}

func (s *libraryService) lockSourceScan(sourceID string) func() {
	s.mu.Lock()
	if s.sourceScanLocks == nil {
		s.sourceScanLocks = make(map[string]*sourceScanLock)
	}
	entry := s.sourceScanLocks[sourceID]
	if entry == nil {
		entry = &sourceScanLock{}
		s.sourceScanLocks[sourceID] = entry
	}
	entry.refs++
	s.mu.Unlock()

	entry.mu.Lock()
	return func() {
		entry.mu.Unlock()
		s.mu.Lock()
		entry.refs--
		if entry.refs == 0 && s.sourceScanLocks[sourceID] == entry {
			delete(s.sourceScanLocks, sourceID)
		}
		s.mu.Unlock()
	}
}

func (s *libraryService) Ready(options readyOptions) (snapshotResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db != nil {
		return s.snapshotLocked()
	}
	if strings.TrimSpace(options.DatabasePath) == "" || strings.TrimSpace(options.ThumbnailCachePath) == "" {
		return snapshotResult{}, fmt.Errorf("databasePath and thumbnailCachePath are required")
	}
	dbPath, err := filepath.Abs(options.DatabasePath)
	if err != nil {
		return snapshotResult{}, err
	}
	cachePath, err := filepath.Abs(options.ThumbnailCachePath)
	if err != nil {
		return snapshotResult{}, err
	}
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o755); err != nil {
		return snapshotResult{}, err
	}
	if err := os.MkdirAll(cachePath, 0o755); err != nil {
		return snapshotResult{}, err
	}
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return snapshotResult{}, err
	}
	db.SetMaxOpenConns(1)
	s.db = db
	s.databasePath = dbPath
	s.thumbnailPath = cachePath
	s.excludedRoots = []string{filepath.Dir(dbPath), cachePath}
	if err := s.createSchemaLocked(); err != nil {
		db.Close()
		s.db = nil
		return snapshotResult{}, err
	}
	watcher, err := fsnotify.NewWatcher()
	if err != nil {
		// Leaving s.db set would make the next Ready() report an initialized
		// service that has neither a watcher nor its polling loops running.
		db.Close()
		s.db = nil
		return snapshotResult{}, err
	}
	s.watcher = watcher
	go s.watchLoop(watcher)
	go s.pollLoop()
	go s.RefreshAll()
	return s.snapshotLocked()
}

func (s *libraryService) createSchemaLocked() error {
	statements := []string{
		`PRAGMA journal_mode=WAL`,
		`PRAGMA synchronous=NORMAL`,
		`PRAGMA busy_timeout=5000`,
		`CREATE TABLE IF NOT EXISTS sources (
			id TEXT PRIMARY KEY, provider_type TEXT NOT NULL, display_name TEXT NOT NULL,
			root_locator TEXT NOT NULL DEFAULT '', root_key TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1,
			status TEXT NOT NULL DEFAULT 'ready', capabilities_json TEXT NOT NULL DEFAULT '[]',
			last_sync_at TEXT, item_count INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT ''
		)`,
		`CREATE UNIQUE INDEX IF NOT EXISTS sources_root_key ON sources(root_key) WHERE root_key <> ''`,
		`CREATE TABLE IF NOT EXISTS items (
			id TEXT PRIMARY KEY, source_id TEXT NOT NULL, provider_item_id TEXT NOT NULL DEFAULT '', parent_id TEXT NOT NULL DEFAULT '',
			kind TEXT NOT NULL, display_name TEXT NOT NULL, file_name TEXT NOT NULL, mime_type TEXT NOT NULL,
			size_bytes INTEGER NOT NULL DEFAULT 0, modified_at TEXT NOT NULL, content_identity TEXT NOT NULL,
			availability TEXT NOT NULL DEFAULT 'available', local_path TEXT NOT NULL, path_key TEXT NOT NULL,
			transient INTEGER NOT NULL DEFAULT 0
		)`,
		`CREATE UNIQUE INDEX IF NOT EXISTS items_source_path ON items(source_id, path_key)`,
		`CREATE INDEX IF NOT EXISTS items_source_parent ON items(source_id, parent_id)`,
		`CREATE INDEX IF NOT EXISTS items_kind ON items(kind)`,
		`CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(item_id UNINDEXED, display_name, file_name, parent_id, tokenize='unicode61')`,
		`CREATE TABLE IF NOT EXISTS recent_activity (
			item_id TEXT PRIMARY KEY, action_kind TEXT NOT NULL, project_id TEXT NOT NULL DEFAULT '',
			last_used_at TEXT NOT NULL, retention_state TEXT NOT NULL DEFAULT 'transient'
		)`,
		`CREATE TABLE IF NOT EXISTS thumbnails (
			item_id TEXT NOT NULL, size_class INTEGER NOT NULL, cache_path TEXT NOT NULL,
			generation_version INTEGER NOT NULL DEFAULT 1, source_fingerprint TEXT NOT NULL,
			created_at TEXT NOT NULL, PRIMARY KEY(item_id, size_class)
		)`,
		`CREATE TABLE IF NOT EXISTS change_journal (
			revision INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, ids_json TEXT NOT NULL, created_at TEXT NOT NULL
		)`,
	}
	for _, statement := range statements {
		if _, err := s.db.Exec(statement); err != nil {
			return fmt.Errorf("media library schema: %w", err)
		}
	}
	capabilities, _ := json.Marshal(localCapabilities)
	_, err := s.db.Exec(`INSERT INTO sources(id, provider_type, display_name, enabled, status, capabilities_json)
		VALUES(?, 'local-files', 'Added Files', 1, 'ready', ?) ON CONFLICT(id) DO NOTHING`, addedFilesSourceID, string(capabilities))
	return err
}

func (s *libraryService) ensureReadyLocked() error {
	if s.closed || s.db == nil {
		return fmt.Errorf("media library is not initialized")
	}
	return nil
}

func (s *libraryService) Close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return
	}
	s.closed = true
	close(s.stop)
	for _, timer := range s.rescanTimers {
		timer.Stop()
	}
	if s.watcher != nil {
		_ = s.watcher.Close()
	}
	if s.db != nil {
		_ = s.db.Close()
	}
}

func parseInt64(value string) int64 {
	n, _ := strconv.ParseInt(value, 10, 64)
	return n
}

func newID() string {
	bytes := make([]byte, 16)
	_, _ = rand.Read(bytes)
	bytes[6] = (bytes[6] & 0x0f) | 0x40
	bytes[8] = (bytes[8] & 0x3f) | 0x80
	encoded := hex.EncodeToString(bytes)
	return fmt.Sprintf("%s-%s-%s-%s-%s", encoded[:8], encoded[8:12], encoded[12:16], encoded[16:20], encoded[20:])
}

func canonicalPath(value string) (string, error) {
	if strings.TrimSpace(value) == "" {
		return "", fmt.Errorf("path is required")
	}
	abs, err := filepath.Abs(strings.TrimSpace(value))
	if err != nil {
		return "", err
	}
	return filepath.Clean(abs), nil
}

func pathKey(value string) string {
	clean := filepath.Clean(value)
	if os.PathSeparator == '\\' {
		return strings.ToLower(clean)
	}
	return clean
}

func pathInside(root, candidate string) bool {
	relative, err := filepath.Rel(root, candidate)
	return err == nil && relative != ".." && !strings.HasPrefix(relative, ".."+string(os.PathSeparator)) && !filepath.IsAbs(relative)
}

func hiddenName(name string) bool {
	return strings.HasPrefix(name, ".") && name != "." && name != ".."
}

var mediaClasses = map[string]mediaClass{
	"bmp": {"image", "image/bmp"}, "gif": {"image", "image/gif"}, "heic": {"image", "image/heic"},
	"jpeg": {"image", "image/jpeg"}, "jpg": {"image", "image/jpeg"}, "png": {"image", "image/png"},
	"svg": {"image", "image/svg+xml"}, "tif": {"image", "image/tiff"}, "tiff": {"image", "image/tiff"}, "webp": {"image", "image/webp"},
	"avi": {"video", "video/x-msvideo"}, "m4v": {"video", "video/x-m4v"}, "mkv": {"video", "video/x-matroska"},
	"mov": {"video", "video/quicktime"}, "mp4": {"video", "video/mp4"}, "mpeg": {"video", "video/mpeg"},
	"mpg": {"video", "video/mpeg"}, "ogv": {"video", "video/ogg"}, "webm": {"video", "video/webm"}, "wmv": {"video", "video/x-ms-wmv"},
	"aac": {"audio", "audio/aac"}, "flac": {"audio", "audio/flac"}, "m4a": {"audio", "audio/mp4"}, "mp3": {"audio", "audio/mpeg"},
	"oga": {"audio", "audio/ogg"}, "ogg": {"audio", "audio/ogg"}, "opus": {"audio", "audio/opus"}, "wav": {"audio", "audio/wav"}, "wma": {"audio", "audio/x-ms-wma"},
	"pptx": {"presentation", "application/vnd.openxmlformats-officedocument.presentationml.presentation"},
	"ppt":  {"presentation", "application/vnd.ms-powerpoint"},
}

func classifyMedia(fileName string) (mediaClass, bool) {
	ext := strings.TrimPrefix(strings.ToLower(filepath.Ext(fileName)), ".")
	class, ok := mediaClasses[ext]
	return class, ok
}

func displayName(fileName string) string {
	ext := filepath.Ext(fileName)
	if ext == "" {
		return fileName
	}
	name := strings.TrimSuffix(fileName, ext)
	if name == "" {
		return fileName
	}
	return name
}

func capabilitiesJSON() string {
	value, _ := json.Marshal(localCapabilities)
	return string(value)
}

func scanSourceRow(scanner interface{ Scan(...any) error }) (sourceRecord, error) {
	var source sourceRecord
	var enabled int
	var capabilities string
	var lastSync sql.NullString
	err := scanner.Scan(&source.ID, &source.ProviderType, &source.DisplayName, &source.RootLocator, &enabled,
		&source.Status, &capabilities, &lastSync, &source.ItemCount, &source.Error)
	if err != nil {
		return source, err
	}
	source.Enabled = enabled != 0
	_ = json.Unmarshal([]byte(capabilities), &source.Capabilities)
	if lastSync.Valid {
		source.LastSyncAt = &lastSync.String
	}
	source.RootLabel = filepath.Base(source.RootLocator)
	if source.RootLocator == "" {
		source.RootLabel = source.DisplayName
	}
	return source, nil
}

func (s *libraryService) sourceLocked(id string) (sourceRecord, error) {
	row := s.db.QueryRow(`SELECT id, provider_type, display_name, root_locator, enabled, status,
		capabilities_json, last_sync_at, item_count, error FROM sources WHERE id=?`, id)
	return scanSourceRow(row)
}

func (s *libraryService) revisionLocked() int64 {
	var revision sql.NullInt64
	_ = s.db.QueryRow(`SELECT MAX(revision) FROM change_journal`).Scan(&revision)
	return revision.Int64
}

func recordChangeTx(tx *sql.Tx, kind string, ids []string) (changeRecord, error) {
	encoded, _ := json.Marshal(ids)
	result, err := tx.Exec(`INSERT INTO change_journal(kind, ids_json, created_at) VALUES(?, ?, ?)`, kind, string(encoded), time.Now().UTC().Format(time.RFC3339Nano))
	if err != nil {
		return changeRecord{}, err
	}
	revision, err := result.LastInsertId()
	if err == nil {
		_, err = tx.Exec(`DELETE FROM change_journal WHERE revision <= ?`, revision-2000)
	}
	return changeRecord{Revision: revision, Kind: kind, IDs: ids}, err
}

func (s *libraryService) notifyChange(change changeRecord) {
	if s.notify != nil {
		s.notify(change)
	}
}

func (s *libraryService) snapshotLocked() (snapshotResult, error) {
	rows, err := s.db.Query(`SELECT id, provider_type, display_name, root_locator, enabled, status,
		capabilities_json, last_sync_at, item_count, error FROM sources WHERE enabled=1 ORDER BY CASE id WHEN ? THEN 0 ELSE 1 END, display_name COLLATE NOCASE`, addedFilesSourceID)
	if err != nil {
		return snapshotResult{}, err
	}
	defer rows.Close()
	sources := []sourceView{}
	for rows.Next() {
		source, err := scanSourceRow(rows)
		if err != nil {
			return snapshotResult{}, err
		}
		sources = append(sources, source.sourceView)
	}
	counts := map[string]int64{"all": 0, "image": 0, "video": 0, "audio": 0, "presentation": 0}
	countRows, err := s.db.Query(`SELECT kind, COUNT(*) FROM items WHERE transient=0 GROUP BY kind`)
	if err != nil {
		return snapshotResult{}, err
	}
	defer countRows.Close()
	for countRows.Next() {
		var kind string
		var count int64
		_ = countRows.Scan(&kind, &count)
		counts[kind] = count
		counts["all"] += count
	}
	return snapshotResult{Revision: s.revisionLocked(), Sources: sources, Counts: counts}, nil
}

func (s *libraryService) Snapshot() (snapshotResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.ensureReadyLocked(); err != nil {
		return snapshotResult{}, err
	}
	return s.snapshotLocked()
}

func (s *libraryService) ChangesSince(revision int64) (changesResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.ensureReadyLocked(); err != nil {
		return changesResult{}, err
	}
	rows, err := s.db.Query(`SELECT revision, kind, ids_json FROM change_journal WHERE revision>? ORDER BY revision LIMIT 1000`, revision)
	if err != nil {
		return changesResult{}, err
	}
	defer rows.Close()
	changes := []changeRecord{}
	for rows.Next() {
		var change changeRecord
		var ids string
		if err := rows.Scan(&change.Revision, &change.Kind, &ids); err != nil {
			return changesResult{}, err
		}
		_ = json.Unmarshal([]byte(ids), &change.IDs)
		changes = append(changes, change)
	}
	if err := rows.Err(); err != nil {
		return changesResult{}, err
	}
	if err := rows.Close(); err != nil {
		return changesResult{}, err
	}
	var first, current sql.NullInt64
	if err := s.db.QueryRow(`SELECT MIN(revision), MAX(revision) FROM change_journal`).Scan(&first, &current); err != nil {
		return changesResult{}, err
	}
	cursor := revision
	if len(changes) > 0 {
		cursor = changes[len(changes)-1].Revision
	}
	return changesResult{Revision: cursor, CurrentRevision: current.Int64, Changes: changes,
		Compacted: first.Valid && revision < first.Int64-1}, nil
}

func (s *libraryService) AddSource(folderPath string) (sourceView, error) {
	root, err := canonicalPath(folderPath)
	if err != nil {
		return sourceView{}, err
	}
	info, err := os.Stat(root)
	if err != nil || !info.IsDir() {
		return sourceView{}, fmt.Errorf("media sources must be folders")
	}
	s.mu.Lock()
	if err := s.ensureReadyLocked(); err != nil {
		s.mu.Unlock()
		return sourceView{}, err
	}
	for _, excluded := range s.excludedRoots {
		if pathKey(excluded) == pathKey(root) {
			s.mu.Unlock()
			return sourceView{}, fmt.Errorf("EMS database and thumbnail cache folders cannot be Media sources")
		}
	}
	var existingID string
	err = s.db.QueryRow(`SELECT id FROM sources WHERE root_key=?`, pathKey(root)).Scan(&existingID)
	if err == nil {
		_, _ = s.db.Exec(`UPDATE sources SET enabled=1 WHERE id=?`, existingID)
		source, sourceErr := s.sourceLocked(existingID)
		s.mu.Unlock()
		go s.ScanSource(existingID)
		return source.sourceView, sourceErr
	}
	if !errors.Is(err, sql.ErrNoRows) {
		s.mu.Unlock()
		return sourceView{}, err
	}
	id := newID()
	tx, err := s.db.Begin()
	if err != nil {
		s.mu.Unlock()
		return sourceView{}, err
	}
	_, err = tx.Exec(`INSERT INTO sources(id, provider_type, display_name, root_locator, root_key, enabled, status, capabilities_json)
		VALUES(?, 'local-folder', ?, ?, ?, 1, 'indexing', ?)`, id, filepath.Base(root), root, pathKey(root), capabilitiesJSON())
	change, changeErr := recordChangeTx(tx, "source-added", []string{id})
	if err == nil {
		err = changeErr
	}
	if err == nil {
		err = tx.Commit()
	} else {
		_ = tx.Rollback()
	}
	if err != nil {
		s.mu.Unlock()
		return sourceView{}, err
	}
	source, err := s.sourceLocked(id)
	s.mu.Unlock()
	s.notifyChange(change)
	go s.ScanSource(id)
	return source.sourceView, err
}

func (s *libraryService) ScanSource(sourceID string) (scanned sourceView, scanErr error) {
	unlockScan := s.lockSourceScan(sourceID)
	defer unlockScan()
	releaseSem := func() {}
	if s.scanSem != nil {
		select {
		case s.scanSem <- struct{}{}:
			var releaseOnce sync.Once
			releaseSem = func() {
				releaseOnce.Do(func() { <-s.scanSem })
			}
			defer releaseSem()
		case <-s.stop:
			return sourceView{}, fmt.Errorf("media library is not initialized")
		}
	}
	s.mu.Lock()
	locked := true
	defer func() {
		if locked {
			s.mu.Unlock()
		}
	}()
	if err := s.ensureReadyLocked(); err != nil {
		return sourceView{}, err
	}
	source, err := s.sourceLocked(sourceID)
	if err != nil {
		return sourceView{}, err
	}
	// Only a completed pass writes the final status, so an abandoned scan would
	// otherwise leave the source parked in "indexing" until the process exits.
	defer func() {
		if scanErr == nil {
			return
		}
		if !locked {
			s.mu.Lock()
			locked = true
		}
		if s.closed || s.db == nil {
			return
		}
		_, statusErr := s.db.Exec(`UPDATE sources SET status='error', error=? WHERE id=?`,
			scanErr.Error(), sourceID)
		if statusErr != nil {
			scanErr = errors.Join(scanErr, fmt.Errorf("record source scan failure: %w", statusErr))
		}
	}()
	if _, err := s.db.Exec(`UPDATE sources SET status='indexing', error='' WHERE id=?`, sourceID); err != nil {
		return sourceView{}, err
	}
	if sourceID == addedFilesSourceID {
		s.mu.Unlock()
		locked = false
		source, change, err := s.scanAddedFiles()
		if err != nil {
			return sourceView{}, err
		}
		if change.Revision != 0 {
			releaseSem()
			s.notifyChange(change)
		}
		return source.sourceView, nil
	}
	rootLocator := source.RootLocator
	s.mu.Unlock()
	locked = false
	rootInfo, statErr := os.Stat(rootLocator)
	s.mu.Lock()
	locked = true
	if err := s.ensureReadyLocked(); err != nil {
		return sourceView{}, err
	}
	source, err = s.sourceLocked(sourceID)
	if err != nil {
		return sourceView{}, err
	}
	if statErr != nil || !rootInfo.IsDir() {
		tx, err := s.db.Begin()
		if err != nil {
			return sourceView{}, err
		}
		message := "Folder is unavailable"
		if statErr != nil {
			message = statErr.Error()
		}
		_, err = tx.Exec(`UPDATE sources SET status='offline', error=? WHERE id=?`, message, sourceID)
		change, changeErr := recordChangeTx(tx, "source-offline", []string{sourceID})
		if err == nil {
			err = changeErr
		}
		if err == nil {
			err = tx.Commit()
		} else {
			_ = tx.Rollback()
		}
		if err != nil {
			return sourceView{}, err
		}
		s.removeSourceWatchesLocked(sourceID)
		offline, _ := s.sourceLocked(sourceID)
		s.mu.Unlock()
		locked = false
		releaseSem()
		s.notifyChange(change)
		return offline.sourceView, nil
	}

	type existingItem struct {
		id        string
		localPath string
	}
	existing := map[string]existingItem{}
	rows, err := s.db.Query(`SELECT path_key, id, local_path FROM items WHERE source_id=?`, sourceID)
	if err != nil {
		return sourceView{}, err
	}
	for rows.Next() {
		var key, id, itemPath string
		if err = rows.Scan(&key, &id, &itemPath); err != nil {
			break
		}
		existing[key] = existingItem{id: id, localPath: itemPath}
	}
	if err == nil {
		err = rows.Err()
	}
	rows.Close()
	// A partial map would hand already-indexed files new IDs and orphan their
	// thumbnails, so an unreadable item table has to fail the scan.
	if err != nil {
		return sourceView{}, err
	}
	excludedRoots := append([]string(nil), s.excludedRoots...)
	walkDir := s.walkDir
	if walkDir == nil {
		walkDir = filepath.WalkDir
	}
	s.nextScanToken++
	scanToken := s.nextScanToken
	s.activeScanToken[sourceID] = scanToken
	passEventSeq := s.sourceEventSeq[sourceID]
	s.mu.Unlock()
	locked = false

	var (
		found          []scannedItem
		directories    []string
		scanIncomplete bool
		scanProblem    string
		scanAborted    bool
		stillChurning  bool
	)
	buildScannedItem := func(localPath string, info fs.FileInfo) (scannedItem, bool) {
		if !info.Mode().IsRegular() {
			return scannedItem{}, false
		}
		class, ok := classifyMedia(filepath.Base(localPath))
		if !ok {
			return scannedItem{}, false
		}
		relative, relativeErr := filepath.Rel(source.RootLocator, localPath)
		if relativeErr != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(os.PathSeparator)) {
			return scannedItem{}, false
		}
		key := pathKey(localPath)
		id := existing[key].id
		if id == "" {
			id = newID()
		}
		providerID := filepath.ToSlash(relative)
		parentID := filepath.ToSlash(filepath.Dir(relative))
		if parentID == "." {
			parentID = ""
		}
		fileName := filepath.Base(localPath)
		return scannedItem{itemView: itemView{
			ID: id, SourceID: sourceID, ProviderItemID: providerID, ParentID: parentID,
			Kind: class.Kind, DisplayName: displayName(fileName), FileName: fileName, MimeType: class.MimeType,
			Size: info.Size(), ModifiedAt: info.ModTime().UTC().Format(time.RFC3339Nano), Availability: "available",
			LocalPath: localPath, ContentIdentity: fmt.Sprintf("%d:%d", info.Size(), info.ModTime().UnixMilli()),
		}, PathKey: key}, true
	}

	for pass := 0; pass < 2; pass++ {
		found = make([]scannedItem, 0)
		directories = make([]string, 0)
		dirModTimes := make(map[string]time.Time)
		scanIncomplete = false
		scanProblem = ""
		scanAborted = false
		recordScanProblem := func(localPath string, problem error) {
			scanIncomplete = true
			if scanProblem == "" {
				scanProblem = fmt.Sprintf("Incomplete scan at %s: %v", localPath, problem)
			}
		}
		err = walkDir(source.RootLocator, func(localPath string, entry fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				recordScanProblem(localPath, walkErr)
				return nil
			}
			if localPath != source.RootLocator {
				if hiddenName(entry.Name()) || entry.Type()&os.ModeSymlink != 0 {
					if entry.IsDir() {
						return filepath.SkipDir
					}
					return nil
				}
				for _, excluded := range excludedRoots {
					if pathInside(excluded, localPath) {
						if entry.IsDir() {
							return filepath.SkipDir
						}
						return nil
					}
				}
			}
			relative, relativeErr := filepath.Rel(source.RootLocator, localPath)
			if relativeErr != nil {
				recordScanProblem(localPath, relativeErr)
				return nil
			}
			if entry.IsDir() {
				if relative != "." && len(strings.Split(filepath.ToSlash(relative), "/")) > maxScanDepth {
					return filepath.SkipDir
				}
				// Install the fsnotify watch before WalkDir reads this directory's
				// entries so files created or removed during the walk are observed.
				if !s.ensureSourceWatchDir(sourceID, scanToken, localPath) {
					scanAborted = true
					return filepath.SkipAll
				}
				if dirInfo, infoErr := entry.Info(); infoErr == nil {
					dirModTimes[localPath] = dirInfo.ModTime()
				}
				directories = append(directories, localPath)
				return nil
			}
			if _, ok := classifyMedia(entry.Name()); !ok {
				return nil
			}
			if len(found) >= maxFilesPerSource {
				recordScanProblem(localPath, fmt.Errorf("source exceeds the %d-file scan limit", maxFilesPerSource))
				return filepath.SkipAll
			}
			info, infoErr := entry.Info()
			if infoErr != nil {
				if os.IsNotExist(infoErr) {
					return nil
				}
				recordScanProblem(localPath, infoErr)
				return nil
			}
			if item, ok := buildScannedItem(localPath, info); ok {
				found = append(found, item)
			}
			return nil
		})
		if scanAborted {
			break
		}
		if err != nil {
			recordScanProblem(source.RootLocator, err)
		}
		if scanIncomplete {
			break
		}
		treeChanged := false
		if currentSeq, ok := s.currentSourceEventSeq(sourceID, scanToken); !ok {
			scanAborted = true
			break
		} else if currentSeq != passEventSeq {
			passEventSeq = currentSeq
			treeChanged = true
		}
		if !treeChanged {
			for _, dir := range directories {
				before, hadBefore := dirModTimes[dir]
				if !hadBefore {
					continue
				}
				if after, statErr := os.Stat(dir); statErr != nil || !after.ModTime().Equal(before) {
					treeChanged = true
					break
				}
			}
		}
		if !treeChanged {
			stillChurning = false
			break
		}
		if pass == 0 {
			continue
		}
		stillChurning = true
	}

	if !scanAborted && !scanIncomplete {
		// Verify walked files were not unlinked after their directory was listed,
		// and check any previously indexed path not seen in the walk before
		// marking it missing.
		seenKeys := make(map[string]struct{}, len(found))
		verified := found[:0]
		for _, item := range found {
			info, statErr := os.Lstat(item.LocalPath)
			if statErr != nil {
				if os.IsNotExist(statErr) {
					continue
				}
			} else if !info.Mode().IsRegular() {
				continue
			} else if refreshed, ok := buildScannedItem(item.LocalPath, info); ok {
				item = refreshed
			}
			seenKeys[item.PathKey] = struct{}{}
			verified = append(verified, item)
		}
		found = verified
		for key, prev := range existing {
			if _, ok := seenKeys[key]; ok || prev.localPath == "" {
				continue
			}
			info, statErr := os.Lstat(prev.localPath)
			if statErr != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
				continue
			}
			if len(found) >= maxFilesPerSource {
				break
			}
			if recovered, ok := buildScannedItem(prev.localPath, info); ok {
				found = append(found, recovered)
			}
		}
	}

	s.mu.Lock()
	locked = true
	if err := s.ensureReadyLocked(); err != nil {
		return sourceView{}, err
	}
	if _, err := s.sourceLocked(sourceID); err != nil {
		return sourceView{}, err
	}
	if s.activeScanToken[sourceID] != scanToken {
		current, err := s.sourceLocked(sourceID)
		return current.sourceView, err
	}

	tx, err := s.db.Begin()
	if err != nil {
		return sourceView{}, err
	}
	thumbnailPaths := []string{}
	if !scanIncomplete {
		if _, err = tx.Exec(`UPDATE items SET availability='missing' WHERE source_id=?`, sourceID); err != nil {
			_ = tx.Rollback()
			return sourceView{}, err
		}
	}
	for _, item := range found {
		_, err = tx.Exec(`INSERT INTO items(id, source_id, provider_item_id, parent_id, kind, display_name, file_name, mime_type,
			size_bytes, modified_at, content_identity, availability, local_path, path_key, transient)
			VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)
			ON CONFLICT(source_id,path_key) DO UPDATE SET provider_item_id=excluded.provider_item_id, parent_id=excluded.parent_id,
			kind=excluded.kind, display_name=excluded.display_name, file_name=excluded.file_name, mime_type=excluded.mime_type,
			size_bytes=excluded.size_bytes, modified_at=excluded.modified_at, content_identity=excluded.content_identity,
			availability='available', local_path=excluded.local_path`, item.ID, item.SourceID, item.ProviderItemID, item.ParentID,
			item.Kind, item.DisplayName, item.FileName, item.MimeType, item.Size, item.ModifiedAt, item.ContentIdentity,
			item.Availability, item.LocalPath, item.PathKey)
		if err != nil {
			_ = tx.Rollback()
			return sourceView{}, err
		}
		_, _ = tx.Exec(`DELETE FROM items_fts WHERE item_id=?`, item.ID)
		_, err = tx.Exec(`INSERT INTO items_fts(item_id, display_name, file_name, parent_id) VALUES(?,?,?,?)`, item.ID, item.DisplayName, item.FileName, item.ParentID)
		if err != nil {
			_ = tx.Rollback()
			return sourceView{}, err
		}
	}
	if !scanIncomplete {
		thumbnailPaths, err = deleteThumbnailsTx(tx,
			`item_id IN (SELECT id FROM items WHERE source_id=? AND availability='missing')`, sourceID)
		if err != nil {
			_ = tx.Rollback()
			return sourceView{}, err
		}
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	var count int64
	_ = tx.QueryRow(`SELECT COUNT(*) FROM items WHERE source_id=?`, sourceID).Scan(&count)
	status, sourceError, changeKind := "ready", "", "source-scanned"
	if scanIncomplete {
		status, sourceError, changeKind = "error", scanProblem, "source-scan-incomplete"
	}
	_, err = tx.Exec(`UPDATE sources SET status=?, error=?, last_sync_at=?, item_count=? WHERE id=?`, status, sourceError, now, count, sourceID)
	ids := make([]string, 0, len(found)+1)
	ids = append(ids, sourceID)
	for _, item := range found {
		ids = append(ids, item.ID)
	}
	change, changeErr := recordChangeTx(tx, changeKind, ids)
	if err == nil {
		err = changeErr
	}
	if err == nil {
		err = tx.Commit()
	} else {
		_ = tx.Rollback()
	}
	if err != nil {
		return sourceView{}, err
	}
	s.removeThumbnailFiles(thumbnailPaths)
	s.syncSourceWatchesLocked(sourceID, directories, !scanIncomplete)
	if stillChurning || s.sourceEventSeq[sourceID] != passEventSeq {
		s.scheduleSourceRescanLocked(sourceID, 350*time.Millisecond)
	}
	updated, err := s.sourceLocked(sourceID)
	s.mu.Unlock()
	locked = false
	releaseSem()
	s.notifyChange(change)
	return updated.sourceView, err
}

// Added Files has no root to walk; refresh only its explicitly registered paths.
func (s *libraryService) scanAddedFiles() (sourceRecord, changeRecord, error) {
	s.mu.Lock()
	if err := s.ensureReadyLocked(); err != nil {
		s.mu.Unlock()
		return sourceRecord{}, changeRecord{}, err
	}
	rows, err := s.db.Query(`SELECT id, local_path, size_bytes, modified_at, content_identity, availability FROM items WHERE source_id=?`, addedFilesSourceID)
	if err != nil {
		s.mu.Unlock()
		return sourceRecord{}, changeRecord{}, err
	}
	var items []itemView
	for rows.Next() {
		var item itemView
		if err := rows.Scan(&item.ID, &item.LocalPath, &item.Size, &item.ModifiedAt, &item.ContentIdentity, &item.Availability); err != nil {
			rows.Close()
			s.mu.Unlock()
			return sourceRecord{}, changeRecord{}, err
		}
		items = append(items, item)
	}
	err = rows.Err()
	closeErr := rows.Close()
	s.mu.Unlock()
	if err == nil {
		err = closeErr
	}
	if err != nil {
		return sourceRecord{}, changeRecord{}, err
	}

	type addedFileChange struct {
		before itemView
		after  itemView
	}
	var pending []addedFileChange
	for _, item := range items {
		updated := item
		info, statErr := os.Stat(item.LocalPath)
		switch {
		case os.IsNotExist(statErr):
			updated.Availability = "missing"
		case statErr != nil:
			return sourceRecord{}, changeRecord{}, statErr
		case !info.Mode().IsRegular():
			updated.Availability = "missing"
		default:
			updated.Availability = "available"
			updated.Size = info.Size()
			updated.ModifiedAt = info.ModTime().UTC().Format(time.RFC3339Nano)
			updated.ContentIdentity = fmt.Sprintf("%d:%d", info.Size(), info.ModTime().UnixMilli())
		}
		if updated == item {
			continue
		}
		pending = append(pending, addedFileChange{before: item, after: updated})
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.ensureReadyLocked(); err != nil {
		return sourceRecord{}, changeRecord{}, err
	}
	tx, err := s.db.Begin()
	if err != nil {
		return sourceRecord{}, changeRecord{}, err
	}
	defer tx.Rollback()
	var ids, thumbnailPaths []string
	for _, pair := range pending {
		result, err := tx.Exec(`UPDATE items SET size_bytes=?, modified_at=?, content_identity=?, availability=?
			WHERE id=? AND source_id=? AND local_path=? AND size_bytes=? AND modified_at=? AND content_identity=? AND availability=?`,
			pair.after.Size, pair.after.ModifiedAt, pair.after.ContentIdentity, pair.after.Availability,
			pair.before.ID, addedFilesSourceID, pair.before.LocalPath, pair.before.Size,
			pair.before.ModifiedAt, pair.before.ContentIdentity, pair.before.Availability)
		if err != nil {
			return sourceRecord{}, changeRecord{}, err
		}
		affected, err := result.RowsAffected()
		if err != nil {
			return sourceRecord{}, changeRecord{}, err
		}
		if affected != 1 {
			continue
		}
		paths, err := deleteThumbnailsTx(tx, `item_id=?`, pair.before.ID)
		if err != nil {
			return sourceRecord{}, changeRecord{}, err
		}
		thumbnailPaths = append(thumbnailPaths, paths...)
		ids = append(ids, pair.before.ID)
	}
	var count int64
	if err := tx.QueryRow(`SELECT COUNT(*) FROM items WHERE source_id=?`, addedFilesSourceID).Scan(&count); err != nil {
		return sourceRecord{}, changeRecord{}, err
	}
	if _, err := tx.Exec(`UPDATE sources SET status='ready', error='', last_sync_at=?, item_count=? WHERE id=?`,
		time.Now().UTC().Format(time.RFC3339Nano), count, addedFilesSourceID); err != nil {
		return sourceRecord{}, changeRecord{}, err
	}
	var change changeRecord
	if len(ids) > 0 {
		change, err = recordChangeTx(tx, "source-scanned", append([]string{addedFilesSourceID}, ids...))
		if err != nil {
			return sourceRecord{}, changeRecord{}, err
		}
	}
	if err := tx.Commit(); err != nil {
		return sourceRecord{}, changeRecord{}, err
	}
	s.removeThumbnailFiles(thumbnailPaths)
	source, err := s.sourceLocked(addedFilesSourceID)
	return source, change, err
}

func (s *libraryService) RefreshAll() (snapshotResult, error) {
	s.mu.Lock()
	if err := s.ensureReadyLocked(); err != nil {
		s.mu.Unlock()
		return snapshotResult{}, err
	}
	rows, err := s.db.Query(`SELECT id FROM sources WHERE enabled=1`)
	if err != nil {
		s.mu.Unlock()
		return snapshotResult{}, err
	}
	ids := []string{}
	for rows.Next() {
		var id string
		if err = rows.Scan(&id); err != nil {
			break
		}
		ids = append(ids, id)
	}
	if err == nil {
		err = rows.Err()
	}
	rows.Close()
	s.mu.Unlock()
	// A truncated source list means the refresh never covered the library, so
	// it cannot be reported as a successful pass.
	if err != nil {
		return snapshotResult{}, err
	}
	// Finish the other sources, but report failures both in their status rows
	// and to the caller so a partial refresh is not mistaken for success.
	scanErrors := make([]error, len(ids))
	if len(ids) > 0 {
		type scanJob struct {
			index int
			id    string
		}
		jobs := make(chan scanJob, len(ids))
		for i, id := range ids {
			jobs <- scanJob{index: i, id: id}
		}
		close(jobs)
		workerCount := len(ids)
		if workerCount > maxConcurrentSourceScans {
			workerCount = maxConcurrentSourceScans
		}
		var wg sync.WaitGroup
		wg.Add(workerCount)
		for range workerCount {
			go func() {
				defer wg.Done()
				for job := range jobs {
					if _, err := s.ScanSource(job.id); err != nil && !errors.Is(err, sql.ErrNoRows) {
						scanErrors[job.index] = fmt.Errorf("refresh source %s: %w", job.id, err)
					}
				}
			}()
		}
		wg.Wait()
	}
	snapshot, err := s.Snapshot()
	return snapshot, errors.Join(append(scanErrors, err)...)
}

func (s *libraryService) RemoveSource(sourceID string) (bool, error) {
	if sourceID == "" || sourceID == addedFilesSourceID {
		return false, fmt.Errorf("Added Files cannot be removed")
	}
	s.mu.Lock()
	locked := true
	defer func() {
		if locked {
			s.mu.Unlock()
		}
	}()
	if err := s.ensureReadyLocked(); err != nil {
		return false, err
	}
	tx, err := s.db.Begin()
	if err != nil {
		return false, err
	}
	rollback := func(cause error) (bool, error) {
		if rollbackErr := tx.Rollback(); rollbackErr != nil {
			return false, fmt.Errorf("%w (rollback failed: %v)", cause, rollbackErr)
		}
		return false, cause
	}
	var sourceExists int
	if err := tx.QueryRow(`SELECT 1 FROM sources WHERE id=?`, sourceID).Scan(&sourceExists); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			if rollbackErr := tx.Rollback(); rollbackErr != nil {
				return false, fmt.Errorf("rollback missing source removal: %w", rollbackErr)
			}
			return false, nil
		}
		return rollback(fmt.Errorf("query source before removal: %w", err))
	}
	itemRows, err := tx.Query(`SELECT id FROM items WHERE source_id=?`, sourceID)
	if err != nil {
		return rollback(fmt.Errorf("query source items before removal: %w", err))
	}
	ids := []string{sourceID}
	for itemRows.Next() {
		var id string
		if err := itemRows.Scan(&id); err != nil {
			_ = itemRows.Close()
			return rollback(fmt.Errorf("scan source item before removal: %w", err))
		}
		ids = append(ids, id)
	}
	if err := itemRows.Err(); err != nil {
		_ = itemRows.Close()
		return rollback(fmt.Errorf("iterate source items before removal: %w", err))
	}
	if err := itemRows.Close(); err != nil {
		return rollback(fmt.Errorf("close source item query: %w", err))
	}
	thumbnailPaths, err := deleteThumbnailsTx(tx,
		`item_id IN (SELECT id FROM items WHERE source_id=?)`, sourceID)
	if err != nil {
		return rollback(err)
	}
	if _, err := tx.Exec(
		`DELETE FROM items_fts WHERE item_id IN (SELECT id FROM items WHERE source_id=?)`,
		sourceID,
	); err != nil {
		return rollback(fmt.Errorf("delete source search rows: %w", err))
	}
	if _, err := tx.Exec(
		`DELETE FROM recent_activity WHERE item_id IN (SELECT id FROM items WHERE source_id=?)`,
		sourceID,
	); err != nil {
		return rollback(fmt.Errorf("delete source recent activity: %w", err))
	}
	if _, err := tx.Exec(`DELETE FROM items WHERE source_id=?`, sourceID); err != nil {
		return rollback(fmt.Errorf("delete source items: %w", err))
	}
	result, err := tx.Exec(`DELETE FROM sources WHERE id=?`, sourceID)
	if err != nil {
		return rollback(fmt.Errorf("delete source: %w", err))
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return rollback(fmt.Errorf("read removed source count: %w", err))
	}
	if affected != 1 {
		return rollback(fmt.Errorf("expected to remove one source, removed %d", affected))
	}
	change, err := recordChangeTx(tx, "source-removed", ids)
	if err != nil {
		return rollback(err)
	}
	if err := tx.Commit(); err != nil {
		return false, err
	}
	s.removeThumbnailFiles(thumbnailPaths)
	s.removeSourceWatchesLocked(sourceID)
	s.mu.Unlock()
	locked = false
	s.notifyChange(change)
	return true, nil
}

func upsertItemTx(tx *sql.Tx, sourceID, localPath string, transient bool) (itemView, error) {
	class, ok := classifyMedia(localPath)
	if !ok {
		return itemView{}, fmt.Errorf("unsupported media type")
	}
	info, err := os.Stat(localPath)
	if err != nil || !info.Mode().IsRegular() {
		return itemView{}, fmt.Errorf("media file is unavailable")
	}
	key := pathKey(localPath)
	var id string
	switch lookupErr := tx.QueryRow(`SELECT id FROM items WHERE source_id=? AND path_key=?`, sourceID, key).Scan(&id); {
	case errors.Is(lookupErr, sql.ErrNoRows):
	case lookupErr != nil:
		return itemView{}, lookupErr
	}
	if id == "" {
		id = newID()
	}
	item := itemView{ID: id, SourceID: sourceID, ProviderItemID: localPath, Kind: class.Kind,
		DisplayName: displayName(filepath.Base(localPath)), FileName: filepath.Base(localPath), MimeType: class.MimeType,
		Size: info.Size(), ModifiedAt: info.ModTime().UTC().Format(time.RFC3339Nano), ContentIdentity: fmt.Sprintf("%d:%d", info.Size(), info.ModTime().UnixMilli()),
		Availability: "available", LocalPath: localPath}
	transientValue := 0
	if transient {
		transientValue = 1
	}
	_, err = tx.Exec(`INSERT INTO items(id,source_id,provider_item_id,parent_id,kind,display_name,file_name,mime_type,size_bytes,modified_at,
		content_identity,availability,local_path,path_key,transient) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(source_id,path_key) DO UPDATE SET kind=excluded.kind,display_name=excluded.display_name,file_name=excluded.file_name,
		mime_type=excluded.mime_type,size_bytes=excluded.size_bytes,modified_at=excluded.modified_at,content_identity=excluded.content_identity,
		availability='available',local_path=excluded.local_path,transient=excluded.transient`, item.ID, sourceID, localPath, "", item.Kind,
		item.DisplayName, item.FileName, item.MimeType, item.Size, item.ModifiedAt, item.ContentIdentity, item.Availability, localPath, key, transientValue)
	if err != nil {
		return itemView{}, err
	}
	if _, err = tx.Exec(`DELETE FROM items_fts WHERE item_id=?`, id); err != nil {
		return itemView{}, err
	}
	_, err = tx.Exec(`INSERT INTO items_fts(item_id,display_name,file_name,parent_id) VALUES(?,?,?,?)`, id, item.DisplayName, item.FileName, "")
	return item, err
}

func (s *libraryService) AddFiles(paths []string) ([]itemView, error) {
	s.mu.Lock()
	locked := true
	defer func() {
		if locked {
			s.mu.Unlock()
		}
	}()
	if err := s.ensureReadyLocked(); err != nil {
		return nil, err
	}
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	items := []itemView{}
	ids := []string{}
	thumbnailPaths := []string{}
	failures := []string{}
	for fileIndex, rawPath := range paths {
		localPath, err := canonicalPath(rawPath)
		if err != nil {
			failures = append(failures, fmt.Sprintf("%q: %v", rawPath, err))
			continue
		}
		// Each file is an atomic sub-transaction. Expected per-file failures may
		// be reported while other valid files commit, but no promotion, item row,
		// thumbnail row, or FTS mutation from the failed file may leak through.
		savepoint := fmt.Sprintf("add_file_%d", fileIndex)
		if _, err = tx.Exec(`SAVEPOINT ` + savepoint); err != nil {
			_ = tx.Rollback()
			return nil, err
		}
		rollbackFile := func(cause error) error {
			if _, rollbackErr := tx.Exec(`ROLLBACK TO ` + savepoint); rollbackErr != nil {
				return fmt.Errorf("%v (savepoint rollback failed: %w)", cause, rollbackErr)
			}
			if _, releaseErr := tx.Exec(`RELEASE ` + savepoint); releaseErr != nil {
				return fmt.Errorf("%v (savepoint release failed: %w)", cause, releaseErr)
			}
			return nil
		}
		fileThumbnailPaths := []string{}
		// Promoting a transient Recent item removes the transient row first.
		var transientID string
		switch lookupErr := tx.QueryRow(`SELECT id FROM items WHERE source_id=? AND path_key=?`, recentSourceID, pathKey(localPath)).Scan(&transientID); {
		case errors.Is(lookupErr, sql.ErrNoRows):
		case lookupErr != nil:
			_ = tx.Rollback()
			return nil, lookupErr
		}
		if transientID != "" {
			pathsToRemove, deleteErr := deleteThumbnailsTx(tx, `item_id=?`, transientID)
			if deleteErr != nil {
				_ = tx.Rollback()
				return nil, deleteErr
			}
			fileThumbnailPaths = append(fileThumbnailPaths, pathsToRemove...)
			if _, deleteErr = tx.Exec(`DELETE FROM recent_activity WHERE item_id=?`, transientID); deleteErr != nil {
				_ = tx.Rollback()
				return nil, deleteErr
			}
			if _, deleteErr = tx.Exec(`DELETE FROM items_fts WHERE item_id=?`, transientID); deleteErr != nil {
				_ = tx.Rollback()
				return nil, deleteErr
			}
			if _, deleteErr = tx.Exec(`DELETE FROM items WHERE id=?`, transientID); deleteErr != nil {
				_ = tx.Rollback()
				return nil, deleteErr
			}
		}
		item, err := upsertItemTx(tx, addedFilesSourceID, localPath, false)
		if err != nil {
			if rollbackErr := rollbackFile(err); rollbackErr != nil {
				_ = tx.Rollback()
				return nil, rollbackErr
			}
			failures = append(failures, fmt.Sprintf("%q: %v", rawPath, err))
			continue
		}
		if _, err = tx.Exec(`RELEASE ` + savepoint); err != nil {
			_ = tx.Rollback()
			return nil, err
		}
		thumbnailPaths = append(thumbnailPaths, fileThumbnailPaths...)
		item.SourceName = "Added Files"
		items = append(items, item)
		ids = append(ids, item.ID)
	}
	var count int64
	if err = tx.QueryRow(`SELECT COUNT(*) FROM items WHERE source_id=?`, addedFilesSourceID).Scan(&count); err != nil {
		_ = tx.Rollback()
		return nil, err
	}
	if _, err = tx.Exec(`UPDATE sources SET item_count=?, last_sync_at=? WHERE id=?`, count, time.Now().UTC().Format(time.RFC3339Nano), addedFilesSourceID); err != nil {
		_ = tx.Rollback()
		return nil, err
	}
	if len(ids) == 0 {
		_ = tx.Rollback()
		if len(failures) == 0 {
			return nil, fmt.Errorf("no files were provided")
		}
		return nil, fmt.Errorf("no files were added: %s", strings.Join(failures, "; "))
	}
	change, err := recordChangeTx(tx, "items-added", ids)
	if err == nil {
		err = tx.Commit()
	} else {
		_ = tx.Rollback()
	}
	if err != nil {
		return nil, err
	}
	s.removeThumbnailFiles(thumbnailPaths)
	s.mu.Unlock()
	locked = false
	s.notifyChange(change)
	return items, nil
}

func (s *libraryService) AddDroppedPaths(paths []string) (droppedPathsResult, error) {
	result := droppedPathsResult{Sources: []sourceView{}, Items: []itemView{}}
	files := make([]string, 0, len(paths))
	for _, rawPath := range paths {
		localPath, err := canonicalPath(rawPath)
		if err != nil {
			continue
		}
		info, err := os.Stat(localPath)
		if err != nil {
			continue
		}
		if info.IsDir() {
			source, err := s.AddSource(localPath)
			if err == nil {
				result.Sources = append(result.Sources, source)
			}
			continue
		}
		if info.Mode().IsRegular() {
			if _, supported := classifyMedia(localPath); supported {
				files = append(files, localPath)
			}
		}
	}
	if len(files) > 0 {
		items, err := s.AddFiles(files)
		if err != nil {
			return result, err
		}
		result.Items = items
	}
	return result, nil
}

func (s *libraryService) RemoveAddedItems(itemIDs []string) (int, error) {
	s.mu.Lock()
	locked := true
	defer func() {
		if locked {
			s.mu.Unlock()
		}
	}()
	if err := s.ensureReadyLocked(); err != nil {
		return 0, err
	}
	tx, err := s.db.Begin()
	if err != nil {
		return 0, err
	}
	removed := []string{}
	thumbnailPaths := []string{}
	for _, id := range itemIDs {
		var sourceID string
		// Only a genuinely absent row may be skipped. Treating a lookup failure
		// as "not found" would report a removal that never happened.
		switch err := tx.QueryRow(`SELECT source_id FROM items WHERE id=?`, id).Scan(&sourceID); {
		case errors.Is(err, sql.ErrNoRows):
			continue
		case err != nil:
			_ = tx.Rollback()
			return 0, err
		}
		if sourceID != addedFilesSourceID {
			continue
		}
		paths, err := deleteThumbnailsTx(tx, `item_id=?`, id)
		if err != nil {
			_ = tx.Rollback()
			return 0, err
		}
		thumbnailPaths = append(thumbnailPaths, paths...)
		for _, statement := range []string{
			`DELETE FROM recent_activity WHERE item_id=?`,
			`DELETE FROM items_fts WHERE item_id=?`,
			`DELETE FROM items WHERE id=?`,
		} {
			if _, err := tx.Exec(statement, id); err != nil {
				_ = tx.Rollback()
				return 0, err
			}
		}
		removed = append(removed, id)
	}
	if len(removed) == 0 {
		_ = tx.Rollback()
		return 0, nil
	}
	if _, err := tx.Exec(`UPDATE sources SET item_count=(SELECT COUNT(*) FROM items WHERE source_id=?) WHERE id=?`, addedFilesSourceID, addedFilesSourceID); err != nil {
		_ = tx.Rollback()
		return 0, err
	}
	change, err := recordChangeTx(tx, "items-removed", removed)
	if err == nil {
		err = tx.Commit()
	} else {
		_ = tx.Rollback()
	}
	if err != nil {
		return 0, err
	}
	s.removeThumbnailFiles(thumbnailPaths)
	s.mu.Unlock()
	locked = false
	s.notifyChange(change)
	return len(removed), nil
}

func (s *libraryService) RemoveMissingItems(itemIDs []string) (int, error) {
	s.mu.Lock()
	locked := true
	defer func() {
		if locked {
			s.mu.Unlock()
		}
	}()
	if err := s.ensureReadyLocked(); err != nil {
		return 0, err
	}
	tx, err := s.db.Begin()
	if err != nil {
		return 0, err
	}
	removed := []string{}
	thumbnailPaths := []string{}
	affectedSources := map[string]struct{}{}
	for _, id := range itemIDs {
		var sourceID, availability string
		// Only a genuinely absent row may be skipped. Treating a lookup failure
		// as "not found" would report a removal that never happened.
		switch err := tx.QueryRow(`SELECT source_id, availability FROM items WHERE id=?`, id).Scan(&sourceID, &availability); {
		case errors.Is(err, sql.ErrNoRows):
			continue
		case err != nil:
			_ = tx.Rollback()
			return 0, err
		}
		if availability != "missing" {
			continue
		}
		paths, err := deleteThumbnailsTx(tx, `item_id=?`, id)
		if err != nil {
			_ = tx.Rollback()
			return 0, err
		}
		thumbnailPaths = append(thumbnailPaths, paths...)
		for _, statement := range []string{
			`DELETE FROM recent_activity WHERE item_id=?`,
			`DELETE FROM items_fts WHERE item_id=?`,
			`DELETE FROM items WHERE id=?`,
		} {
			if _, err := tx.Exec(statement, id); err != nil {
				_ = tx.Rollback()
				return 0, err
			}
		}
		affectedSources[sourceID] = struct{}{}
		removed = append(removed, id)
	}
	if len(removed) == 0 {
		_ = tx.Rollback()
		return 0, nil
	}
	for sourceID := range affectedSources {
		if _, err := tx.Exec(`UPDATE sources SET item_count=(SELECT COUNT(*) FROM items WHERE source_id=?) WHERE id=?`, sourceID, sourceID); err != nil {
			_ = tx.Rollback()
			return 0, err
		}
	}
	change, err := recordChangeTx(tx, "items-removed", removed)
	if err == nil {
		err = tx.Commit()
	} else {
		_ = tx.Rollback()
	}
	if err != nil {
		return 0, err
	}
	s.removeThumbnailFiles(thumbnailPaths)
	s.mu.Unlock()
	locked = false
	s.notifyChange(change)
	return len(removed), nil
}

func scanItem(scanner interface{ Scan(...any) error }) (itemView, int, error) {
	var item itemView
	var recent sql.NullString
	var transient int
	err := scanner.Scan(&item.ID, &item.SourceID, &item.ProviderItemID, &item.ParentID, &item.Kind, &item.DisplayName,
		&item.FileName, &item.MimeType, &item.Size, &item.ModifiedAt, &item.Availability, &item.SourceName,
		&item.LocalPath, &item.ContentIdentity, &recent, &transient)
	if recent.Valid {
		item.RecentAt = &recent.String
	}
	return item, transient, err
}

const itemSelectColumns = `i.id,i.source_id,i.provider_item_id,i.parent_id,i.kind,i.display_name,i.file_name,i.mime_type,
	i.size_bytes,i.modified_at,CASE WHEN s.status='offline' THEN 'source-offline' ELSE i.availability END,
	COALESCE(s.display_name,'Recent'),i.local_path,i.content_identity,r.last_used_at,i.transient`

func (s *libraryService) GetItem(itemID string) (*itemView, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.ensureReadyLocked(); err != nil {
		return nil, err
	}
	row := s.db.QueryRow(`SELECT `+itemSelectColumns+` FROM items i LEFT JOIN sources s ON s.id=i.source_id
		LEFT JOIN recent_activity r ON r.item_id=i.id WHERE i.id=?`, itemID)
	item, _, err := scanItem(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return &item, err
}

func normalizeQuery(options queryOptions) queryOptions {
	options.Query = strings.TrimSpace(options.Query)
	if len(options.Query) > 300 {
		options.Query = options.Query[:300]
	}
	if options.Limit <= 0 {
		options.Limit = 60
	}
	if options.Limit > 200 {
		options.Limit = 200
	}
	if options.Offset < 0 {
		options.Offset = 0
	}
	if options.Sort != "modified" && options.Sort != "recent" {
		options.Sort = "name"
	}
	return options
}

func hasSearchableFTSRune(value string) bool {
	for _, r := range value {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			return true
		}
	}
	return false
}

func ftsQuery(query string) string {
	parts := strings.Fields(query)
	quoted := make([]string, 0, len(parts))
	for _, part := range parts {
		if !hasSearchableFTSRune(part) {
			continue
		}
		quoted = append(quoted, `"`+strings.ReplaceAll(part, `"`, `""`)+`"*`)
	}
	return strings.Join(quoted, " AND ")
}

func escapeLikePattern(value string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(value)
}

func (s *libraryService) Query(raw queryOptions) (queryResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.ensureReadyLocked(); err != nil {
		return queryResult{}, err
	}
	options := normalizeQuery(raw)
	where := []string{"1=1"}
	args := []any{}
	joinRecent := options.SourceID == recentSourceID || options.Sort == "recent"
	if options.SourceID == recentSourceID {
		where = append(where, "r.item_id IS NOT NULL")
	} else {
		where = append(where, "i.transient=0")
	}
	if options.SourceID != "" && options.SourceID != "all" && options.SourceID != recentSourceID {
		where = append(where, "i.source_id=?")
		args = append(args, options.SourceID)
	}
	if options.ParentID != "" {
		where = append(where, `(i.parent_id=? OR i.parent_id LIKE ? ESCAPE '\')`)
		args = append(args, options.ParentID, escapeLikePattern(options.ParentID)+"/%")
	}
	if len(options.Kinds) > 0 {
		placeholders := make([]string, len(options.Kinds))
		for index, kind := range options.Kinds {
			placeholders[index] = "?"
			args = append(args, kind)
		}
		where = append(where, "i.kind IN ("+strings.Join(placeholders, ",")+")")
	}
	if options.Availability != "" {
		where = append(where, "(CASE WHEN s.status='offline' THEN 'source-offline' ELSE i.availability END)=?")
		args = append(args, options.Availability)
	}
	if options.Query != "" {
		compiled := ftsQuery(options.Query)
		if compiled == "" {
			return queryResult{Items: []itemView{}, Total: 0, HasMore: false}, nil
		}
		where = append(where, "i.id IN (SELECT item_id FROM items_fts WHERE items_fts MATCH ?)")
		args = append(args, compiled)
	}
	from := ` FROM items i LEFT JOIN sources s ON s.id=i.source_id LEFT JOIN recent_activity r ON r.item_id=i.id `
	_ = joinRecent
	condition := " WHERE " + strings.Join(where, " AND ")
	var total int
	if err := s.db.QueryRow("SELECT COUNT(*)"+from+condition, args...).Scan(&total); err != nil {
		return queryResult{}, err
	}
	order := "i.display_name COLLATE NOCASE, i.id"
	if options.Sort == "modified" {
		order = "i.modified_at DESC, i.id"
	}
	if options.Sort == "recent" || options.SourceID == recentSourceID {
		order = "r.last_used_at DESC, i.id"
	}
	queryArgs := append(append([]any{}, args...), options.Limit, options.Offset)
	rows, err := s.db.Query("SELECT "+itemSelectColumns+from+condition+" ORDER BY "+order+" LIMIT ? OFFSET ?", queryArgs...)
	if err != nil {
		return queryResult{}, err
	}
	defer rows.Close()
	items := []itemView{}
	for rows.Next() {
		item, _, err := scanItem(rows)
		if err != nil {
			return queryResult{}, err
		}
		items = append(items, item)
	}
	return queryResult{Revision: s.revisionLocked(), Items: items, Total: total, Offset: options.Offset,
		Limit: options.Limit, HasMore: options.Offset+len(items) < total}, nil
}

func (s *libraryService) ListFolders(sourceID, parentID string) ([]folderView, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.ensureReadyLocked(); err != nil {
		return nil, err
	}
	if sourceID == "" || sourceID == "all" || sourceID == recentSourceID || sourceID == addedFilesSourceID {
		return []folderView{}, nil
	}
	rows, err := s.db.Query(`SELECT parent_id FROM items WHERE source_id=? AND parent_id<>''`, sourceID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	folders := map[string]*folderView{}
	parentID = strings.Trim(strings.ReplaceAll(parentID, "\\", "/"), "/")
	for rows.Next() {
		var itemParent string
		_ = rows.Scan(&itemParent)
		remainder := itemParent
		if parentID != "" {
			prefix := parentID + "/"
			if !strings.HasPrefix(itemParent, prefix) {
				continue
			}
			remainder = strings.TrimPrefix(itemParent, prefix)
		}
		name := strings.Split(remainder, "/")[0]
		if name == "" {
			continue
		}
		id := name
		if parentID != "" {
			id = parentID + "/" + name
		}
		if folders[id] == nil {
			folders[id] = &folderView{ID: id, Name: name}
		}
		folders[id].ItemCount++
	}
	result := make([]folderView, 0, len(folders))
	for _, folder := range folders {
		result = append(result, *folder)
	}
	sort.Slice(result, func(i, j int) bool { return strings.ToLower(result[i].Name) < strings.ToLower(result[j].Name) })
	return result, nil
}

func (s *libraryService) RecordActivity(input activityInput) (*activityResult, error) {
	s.mu.Lock()
	locked := true
	defer func() {
		if locked {
			s.mu.Unlock()
		}
	}()
	if err := s.ensureReadyLocked(); err != nil {
		return nil, err
	}
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	itemID := input.ItemID
	if itemID == "" && input.LocalPath != "" {
		localPath, err := canonicalPath(input.LocalPath)
		if err != nil {
			_ = tx.Rollback()
			return nil, err
		}
		if strings.TrimSpace(input.SourceID) != "" {
			_ = tx.QueryRow(`
				SELECT id FROM items
				WHERE source_id=? AND path_key=? AND transient=0
				LIMIT 1
			`, strings.TrimSpace(input.SourceID), pathKey(localPath)).Scan(&itemID)
		} else {
			// A path may be indexed by several folder sources as well as Added
			// Files. Prefer the durable Added Files identity and use a stable
			// source/id order instead of whichever row SQLite happens to return.
			_ = tx.QueryRow(`
				SELECT id FROM items
				WHERE path_key=? AND transient=0
				ORDER BY CASE WHEN source_id=? THEN 0 ELSE 1 END, source_id, id
				LIMIT 1
			`, pathKey(localPath), addedFilesSourceID).Scan(&itemID)
		}
		if itemID == "" {
			item, err := upsertItemTx(tx, recentSourceID, localPath, true)
			if err != nil {
				_ = tx.Rollback()
				return nil, err
			}
			itemID = item.ID
		}
	}
	var exists int
	if itemID == "" || tx.QueryRow(`SELECT 1 FROM items WHERE id=?`, itemID).Scan(&exists) != nil {
		_ = tx.Rollback()
		return nil, nil
	}
	action := input.ActionKind
	if action != "scheduled" && action != "applied" {
		action = "previewed"
	}
	retention := input.RetentionState
	if retention != "kept" {
		retention = "transient"
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, err = tx.Exec(`INSERT INTO recent_activity(item_id,action_kind,project_id,last_used_at,retention_state) VALUES(?,?,?,?,?)
		ON CONFLICT(item_id) DO UPDATE SET action_kind=excluded.action_kind,project_id=excluded.project_id,
		last_used_at=excluded.last_used_at,retention_state=excluded.retention_state`, itemID, action, input.ProjectID, now, retention)
	if err != nil {
		_ = tx.Rollback()
		return nil, err
	}
	if _, err = tx.Exec(`DELETE FROM recent_activity WHERE item_id IN (SELECT item_id FROM recent_activity ORDER BY last_used_at DESC LIMIT -1 OFFSET ?)`, maxRecentItems); err != nil {
		_ = tx.Rollback()
		return nil, err
	}
	thumbnailPaths, err := deleteThumbnailsTx(tx, `item_id IN (SELECT id FROM items WHERE transient=1 AND id NOT IN (SELECT item_id FROM recent_activity))`)
	if err != nil {
		_ = tx.Rollback()
		return nil, err
	}
	if _, err = tx.Exec(`DELETE FROM items_fts WHERE item_id IN (SELECT id FROM items WHERE transient=1 AND id NOT IN (SELECT item_id FROM recent_activity))`); err != nil {
		_ = tx.Rollback()
		return nil, err
	}
	if _, err = tx.Exec(`DELETE FROM items WHERE transient=1 AND id NOT IN (SELECT item_id FROM recent_activity)`); err != nil {
		_ = tx.Rollback()
		return nil, err
	}
	change, err := recordChangeTx(tx, "recent-changed", []string{itemID})
	if err == nil {
		err = tx.Commit()
	} else {
		_ = tx.Rollback()
	}
	if err != nil {
		return nil, err
	}
	s.removeThumbnailFiles(thumbnailPaths)
	s.mu.Unlock()
	locked = false
	s.notifyChange(change)
	return &activityResult{ItemID: itemID, LastUsedAt: now}, nil
}

func (s *libraryService) scheduleSourceRescanLocked(sourceID string, delay time.Duration) {
	if timer := s.rescanTimers[sourceID]; timer != nil {
		timer.Stop()
	}
	id := sourceID
	s.rescanTimers[id] = time.AfterFunc(delay, func() { _, _ = s.ScanSource(id) })
}

func (s *libraryService) recoverFromWatcherError() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return
	}
	for sourceID := range s.watchedBySource {
		s.scheduleSourceRescanLocked(sourceID, 0)
	}
}

func (s *libraryService) watchLoop(watcher *fsnotify.Watcher) {
	for {
		select {
		case event, ok := <-watcher.Events:
			if !ok {
				return
			}
			s.handleWatchEvent(event)
		case _, ok := <-watcher.Errors:
			if !ok {
				return
			}
			s.recoverFromWatcherError()
		case <-s.stop:
			return
		}
	}
}

func (s *libraryService) handleWatchEvent(event fsnotify.Event) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return
	}
	notified := make(map[string]struct{})
	for _, key := range []string{pathKey(event.Name), pathKey(filepath.Dir(event.Name))} {
		for sourceID := range s.ownersByDir[key] {
			if _, seen := notified[sourceID]; seen {
				continue
			}
			notified[sourceID] = struct{}{}
			s.sourceEventSeq[sourceID]++
			s.scheduleSourceRescanLocked(sourceID, 350*time.Millisecond)
		}
	}
	if event.Op&(fsnotify.Remove|fsnotify.Rename) != 0 {
		// The backend drops inode watches on removal/move. Forget every owner
		// so a replacement at the same path gets a fresh watch on the next scan.
		key := pathKey(event.Name)
		if owners := s.ownersByDir[key]; len(owners) != 0 {
			for sourceID := range owners {
				delete(s.watchedBySource[sourceID], key)
			}
			delete(s.ownersByDir, key)
			if s.watcher != nil {
				_ = s.watcher.Remove(event.Name)
			}
		}
	}
}

func (s *libraryService) pollLoop() {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			_, _ = s.RefreshAll()
		case <-s.stop:
			return
		}
	}
}

func (s *libraryService) currentSourceEventSeq(sourceID string, scanToken uint64) (uint64, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.db == nil || s.activeScanToken[sourceID] != scanToken {
		return 0, false
	}
	return s.sourceEventSeq[sourceID], true
}

func (s *libraryService) ensureSourceWatchDir(sourceID string, scanToken uint64, directory string) bool {
	key := pathKey(directory)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.db == nil || s.activeScanToken[sourceID] != scanToken {
		return false
	}
	if s.watcher == nil {
		return true
	}
	if s.watchedBySource[sourceID] == nil {
		s.watchedBySource[sourceID] = make(map[string]string)
	}
	if _, already := s.watchedBySource[sourceID][key]; already {
		return true
	}
	if s.ownersByDir[key] == nil {
		if err := s.watcher.Add(directory); err != nil {
			return true
		}
		s.ownersByDir[key] = make(map[string]struct{})
	}
	s.ownersByDir[key][sourceID] = struct{}{}
	s.watchedBySource[sourceID][key] = directory
	return true
}

func (s *libraryService) removeSourceWatchesLocked(sourceID string) {
	delete(s.activeScanToken, sourceID)
	delete(s.sourceEventSeq, sourceID)
	for key, directory := range s.watchedBySource[sourceID] {
		owners := s.ownersByDir[key]
		delete(owners, sourceID)
		if len(owners) == 0 {
			if s.watcher != nil {
				_ = s.watcher.Remove(directory)
			}
			delete(s.ownersByDir, key)
		}
	}
	delete(s.watchedBySource, sourceID)
	if timer := s.rescanTimers[sourceID]; timer != nil {
		timer.Stop()
		delete(s.rescanTimers, sourceID)
	}
}

func (s *libraryService) syncSourceWatchesLocked(sourceID string, directories []string, pruneRemoved bool) {
	if s.watcher == nil {
		return
	}
	if s.watchedBySource[sourceID] == nil {
		s.watchedBySource[sourceID] = make(map[string]string)
	}
	keep := make(map[string]string, len(directories))
	for _, directory := range directories {
		key := pathKey(directory)
		keep[key] = directory
		if _, already := s.watchedBySource[sourceID][key]; already {
			continue
		}
		if s.ownersByDir[key] == nil {
			if err := s.watcher.Add(directory); err != nil {
				continue
			}
			s.ownersByDir[key] = make(map[string]struct{})
		}
		s.ownersByDir[key][sourceID] = struct{}{}
		s.watchedBySource[sourceID][key] = directory
	}
	if !pruneRemoved {
		return
	}
	for key, directory := range s.watchedBySource[sourceID] {
		if _, stillPresent := keep[key]; stillPresent {
			continue
		}
		owners := s.ownersByDir[key]
		delete(owners, sourceID)
		if len(owners) == 0 {
			_ = s.watcher.Remove(directory)
			delete(s.ownersByDir, key)
		}
		delete(s.watchedBySource[sourceID], key)
	}
}
