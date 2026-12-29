/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/fsnotify/fsnotify"
	"github.com/zeebo/xxh3"
)

const (
	mediaFileHashAlg               = "xxh3-64"
	defaultDebounceMs              = 300
	defaultStabilityIntervalMs     = 500
	defaultStabilitySamples        = 3
	defaultMaxStabilityPolls       = 20
	defaultStatRetryCount          = 3
	defaultStatRetryInitialDelayMs = 100
	defaultHashRetryCount          = 3
	defaultHashRetryInitialDelayMs = 150
)

type rpcRequest struct {
	JSONRPC string           `json:"jsonrpc"`
	ID      *json.RawMessage `json:"id,omitempty"`
	Method  string           `json:"method"`
	Params  json.RawMessage  `json:"params,omitempty"`
}

type rpcResponse struct {
	JSONRPC string           `json:"jsonrpc"`
	ID      *json.RawMessage `json:"id,omitempty"`
	Result  any              `json:"result,omitempty"`
	Error   *rpcError        `json:"error,omitempty"`
}

type rpcNotification struct {
	JSONRPC string `json:"jsonrpc"`
	Method  string `json:"method"`
	Params  any    `json:"params,omitempty"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type watchItem struct {
	QueueItemID     string `json:"queueItemId,omitempty"`
	OriginalPath    string `json:"originalPath"`
	PinnedFileHash  string `json:"pinnedFileHash,omitempty"`
	PinnedSizeBytes *int64 `json:"pinnedSizeBytes,omitempty"`
	PinnedMtimeMs   *int64 `json:"pinnedMtimeMs,omitempty"`
}

func parseOptionalTruncatedInt64(raw json.RawMessage, fieldName string) (*int64, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil, nil
	}
	str := string(trimmed)
	if v, err := strconv.ParseInt(str, 10, 64); err == nil {
		return &v, nil
	}
	f, err := strconv.ParseFloat(str, 64)
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
		return nil, fmt.Errorf("invalid %s: %s", fieldName, str)
	}
	maxBound := math.Ldexp(1, 63)
	if f >= maxBound || f < -maxBound {
		return nil, fmt.Errorf("%s out of range: %s", fieldName, str)
	}
	v := int64(math.Trunc(f))
	return &v, nil
}

func (item *watchItem) UnmarshalJSON(data []byte) error {
	var raw struct {
		QueueItemID     string          `json:"queueItemId"`
		OriginalPath    string          `json:"originalPath"`
		PinnedFileHash  string          `json:"pinnedFileHash"`
		PinnedSizeBytes json.RawMessage `json:"pinnedSizeBytes"`
		PinnedMtimeMs   json.RawMessage `json:"pinnedMtimeMs"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	sizeBytes, err := parseOptionalTruncatedInt64(raw.PinnedSizeBytes, "pinnedSizeBytes")
	if err != nil {
		return err
	}
	mtimeMs, err := parseOptionalTruncatedInt64(raw.PinnedMtimeMs, "pinnedMtimeMs")
	if err != nil {
		return err
	}
	*item = watchItem{
		QueueItemID:     raw.QueueItemID,
		OriginalPath:    raw.OriginalPath,
		PinnedFileHash:  raw.PinnedFileHash,
		PinnedSizeBytes: sizeBytes,
		PinnedMtimeMs:   mtimeMs,
	}
	return nil
}

type watchOptionsPatch struct {
	DebounceMs              *int `json:"debounceMs,omitempty"`
	StabilityIntervalMs     *int `json:"stabilityIntervalMs,omitempty"`
	StabilitySamples        *int `json:"stabilitySamples,omitempty"`
	MaxStabilityPolls       *int `json:"maxStabilityPolls,omitempty"`
	StatRetryCount          *int `json:"statRetryCount,omitempty"`
	StatRetryInitialDelayMs *int `json:"statRetryInitialDelayMs,omitempty"`
	HashRetryCount          *int `json:"hashRetryCount,omitempty"`
	HashRetryInitialDelayMs *int `json:"hashRetryInitialDelayMs,omitempty"`
	PollIntervalMs          *int `json:"pollIntervalMs,omitempty"`
}

type watchOptions struct {
	DebounceMs              int
	StabilityIntervalMs     int
	StabilitySamples        int
	MaxStabilityPolls       int
	StatRetryCount          int
	StatRetryInitialDelayMs int
	HashRetryCount          int
	HashRetryInitialDelayMs int
	PollIntervalMs          int
}

type setWatchesParams struct {
	Items   []watchItem       `json:"items"`
	Options watchOptionsPatch `json:"options,omitempty"`
}

type hashFileParams struct {
	FilePath string `json:"filePath"`
}

type watchTarget struct {
	OriginalPath      string
	Dir               string
	DirKey            string
	EventKey          string
	QueueItemIDs      []string
	Baseline          *fileSignature
	PinnedFileHash    string
	PinnedSizeBytes   *int64
	HasBaseline       bool
	BaselineConflicts bool
}

type watchDirError struct {
	Dir   string `json:"dir"`
	Error string `json:"error"`
}

type watchSummary struct {
	WatchedItems       int             `json:"watchedItems"`
	WatchedFiles       int             `json:"watchedFiles"`
	WatchedDirectories int             `json:"watchedDirectories"`
	PollIntervalMs     int             `json:"pollIntervalMs,omitempty"`
	FailedDirectories  []watchDirError `json:"failedDirectories,omitempty"`
}

type fileSignature struct {
	Missing      bool
	SizeBytes    int64
	MtimeMs      int64
	ModifiedTime string
	FileHash     string
	FileHashAlg  string
}

type watchChanged struct {
	OriginalPath  string   `json:"originalPath"`
	QueueItemIDs  []string `json:"queueItemIds,omitempty"`
	Status        string   `json:"status"`
	SizeBytes     *int64   `json:"sizeBytes,omitempty"`
	MtimeMs       *int64   `json:"mtimeMs,omitempty"`
	ModifiedTime  string   `json:"modifiedTime,omitempty"`
	FileHash      string   `json:"fileHash,omitempty"`
	FileHashAlg   string   `json:"fileHashAlg,omitempty"`
	ErrorReason   string   `json:"errorReason,omitempty"`
	EventPath     string   `json:"eventPath,omitempty"`
	Op            string   `json:"op,omitempty"`
	DetectedBy    string   `json:"detectedBy,omitempty"`
	StableSamples int      `json:"stableSamples,omitempty"`
}

type watchError struct {
	Dir   string `json:"dir,omitempty"`
	Error string `json:"error"`
}

type watchServer struct {
	watcher        *fsnotify.Watcher
	out            *json.Encoder
	outMu          sync.Mutex
	mu             sync.RWMutex
	options        watchOptions
	generation     uint64
	dirs           map[string]string
	targetsByDir   map[string][]watchTarget
	targetsByKey   map[string]watchTarget
	timers         map[string]*time.Timer
	checksInFlight map[string]uint64
	checksQueued   map[string]bool
	observedByKey  map[string]fileSignature
	pollCancel     chan struct{}
}

func newWatchServer(watcher *fsnotify.Watcher, output io.Writer) *watchServer {
	return &watchServer{
		watcher:        watcher,
		out:            json.NewEncoder(output),
		options:        defaultWatchOptions(),
		dirs:           make(map[string]string),
		targetsByDir:   make(map[string][]watchTarget),
		targetsByKey:   make(map[string]watchTarget),
		timers:         make(map[string]*time.Timer),
		checksInFlight: make(map[string]uint64),
		checksQueued:   make(map[string]bool),
		observedByKey:  make(map[string]fileSignature),
	}
}

func defaultWatchOptions() watchOptions {
	return watchOptions{
		DebounceMs:              defaultDebounceMs,
		StabilityIntervalMs:     defaultStabilityIntervalMs,
		StabilitySamples:        defaultStabilitySamples,
		MaxStabilityPolls:       defaultMaxStabilityPolls,
		StatRetryCount:          defaultStatRetryCount,
		StatRetryInitialDelayMs: defaultStatRetryInitialDelayMs,
		HashRetryCount:          defaultHashRetryCount,
		HashRetryInitialDelayMs: defaultHashRetryInitialDelayMs,
		PollIntervalMs:          0,
	}
}

func positiveOrDefault(value *int, fallback int) int {
	if value == nil || *value <= 0 {
		return fallback
	}
	return *value
}

func nonNegativeOrDefault(value *int, fallback int) int {
	if value == nil || *value < 0 {
		return fallback
	}
	return *value
}

const maxRetryCount = 20

func clampRetryCount(value int) int {
	if value > maxRetryCount {
		return maxRetryCount
	}
	return value
}

func normalizeWatchOptions(patch watchOptionsPatch) watchOptions {
	defaults := defaultWatchOptions()
	return watchOptions{
		DebounceMs:              positiveOrDefault(patch.DebounceMs, defaults.DebounceMs),
		StabilityIntervalMs:     positiveOrDefault(patch.StabilityIntervalMs, defaults.StabilityIntervalMs),
		StabilitySamples:        positiveOrDefault(patch.StabilitySamples, defaults.StabilitySamples),
		MaxStabilityPolls:       positiveOrDefault(patch.MaxStabilityPolls, defaults.MaxStabilityPolls),
		StatRetryCount:          clampRetryCount(nonNegativeOrDefault(patch.StatRetryCount, defaults.StatRetryCount)),
		StatRetryInitialDelayMs: positiveOrDefault(patch.StatRetryInitialDelayMs, defaults.StatRetryInitialDelayMs),
		HashRetryCount:          clampRetryCount(nonNegativeOrDefault(patch.HashRetryCount, defaults.HashRetryCount)),
		HashRetryInitialDelayMs: positiveOrDefault(patch.HashRetryInitialDelayMs, defaults.HashRetryInitialDelayMs),
		PollIntervalMs:          nonNegativeOrDefault(patch.PollIntervalMs, defaults.PollIntervalMs),
	}
}

func comparablePathKey(filePath string) string {
	cleaned := filepath.Clean(filePath)
	if runtime.GOOS == "windows" {
		return strings.ToLower(cleaned)
	}
	return cleaned
}

func normalizePath(filePath string) (string, error) {
	if strings.TrimSpace(filePath) == "" {
		return "", errors.New("empty path")
	}
	absolute, err := filepath.Abs(filePath)
	if err != nil {
		return "", err
	}
	return filepath.Clean(absolute), nil
}

func uniqueStrings(values []string) []string {
	if len(values) < 2 {
		return values
	}
	seen := make(map[string]struct{}, len(values))
	out := make([]string, 0, len(values))
	for _, value := range values {
		if value == "" {
			continue
		}
		if _, ok := seen[value]; ok {
			continue
		}
		seen[value] = struct{}{}
		out = append(out, value)
	}
	return out
}

func normalizeDigest(raw string) string {
	trimmed := strings.ToLower(strings.TrimSpace(raw))
	if len(trimmed) == 0 {
		return ""
	}
	return trimmed
}

func int64PtrEqual(a, b *int64) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}

func itemBaselineSignature(item watchItem) (*fileSignature, string, *int64) {
	hash := normalizeDigest(item.PinnedFileHash)
	var sizeCopy *int64
	if item.PinnedSizeBytes != nil {
		v := *item.PinnedSizeBytes
		sizeCopy = &v
	}
	if item.PinnedSizeBytes == nil || item.PinnedMtimeMs == nil {
		return nil, hash, sizeCopy
	}
	sig := fileSignature{
		SizeBytes: *item.PinnedSizeBytes,
		MtimeMs:   *item.PinnedMtimeMs,
		FileHash:  hash,
	}
	if hash != "" {
		sig.FileHashAlg = mediaFileHashAlg
	}
	return &sig, hash, sizeCopy
}

func mergeTargetBaseline(target *watchTarget, item watchItem) {
	if target.BaselineConflicts {
		return
	}
	sig, hash, sizeCopy := itemBaselineSignature(item)
	if !target.HasBaseline {
		target.HasBaseline = true
		target.Baseline = sig
		target.PinnedFileHash = hash
		target.PinnedSizeBytes = sizeCopy
		return
	}
	sameBaseline := (target.Baseline == nil && sig == nil) ||
		(target.Baseline != nil && sig != nil && *target.Baseline == *sig)
	if !sameBaseline || target.PinnedFileHash != hash || !int64PtrEqual(target.PinnedSizeBytes, sizeCopy) {
		target.BaselineConflicts = true
		target.Baseline = nil
		target.PinnedFileHash = ""
		target.PinnedSizeBytes = nil
	}
}

func targetsFromItems(items []watchItem) (map[string]watchTarget, map[string]string) {
	targets := make(map[string]watchTarget)
	dirs := make(map[string]string)
	for _, item := range items {
		originalPath, err := normalizePath(item.OriginalPath)
		if err != nil {
			continue
		}
		dir := filepath.Dir(originalPath)
		dirKey := comparablePathKey(dir)
		eventKey := comparablePathKey(originalPath)
		target := targets[eventKey]
		if target.OriginalPath == "" {
			target = watchTarget{
				OriginalPath: originalPath,
				Dir:          dir,
				DirKey:       dirKey,
				EventKey:     eventKey,
				QueueItemIDs: nil,
			}
		}
		if item.QueueItemID != "" {
			target.QueueItemIDs = append(target.QueueItemIDs, item.QueueItemID)
		}
		target.QueueItemIDs = uniqueStrings(target.QueueItemIDs)
		mergeTargetBaseline(&target, item)
		targets[eventKey] = target
		dirs[dirKey] = dir
	}
	return targets, dirs
}

func groupTargetsByDir(targets map[string]watchTarget) map[string][]watchTarget {
	grouped := make(map[string][]watchTarget)
	for _, target := range targets {
		grouped[target.DirKey] = append(grouped[target.DirKey], target)
	}
	for dirKey := range grouped {
		sort.Slice(grouped[dirKey], func(i, j int) bool {
			return grouped[dirKey][i].OriginalPath < grouped[dirKey][j].OriginalPath
		})
	}
	return grouped
}

func (server *watchServer) cancelPendingChecksLocked() {
	for eventKey, timer := range server.timers {
		timer.Stop()
		delete(server.timers, eventKey)
	}
	server.checksQueued = make(map[string]bool)
}

func (server *watchServer) stopPollingLocked() {
	if server.pollCancel == nil {
		return
	}
	close(server.pollCancel)
	server.pollCancel = nil
}

func (server *watchServer) restartPollingLocked(generation uint64) {
	server.stopPollingLocked()
	if server.options.PollIntervalMs <= 0 || len(server.targetsByKey) == 0 {
		return
	}
	cancel := make(chan struct{})
	server.pollCancel = cancel
	interval := time.Duration(server.options.PollIntervalMs) * time.Millisecond
	go server.runPolling(generation, interval, cancel)
}

func (server *watchServer) activeKeysForGenerationLocked(generation uint64) map[string]struct{} {
	active := make(map[string]struct{})
	for eventKey := range server.timers {
		active[eventKey] = struct{}{}
	}
	for eventKey, inFlightGen := range server.checksInFlight {
		if inFlightGen == generation {
			active[eventKey] = struct{}{}
		}
	}
	for eventKey, queued := range server.checksQueued {
		if queued {
			active[eventKey] = struct{}{}
		}
	}
	return active
}

func (server *watchServer) hasPendingOrInFlightCheck(eventKey string, generation uint64) bool {
	server.mu.RLock()
	defer server.mu.RUnlock()
	if server.generation != generation {
		return false
	}
	if server.timers[eventKey] != nil || server.checksQueued[eventKey] {
		return true
	}
	inFlightGen, inFlight := server.checksInFlight[eventKey]
	return inFlight && inFlightGen == generation
}

func (server *watchServer) setWatches(items []watchItem, options watchOptions) watchSummary {
	targets, nextDirs := targetsFromItems(items)
	nextTargetsByDir := groupTargetsByDir(targets)
	failed := make([]watchDirError, 0)

	server.mu.Lock()
	defer server.mu.Unlock()
	prevActive := server.activeKeysForGenerationLocked(server.generation)
	server.generation++
	generation := server.generation
	server.options = options
	server.cancelPendingChecksLocked()

	for dirKey, dir := range server.dirs {
		if _, keep := nextDirs[dirKey]; keep {
			continue
		}
		if err := server.watcher.Remove(dir); err != nil {
			log.Printf("failed to remove watch %s: %v", dir, err)
		}
		delete(server.dirs, dirKey)
	}

	for dirKey, dir := range nextDirs {
		if _, exists := server.dirs[dirKey]; exists {
			continue
		}
		if err := server.watcher.Add(dir); err != nil {
			failed = append(failed, watchDirError{Dir: dir, Error: err.Error()})
			server.notify("watch.error", watchError{Dir: dir, Error: err.Error()})
			continue
		}
		server.dirs[dirKey] = dir
	}

	server.targetsByKey = targets
	server.targetsByDir = nextTargetsByDir
	for eventKey := range server.observedByKey {
		if _, keep := targets[eventKey]; !keep {
			delete(server.observedByKey, eventKey)
		}
	}

	for eventKey, target := range targets {
		if existing, observed := server.observedByKey[eventKey]; !observed {
			if target.Baseline != nil {
				server.observedByKey[eventKey] = *target.Baseline
			} else if target.BaselineConflicts || target.PinnedFileHash != "" {
				prevActive[eventKey] = struct{}{}
			}
		} else if existing.FileHash == "" && target.Baseline != nil && metadataMatches(existing, *target.Baseline) && target.Baseline.FileHash != "" {
			existing.FileHash = target.Baseline.FileHash
			existing.FileHashAlg = target.Baseline.FileHashAlg
			server.observedByKey[eventKey] = existing
		}
	}
	for eventKey := range prevActive {
		if _, keep := targets[eventKey]; !keep {
			continue
		}
		server.armCheckLocked(eventKey, generation, "resumed")
	}
	server.restartPollingLocked(generation)
	return watchSummary{
		WatchedItems:       len(items),
		WatchedFiles:       len(targets),
		WatchedDirectories: len(server.dirs),
		PollIntervalMs:     server.options.PollIntervalMs,
		FailedDirectories:  failed,
	}
}

func (server *watchServer) clearWatches() watchSummary {
	return server.setWatches(nil, server.options)
}

func (server *watchServer) runEvents() {
	for {
		select {
		case event, ok := <-server.watcher.Events:
			if !ok {
				return
			}
			server.handleFsEvent(event)
		case err, ok := <-server.watcher.Errors:
			if !ok {
				return
			}
			server.notify("watch.error", watchError{Error: err.Error()})
		}
	}
}

func eventIsOnlyChmod(event fsnotify.Event) bool {
	return event.Op == fsnotify.Chmod
}

func eventMayAffectAnyTargetInDir(event fsnotify.Event) bool {
	return event.Op&(fsnotify.Create|fsnotify.Rename|fsnotify.Remove) != 0
}

// eventRelatesToTarget reports whether a directory-level create/rename/remove
// likely belongs to one watched file (Office lock/temp files), not every file in
// the same folder.
func eventRelatesToTarget(eventPath, targetPath string) bool {
	if comparablePathKey(eventPath) == comparablePathKey(targetPath) {
		return true
	}
	eventBase := filepath.Base(eventPath)
	targetBase := filepath.Base(targetPath)
	if runtime.GOOS == "windows" {
		eventBase = strings.ToLower(eventBase)
		targetBase = strings.ToLower(targetBase)
	}
	if eventBase == "" || targetBase == "" {
		return false
	}
	// Microsoft Office lock files: ~$Presentation.pptx
	if strings.HasPrefix(eventBase, "~$") && strings.HasSuffix(eventBase, targetBase) {
		return true
	}
	// Atomic-save backup suffix: Presentation.pptx~
	if strings.TrimSuffix(eventBase, "~") == targetBase {
		return true
	}
	// Same stem in the folder (Presentation.tmp while saving Presentation.pptx).
	targetExt := filepath.Ext(targetBase)
	targetStem := strings.TrimSuffix(targetBase, targetExt)
	if targetStem == "" {
		return false
	}
	eventStem := strings.TrimSuffix(eventBase, filepath.Ext(eventBase))
	return eventStem == targetStem
}

func (server *watchServer) handleFsEvent(event fsnotify.Event) {
	if eventIsOnlyChmod(event) {
		return
	}
	eventPath, err := normalizePath(event.Name)
	if err != nil {
		return
	}
	eventKey := comparablePathKey(eventPath)
	eventDirKey := comparablePathKey(filepath.Dir(eventPath))

	server.mu.RLock()
	generation := server.generation
	targets := append([]watchTarget(nil), server.targetsByDir[eventDirKey]...)
	server.mu.RUnlock()
	if len(targets) == 0 {
		return
	}

	scheduled := make(map[string]struct{})
	for _, target := range targets {
		if target.EventKey != eventKey {
			continue
		}
		scheduled[target.EventKey] = struct{}{}
		server.scheduleTargetCheck(target.EventKey, generation, "fsnotify", eventPath, event.Op.String())
	}
	if len(scheduled) > 0 && !eventMayAffectAnyTargetInDir(event) {
		return
	}
	if eventMayAffectAnyTargetInDir(event) {
		for _, target := range targets {
			if _, ok := scheduled[target.EventKey]; ok {
				continue
			}
			if !eventRelatesToTarget(eventPath, target.OriginalPath) {
				continue
			}
			server.scheduleTargetCheck(target.EventKey, generation, "fsnotify-related", eventPath, event.Op.String())
		}
	}
}

func (server *watchServer) targetSnapshot(eventKey string, generation uint64) (watchTarget, bool) {
	server.mu.RLock()
	defer server.mu.RUnlock()
	if generation != 0 && server.generation != generation {
		return watchTarget{}, false
	}
	target, ok := server.targetsByKey[eventKey]
	if !ok {
		return watchTarget{}, false
	}
	target.QueueItemIDs = append([]string(nil), target.QueueItemIDs...)
	return target, true
}

func (server *watchServer) armCheckLocked(eventKey string, generation uint64, detectedBy string) {
	if existing := server.timers[eventKey]; existing != nil {
		existing.Stop()
	}
	var timer *time.Timer
	timer = time.AfterFunc(time.Duration(server.options.DebounceMs)*time.Millisecond, func() {
		// Read timer under the lock used to install it, even for a zero delay.
		server.mu.Lock()
		if server.timers[eventKey] != timer {
			server.mu.Unlock()
			return
		}
		delete(server.timers, eventKey)
		target, options, ok := server.beginPathCheckLocked(eventKey, generation)
		server.mu.Unlock()
		if ok {
			server.inspectPath(target, generation, options, detectedBy)
		}
	})
	server.timers[eventKey] = timer
}

func (server *watchServer) scheduleTargetCheck(eventKey string, generation uint64, detectedBy, eventPath, op string) {
	server.mu.Lock()
	defer server.mu.Unlock()
	target, ok := server.targetsByKey[eventKey]
	if !ok || server.generation != generation {
		return
	}
	server.armCheckLocked(eventKey, generation, detectedBy)
	payload := watchChanged{
		OriginalPath: target.OriginalPath,
		QueueItemIDs: append([]string(nil), target.QueueItemIDs...),
		Status:       "stabilizing",
		EventPath:    eventPath,
		Op:           op,
		DetectedBy:   detectedBy,
	}
	server.notify("watch.changed", payload)
}

func (server *watchServer) beginPathCheckLocked(eventKey string, generation uint64) (watchTarget, watchOptions, bool) {
	if generation != server.generation {
		return watchTarget{}, watchOptions{}, false
	}
	target, ok := server.targetsByKey[eventKey]
	if !ok {
		return watchTarget{}, watchOptions{}, false
	}
	if inFlightGeneration, inFlight := server.checksInFlight[eventKey]; inFlight && inFlightGeneration == generation {
		server.checksQueued[eventKey] = true
		return watchTarget{}, watchOptions{}, false
	}
	server.checksInFlight[eventKey] = generation
	target.QueueItemIDs = append([]string(nil), target.QueueItemIDs...)
	return target, server.options, true
}

func (server *watchServer) finishPathCheck(eventKey string, generation uint64) {
	server.mu.Lock()
	if server.checksInFlight[eventKey] != generation {
		server.mu.Unlock()
		return
	}
	delete(server.checksInFlight, eventKey)
	queued := server.checksQueued[eventKey]
	delete(server.checksQueued, eventKey)
	_, stillWatched := server.targetsByKey[eventKey]
	currentGeneration := server.generation == generation
	server.mu.Unlock()
	if queued && currentGeneration && stillWatched {
		server.scheduleTargetCheck(eventKey, generation, "queued", "", "")
	}
}

func (server *watchServer) observedSignature(eventKey string) (fileSignature, bool) {
	server.mu.RLock()
	defer server.mu.RUnlock()
	signature, ok := server.observedByKey[eventKey]
	return signature, ok
}

func (server *watchServer) seedObservedSignature(eventKey string, generation uint64, signature fileSignature) bool {
	server.mu.Lock()
	defer server.mu.Unlock()
	if server.generation != generation {
		return false
	}
	if _, ok := server.targetsByKey[eventKey]; !ok {
		return false
	}
	if _, observed := server.observedByKey[eventKey]; observed {
		return false
	}
	server.observedByKey[eventKey] = signature
	return true
}

func (server *watchServer) commitChangedForGeneration(eventKey string, generation uint64, signature fileSignature, _ watchTarget, payload watchChanged) bool {
	server.mu.Lock()
	defer server.mu.Unlock()
	if server.generation != generation {
		return false
	}
	currentTarget, ok := server.targetsByKey[eventKey]
	if !ok {
		return false
	}
	server.observedByKey[eventKey] = signature
	currentTarget.QueueItemIDs = append([]string(nil), currentTarget.QueueItemIDs...)
	server.notifyChanged(currentTarget, payload)
	return true
}

func (server *watchServer) commitUnchangedForGeneration(eventKey string, generation uint64, signature fileSignature, detectedBy string) bool {
	server.mu.Lock()
	defer server.mu.Unlock()
	if server.generation != generation {
		return false
	}
	currentTarget, ok := server.targetsByKey[eventKey]
	if !ok {
		return false
	}
	server.observedByKey[eventKey] = signature
	currentTarget.QueueItemIDs = append([]string(nil), currentTarget.QueueItemIDs...)
	server.notifyChanged(currentTarget, watchChanged{
		Status:     "unchanged",
		DetectedBy: detectedBy,
	})
	return true
}

func (server *watchServer) commitNonReadyForGeneration(eventKey string, generation uint64, payload watchChanged) bool {
	server.mu.Lock()
	defer server.mu.Unlock()
	if server.generation != generation {
		return false
	}
	currentTarget, ok := server.targetsByKey[eventKey]
	if !ok {
		return false
	}
	if payload.Status == "missing" {
		server.observedByKey[eventKey] = fileSignature{Missing: true}
	}
	currentTarget.QueueItemIDs = append([]string(nil), currentTarget.QueueItemIDs...)
	server.notifyChanged(currentTarget, payload)
	return true
}

func metadataMatches(a, b fileSignature) bool {
	return a.Missing == b.Missing && a.SizeBytes == b.SizeBytes && a.MtimeMs == b.MtimeMs
}

func signatureMatches(a, b fileSignature) bool {
	return metadataMatches(a, b) && a.FileHash != "" && b.FileHash != "" && a.FileHash == b.FileHash
}

func (server *watchServer) inspectPath(target watchTarget, generation uint64, options watchOptions, detectedBy string) {
	eventKey := target.EventKey
	defer server.finishPathCheck(eventKey, generation)

	signature, status, reason := server.inspectStableFile(target, generation, options)
	if status != "ready" {
		if status == "cancelled" {
			return
		}
		server.commitNonReadyForGeneration(eventKey, generation, watchChanged{
			Status:      status,
			ErrorReason: reason,
			DetectedBy:  detectedBy,
		})
		return
	}

	previous, observed := server.observedSignature(eventKey)
	// Without pinned metadata, compare the first verified digest to the pin,
	// rather than treating the pin as an observation of the current file.
	pinnedMatches := !observed && target.PinnedFileHash != "" && target.PinnedFileHash == signature.FileHash &&
		(target.PinnedSizeBytes == nil || *target.PinnedSizeBytes == signature.SizeBytes)
	if (observed && signatureMatches(previous, signature)) || pinnedMatches {
		server.commitUnchangedForGeneration(eventKey, generation, signature, detectedBy)
		return
	}
	server.commitChangedForGeneration(
		eventKey,
		generation,
		signature,
		target,
		changedPayloadFromSignature(signature, detectedBy, options.StabilitySamples),
	)
}

func changedPayloadFromSignature(signature fileSignature, detectedBy string, stableSamples int) watchChanged {
	sizeBytes := signature.SizeBytes
	mtimeMs := signature.MtimeMs
	return watchChanged{
		Status:        "ready",
		SizeBytes:     &sizeBytes,
		MtimeMs:       &mtimeMs,
		ModifiedTime:  signature.ModifiedTime,
		FileHash:      signature.FileHash,
		FileHashAlg:   signature.FileHashAlg,
		DetectedBy:    detectedBy,
		StableSamples: stableSamples,
	}
}

func (server *watchServer) notifyChanged(target watchTarget, payload watchChanged) {
	payload.OriginalPath = target.OriginalPath
	payload.QueueItemIDs = append([]string(nil), target.QueueItemIDs...)
	server.notify("watch.changed", payload)
}

func fileMtimeMs(info os.FileInfo) int64 {
	return info.ModTime().UnixNano() / int64(time.Millisecond)
}

func fileModifiedTime(info os.FileInfo) string {
	return info.ModTime().UTC().Format(time.RFC3339Nano)
}

func statLocalFile(filePath string) (fileSignature, error) {
	handle, err := os.Open(filePath)
	if err != nil {
		return fileSignature{}, err
	}
	defer handle.Close()

	info, err := handle.Stat()
	if err != nil {
		return fileSignature{}, err
	}
	if !info.Mode().IsRegular() {
		return fileSignature{}, fmt.Errorf("not a regular file")
	}
	return fileSignature{
		SizeBytes:    info.Size(),
		MtimeMs:      fileMtimeMs(info),
		ModifiedTime: fileModifiedTime(info),
	}, nil
}

func retryDelay(initial time.Duration, attempt int) time.Duration {
	if initial <= 0 {
		return 0
	}
	maxDelay := 2 * time.Second
	if initial >= maxDelay || attempt <= 0 {
		if initial > maxDelay {
			return maxDelay
		}
		return initial
	}
	delay := initial
	for range attempt {
		if delay >= maxDelay/2 {
			return maxDelay
		}
		delay *= 2
	}
	return delay
}

func statLocalFileWithRetry(filePath string, options watchOptions) (fileSignature, error) {
	attempts := options.StatRetryCount + 1
	initialDelay := time.Duration(options.StatRetryInitialDelayMs) * time.Millisecond
	var lastErr error
	for attempt := 0; attempt < attempts; attempt++ {
		signature, err := statLocalFile(filePath)
		if err == nil {
			return signature, nil
		}
		if os.IsNotExist(err) {
			return fileSignature{}, err
		}
		lastErr = err
		if attempt < attempts-1 {
			time.Sleep(retryDelay(initialDelay, attempt))
		}
	}
	return fileSignature{}, lastErr
}

func hashLocalFile(filePath string) (string, error) {
	handle, err := os.Open(filePath)
	if err != nil {
		return "", err
	}
	defer handle.Close()

	hasher := xxh3.New()
	if _, err := io.Copy(hasher, handle); err != nil {
		return "", err
	}
	return fmt.Sprintf("%016x", hasher.Sum64()), nil
}

func hashLocalFileWithRetry(filePath string, options watchOptions) (string, error) {
	attempts := options.HashRetryCount + 1
	initialDelay := time.Duration(options.HashRetryInitialDelayMs) * time.Millisecond
	var lastErr error
	for attempt := 0; attempt < attempts; attempt++ {
		digest, err := hashLocalFile(filePath)
		if err == nil {
			return digest, nil
		}
		if os.IsNotExist(err) {
			return "", err
		}
		lastErr = err
		if attempt < attempts-1 {
			time.Sleep(retryDelay(initialDelay, attempt))
		}
	}
	return "", lastErr
}

func (server *watchServer) notifyStabilizing(target watchTarget, generation uint64, reason string) {
	server.mu.RLock()
	defer server.mu.RUnlock()
	if generation != server.generation {
		return
	}
	server.notifyChanged(target, watchChanged{
		Status:      "stabilizing",
		ErrorReason: reason,
	})
}

func (server *watchServer) waitForStableFile(target watchTarget, generation uint64, options watchOptions) (fileSignature, string, string) {
	var last fileSignature
	stableCount := 0
	interval := time.Duration(options.StabilityIntervalMs) * time.Millisecond
	for poll := 0; poll < options.MaxStabilityPolls; poll++ {
		if _, ok := server.targetSnapshot(target.EventKey, generation); !ok {
			return fileSignature{}, "cancelled", "watch changed"
		}

		signature, err := statLocalFileWithRetry(target.OriginalPath, options)
		if err != nil {
			if os.IsNotExist(err) {
				return fileSignature{}, "missing", "missing"
			}
			server.notifyStabilizing(target, generation, err.Error())
			time.Sleep(interval)
			continue
		}

		if stableCount > 0 && metadataMatches(last, signature) {
			stableCount++
		} else {
			last = signature
			stableCount = 1
		}
		if stableCount >= options.StabilitySamples {
			return signature, "ready", ""
		}
		time.Sleep(interval)
	}
	return fileSignature{}, "error", "file did not become stable"
}

func (server *watchServer) inspectStableFile(target watchTarget, generation uint64, options watchOptions) (fileSignature, string, string) {
	for pass := 0; pass < 2; pass++ {
		signature, status, reason := server.waitForStableFile(target, generation, options)
		if status != "ready" {
			return fileSignature{}, status, reason
		}

		digest, err := hashLocalFileWithRetry(target.OriginalPath, options)
		if err != nil {
			if os.IsNotExist(err) {
				return fileSignature{}, "missing", "missing"
			}
			return fileSignature{}, "error", err.Error()
		}

		after, err := statLocalFileWithRetry(target.OriginalPath, options)
		if err != nil {
			if os.IsNotExist(err) {
				return fileSignature{}, "missing", "missing"
			}
			return fileSignature{}, "error", err.Error()
		}
		if !metadataMatches(signature, after) {
			server.notifyStabilizing(target, generation, "changed during hash")
			continue
		}
		signature.FileHash = digest
		signature.FileHashAlg = mediaFileHashAlg
		return signature, "ready", ""
	}
	return fileSignature{}, "error", "file changed while hashing"
}

func (server *watchServer) runPolling(generation uint64, interval time.Duration, cancel <-chan struct{}) {
	server.pollOnce(generation)
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			server.pollOnce(generation)
		case <-cancel:
			return
		}
	}
}

func (server *watchServer) pollTargetsSnapshot(generation uint64) ([]watchTarget, watchOptions, bool) {
	server.mu.RLock()
	defer server.mu.RUnlock()
	if generation != server.generation {
		return nil, watchOptions{}, false
	}
	targets := make([]watchTarget, 0, len(server.targetsByKey))
	for _, target := range server.targetsByKey {
		target.QueueItemIDs = append([]string(nil), target.QueueItemIDs...)
		targets = append(targets, target)
	}
	return targets, server.options, true
}

func (server *watchServer) pollOnce(generation uint64) {
	targets, options, ok := server.pollTargetsSnapshot(generation)
	if !ok {
		return
	}
	for _, target := range targets {
		if server.hasPendingOrInFlightCheck(target.EventKey, generation) {
			continue
		}
		signature, err := statLocalFileWithRetry(target.OriginalPath, options)
		if err != nil {
			if os.IsNotExist(err) {
				if previous, observed := server.observedSignature(target.EventKey); !observed || !previous.Missing {
					server.scheduleTargetCheck(target.EventKey, generation, "poll", "", "")
				}
				continue
			}
			continue
		}
		previous, observed := server.observedSignature(target.EventKey)
		if !observed {
			if target.PinnedFileHash != "" || (target.PinnedSizeBytes != nil && *target.PinnedSizeBytes != signature.SizeBytes) {
				server.scheduleTargetCheck(target.EventKey, generation, "poll", "", "")
				continue
			}
			server.seedObservedSignature(target.EventKey, generation, signature)
			continue
		}
		if !metadataMatches(previous, signature) {
			server.scheduleTargetCheck(target.EventKey, generation, "poll", "", "")
		}
	}
}

func (server *watchServer) close() {
	server.mu.Lock()
	server.stopPollingLocked()
	server.cancelPendingChecksLocked()
	server.generation++
	server.mu.Unlock()
	_ = server.clearWatches()
	if err := server.watcher.Close(); err != nil {
		log.Printf("failed to close watcher: %v", err)
	}
}

func (server *watchServer) notify(method string, params any) {
	server.writeJSON(rpcNotification{
		JSONRPC: "2.0",
		Method:  method,
		Params:  params,
	})
}

func (server *watchServer) respond(id *json.RawMessage, result any, rpcErr *rpcError) {
	if id == nil {
		return
	}
	server.writeJSON(rpcResponse{
		JSONRPC: "2.0",
		ID:      id,
		Result:  result,
		Error:   rpcErr,
	})
}

func (server *watchServer) writeJSON(value any) {
	server.outMu.Lock()
	defer server.outMu.Unlock()
	if err := server.out.Encode(value); err != nil {
		log.Printf("failed to write rpc message: %v", err)
	}
}

func parseSetWatchesObjectParams(raw json.RawMessage, probe map[string]json.RawMessage) ([]watchItem, watchOptions, bool, error) {
	rawItems, hasItems := probe["items"]
	if !hasItems {
		return nil, defaultWatchOptions(), false, nil
	}
	if bytes.Equal(bytes.TrimSpace(rawItems), []byte("null")) {
		return nil, defaultWatchOptions(), true, errors.New("watch.set expects {items:[...]} or an item array")
	}
	var objectParams setWatchesParams
	if err := json.Unmarshal(raw, &objectParams); err != nil {
		return nil, defaultWatchOptions(), true, fmt.Errorf("watch.set invalid params: %w", err)
	}
	return objectParams.Items, normalizeWatchOptions(objectParams.Options), true, nil
}

func parseSetWatchesParams(raw json.RawMessage) ([]watchItem, watchOptions, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil, defaultWatchOptions(), nil
	}

	if trimmed[0] == '{' {
		var probe map[string]json.RawMessage
		if err := json.Unmarshal(trimmed, &probe); err != nil {
			return nil, defaultWatchOptions(), fmt.Errorf("watch.set invalid params: %w", err)
		}
		if items, opts, matched, err := parseSetWatchesObjectParams(trimmed, probe); matched {
			return items, opts, err
		}
		return nil, defaultWatchOptions(), errors.New("watch.set expects {items:[...]} or an item array")
	}

	if trimmed[0] == '[' {
		var positional []json.RawMessage
		if err := json.Unmarshal(trimmed, &positional); err != nil {
			return nil, defaultWatchOptions(), fmt.Errorf("watch.set invalid params: %w", err)
		}
		if len(positional) == 0 {
			return nil, defaultWatchOptions(), nil
		}
		first := bytes.TrimSpace(positional[0])
		if len(positional) == 1 && len(first) > 0 && first[0] == '[' {
			var items []watchItem
			if err := json.Unmarshal(first, &items); err != nil {
				return nil, defaultWatchOptions(), fmt.Errorf("watch.set invalid params: %w", err)
			}
			return items, defaultWatchOptions(), nil
		}
		if len(first) > 0 && first[0] == '{' {
			var probe map[string]json.RawMessage
			if err := json.Unmarshal(first, &probe); err == nil {
				if len(positional) == 1 {
					if items, opts, matched, err := parseSetWatchesObjectParams(first, probe); matched {
						return items, opts, err
					}
				}
				if _, hasOriginalPath := probe["originalPath"]; hasOriginalPath {
					var items []watchItem
					if err := json.Unmarshal(trimmed, &items); err != nil {
						return nil, defaultWatchOptions(), fmt.Errorf("watch.set invalid params: %w", err)
					}
					return items, defaultWatchOptions(), nil
				}
			}
		}
	}

	return nil, defaultWatchOptions(), errors.New("watch.set expects {items:[...]} or an item array")
}

func parseHashFileParams(raw json.RawMessage) (string, error) {
	if len(raw) == 0 {
		return "", errors.New("hash.file expects {filePath:string}")
	}

	var positional []json.RawMessage
	if err := json.Unmarshal(raw, &positional); err == nil {
		if len(positional) == 0 {
			return "", errors.New("hash.file expects {filePath:string}")
		}
		raw = positional[0]
	}

	var params hashFileParams
	if err := json.Unmarshal(raw, &params); err != nil || strings.TrimSpace(params.FilePath) == "" {
		return "", errors.New("hash.file expects {filePath:string}")
	}
	return params.FilePath, nil
}

func handleRequest(server *watchServer, req rpcRequest) (any, *rpcError) {
	switch req.Method {
	case "watch.ready":
		return map[string]any{
			"ok":      true,
			"backend": "fsnotify",
			"features": []string{
				"parent-directory-coalescing",
				"debounce",
				"stability-polling",
				"stat-hash-retry",
				"xxh3-64",
				"polling-fallback",
			},
		}, nil
	case "watch.set":
		items, options, err := parseSetWatchesParams(req.Params)
		if err != nil {
			return nil, &rpcError{Code: -32602, Message: err.Error()}
		}
		return server.setWatches(items, options), nil
	case "watch.clear":
		return server.clearWatches(), nil
	case "hash.file":
		filePath, err := parseHashFileParams(req.Params)
		if err != nil {
			return nil, &rpcError{Code: -32602, Message: err.Error()}
		}
		digest, err := hashLocalFile(filePath)
		if err != nil {
			return nil, &rpcError{Code: -32000, Message: err.Error()}
		}
		return digest, nil
	default:
		return nil, &rpcError{Code: -32601, Message: fmt.Sprintf("unknown method %q", req.Method)}
	}
}

func serveRPC(input io.Reader, server *watchServer) error {
	var wg sync.WaitGroup
	defer wg.Wait()
	hashSem := make(chan struct{}, 4)

	scanner := bufio.NewScanner(input)
	scanner.Buffer(make([]byte, 0, 64*1024), 10*1024*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var req rpcRequest
		if err := json.Unmarshal([]byte(line), &req); err != nil {
			server.notify("watch.error", watchError{Error: fmt.Sprintf("invalid json-rpc request: %v", err)})
			continue
		}
		if req.Method == "hash.file" {
			wg.Add(1)
			go func(r rpcRequest) {
				defer wg.Done()
				hashSem <- struct{}{}
				defer func() { <-hashSem }()
				result, rpcErr := handleRequest(server, r)
				server.respond(r.ID, result, rpcErr)
			}(req)
			continue
		}
		result, rpcErr := handleRequest(server, req)
		server.respond(req.ID, result, rpcErr)
	}
	return scanner.Err()
}

func main() {
	log.SetOutput(os.Stderr)
	log.SetFlags(0)

	watcher, err := fsnotify.NewWatcher()
	if err != nil {
		log.Fatalf("failed to create fsnotify watcher: %v", err)
	}
	server := newWatchServer(watcher, os.Stdout)
	go server.runEvents()

	if err := serveRPC(os.Stdin, server); err != nil {
		log.Printf("rpc input failed: %v", err)
	}
	server.close()
}
