package songimport

import (
	"bufio"
	"bytes"
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"

	"golang.org/x/text/encoding/charmap"
)

// SQLite and Paradox both use Songs.db. Check the header before resolving companions.
func ewParadox(path string) (bool, error) {
	f, err := os.Open(path)
	if err != nil {
		return false, err
	}
	defer f.Close()
	var h [120]byte
	n, err := io.ReadFull(f, h[:])
	if n >= 16 && string(h[:16]) == "SQLite format 3\x00" {
		return false, nil
	}
	if err == nil && binary.LittleEndian.Uint16(h[:]) > 0 && binary.LittleEndian.Uint16(h[2:]) >= 120 && h[5] >= 1 && h[5] <= 32 && binary.LittleEndian.Uint16(h[33:]) > 0 {
		return true, nil
	}
	return false, fmt.Errorf("unrecognized EasyWorship song database header")
}

type paradoxRecord struct {
	RecID                                                                     *int64
	TitleBase64, WordsBase64, Author, Copyright, Administrator, Number, Error []byte
	Encoding                                                                  string
	Custom                                                                    bool
}

func (r paradoxRecord) song(path string) EWRow {
	// Legacy metadata uses the Windows encoding associated with the database language.
	cp := charmap.Windows1252
	switch r.Encoding {
	case "CP852", "CP1250":
		cp = charmap.Windows1250
	case "CP866", "CP855", "CP1251":
		cp = charmap.Windows1251
	case "CP737", "CP869", "CP1253":
		cp = charmap.Windows1253
	case "CP857", "CP1254":
		cp = charmap.Windows1254
	case "CP862", "CP1255":
		cp = charmap.Windows1255
	case "CP1256":
		cp = charmap.Windows1256
	case "CP775", "CP1257":
		cp = charmap.Windows1257
	case "CP1258":
		cp = charmap.Windows1258
	}
	decode := func(b []byte) string { s, _ := cp.NewDecoder().Bytes(b); return string(s) }
	row := EWRow{RowID: *r.RecID, Title: decode(r.TitleBase64), OriginalRTF: r.WordsBase64}
	if len(r.Error) > 0 {
		row.Error = string(r.Error)
		return row
	}
	if len(r.WordsBase64) == 0 || len(r.WordsBase64) > 2<<20 {
		row.Error = "Missing, empty or oversized lyric document"
		return row
	}
	meta := map[string]any{"title": row.Title, "author": decode(r.Author), "administrator": decode(r.Administrator), "copyright": decode(r.Copyright), "reference_number": decode(r.Number), "format": "paradox"}
	if r.Custom {
		row.Warnings = append(row.Warnings, "Legacy background or presentation overrides omitted")
	}
	h := sha256.New()
	_ = json.NewEncoder(h).Encode(r)
	row.Fingerprint = fmt.Sprintf("%x", h.Sum(nil))
	doc, err := ewDocument(path, meta, string(r.WordsBase64), &row)
	if err != nil {
		row.Error = err.Error()
	} else {
		row.Document = doc
		if number := decode(r.Number); number != "" {
			doc["metadata"].(map[string]any)["ccliNumber"] = number
		}
	}
	return row
}

const maxParadoxSourceBytes = 512 << 20

type paradoxSourceFile struct {
	info   os.FileInfo
	sha256 [32]byte
}

func readEWParadox(ctx context.Context, path string, after *int64, limit int, ids []int64, visit func(EWRow)) error {
	if ids != nil && len(ids) == 0 {
		return nil
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	name := "ems-paradox-linux-" + mapArch()
	if runtime.GOOS == "windows" {
		name = "ems-paradox-win32-" + mapArch() + ".exe"
	}
	helper := filepath.Join(filepath.Dir(exe), name)
	return readEWParadoxWithHelper(ctx, helper, path, after, limit, ids, nil, visit)
}

func readEWParadoxWithHelper(ctx context.Context, helper, path string, after *int64, limit int, ids []int64, betweenPages func(page int), visit func(EWRow)) error {
	if ids != nil && len(ids) == 0 {
		return nil
	}
	cursor := int64(math.MinInt64)
	if after != nil {
		cursor = *after
	}
	before, err := paradoxSources(path)
	if err != nil {
		return err
	}
	for page := 0; ; page++ {
		if page > 0 && betweenPages != nil {
			betweenPages(page)
		}
		args := []string{path, "page", strconv.FormatInt(cursor, 10)}
		if ids != nil {
			args = []string{path, "ids"}
			for _, id := range ids {
				args = append(args, strconv.FormatInt(id, 10))
			}
		}
		rows, err := paradoxPage(ctx, helper, args)
		if err != nil {
			return err
		}
		now, err := paradoxSources(path)
		if err != nil {
			return err
		}
		if !sameParadoxSnapshot(before, now) {
			return fmt.Errorf("EasyWorship library changed during read; retry with a closed copy")
		}
		for _, r := range rows {
			if ids == nil && *r.RecID <= cursor || ids != nil && !slices.Contains(ids, *r.RecID) {
				return fmt.Errorf("unexpected Paradox record ID")
			}
			cursor = *r.RecID
			visit(r.song(path))
		}
		if limit != 0 || ids != nil || len(rows) < EWPageSize {
			return nil
		}
	}
}

func sameParadoxSnapshot(before, now [2]*paradoxSourceFile) bool {
	for i, prev := range before {
		curr := now[i]
		if (prev == nil) != (curr == nil) {
			return false
		}
		if prev != nil && (!os.SameFile(prev.info, curr.info) || prev.info.Size() != curr.info.Size() || !prev.info.ModTime().Equal(curr.info.ModTime()) || prev.sha256 != curr.sha256) {
			return false
		}
	}
	return true
}

func snapshotParadoxFile(path string) (*paradoxSourceFile, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if info.Size() > maxParadoxSourceBytes {
		return nil, fmt.Errorf("oversized EasyWorship Paradox file: %s", filepath.Base(path))
	}
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(f, maxParadoxSourceBytes+1))
	if err != nil {
		return nil, err
	}
	if n > maxParadoxSourceBytes {
		return nil, fmt.Errorf("oversized EasyWorship Paradox file: %s", filepath.Base(path))
	}
	afterStat, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if afterStat.Size() != n || afterStat.Size() != info.Size() || !afterStat.ModTime().Equal(info.ModTime()) {
		return nil, fmt.Errorf("EasyWorship library changed during read; retry with a closed copy")
	}
	snap := &paradoxSourceFile{info: info}
	copy(snap.sha256[:], h.Sum(nil))
	return snap, nil
}

// A memo file can be absent for tables containing only inline values.
func paradoxSources(path string) ([2]*paradoxSourceFile, error) {
	var files [2]*paradoxSourceFile
	table, err := snapshotParadoxFile(path)
	if err != nil {
		return files, err
	}
	files[0] = table
	dir := filepath.Dir(path)
	base := strings.TrimSuffix(filepath.Base(path), filepath.Ext(path))
	wantMemo := base + ".mb"
	entries, err := os.ReadDir(dir)
	var memoPath string
	if err == nil {
		matches := 0
		for _, entry := range entries {
			if !entry.IsDir() && strings.EqualFold(entry.Name(), wantMemo) {
				memoPath = filepath.Join(dir, entry.Name())
				matches++
			}
		}
		if matches > 1 {
			return files, fmt.Errorf("ambiguous EasyWorship memo files in %s", dir)
		}
	} else if errors.Is(err, os.ErrPermission) {
		for _, ext := range []string{".MB", ".mb"} {
			cand := filepath.Join(dir, base+ext)
			if st, statErr := os.Stat(cand); statErr == nil && !st.IsDir() {
				memoPath = cand
				break
			}
		}
	} else {
		return files, err
	}
	if memoPath != "" {
		memo, err := snapshotParadoxFile(memoPath)
		if err != nil {
			return files, err
		}
		files[1] = memo
	}
	return files, nil
}

func mapArch() string {
	if runtime.GOARCH == "amd64" {
		return "x64"
	}
	return runtime.GOARCH
}

func paradoxPage(ctx context.Context, helper string, args []string) ([]paradoxRecord, error) {
	ctx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, helper, args...)
	cmd.WaitDelay = 5 * time.Second
	var diagnostic bytes.Buffer
	cmd.Stderr = &diagnostic
	out, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err = cmd.Start(); err != nil {
		return nil, fmt.Errorf("start EasyWorship Paradox reader: %w", err)
	}
	scanner := bufio.NewScanner(out)
	scanner.Buffer(make([]byte, 4096), 3<<20)
	var rows []paradoxRecord
	seen := map[int64]bool{}
	scanCancelled := false
	for scanner.Scan() {
		var r paradoxRecord
		err = json.Unmarshal(scanner.Bytes(), &r)
		if err != nil {
			break
		}
		if r.RecID == nil || seen[*r.RecID] || len(rows) >= EWPageSize {
			err = fmt.Errorf("invalid or duplicate Paradox record ID")
			break
		}
		seen[*r.RecID] = true
		rows = append(rows, r)
	}
	if err == nil {
		err = scanner.Err()
	}
	if err != nil && ctx.Err() == nil {
		scanCancelled = true
		cancel()
	}
	waitErr := cmd.Wait()
	if !scanCancelled && ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if !scanCancelled && waitErr != nil {
		return nil, fmt.Errorf("Paradox reader: %w %s", waitErr, strings.TrimSpace(diagnostic.String()))
	}
	if err != nil {
		if msg := strings.TrimSpace(diagnostic.String()); msg != "" {
			return nil, fmt.Errorf("Paradox reader: %w (%s)", err, msg)
		}
		return nil, err
	}
	if waitErr != nil {
		return nil, fmt.Errorf("Paradox reader: %w %s", waitErr, strings.TrimSpace(diagnostic.String()))
	}
	slices.SortFunc(rows, func(a, b paradoxRecord) int { return cmp.Compare(*a.RecID, *b.RecID) })
	return rows, nil
}
