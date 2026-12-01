package songimport

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/url"
	"path/filepath"
	"strconv"
	"strings"

	_ "modernc.org/sqlite"
)

type EWRow struct {
	RowID       int64          `json:"rowId,string"`
	Title       string         `json:"title"`
	Fingerprint string         `json:"fingerprint"`
	Warnings    []string       `json:"warnings,omitempty"`
	Error       string         `json:"error,omitempty"`
	Cues        int            `json:"cues"`
	Action      string         `json:"action,omitempty"`
	Document    map[string]any `json:"-"`
	OriginalRTF []byte         `json:"-"`
}

func ewURI(path string) string {
	path = filepath.ToSlash(path)
	u := url.URL{Scheme: "file", Path: path, RawQuery: "mode=ro"}
	if strings.HasPrefix(path, "//") {
		host, rest, _ := strings.Cut(path[2:], "/")
		u.Host = host
		u.Path = "/" + rest
	} else if !strings.HasPrefix(path, "/") {
		u.Path = "/" + path
	}
	return u.String()
}
func ewProjection(db *sql.DB, schema, table, alias string, fields []string) (string, error) {
	rows, e := db.Query("SELECT name FROM pragma_table_info(?, ?)", table, schema)
	if e != nil {
		return "", e
	}
	defer rows.Close()
	cols := map[string]bool{}
	for rows.Next() {
		var name string
		if e = rows.Scan(&name); e != nil {
			return "", e
		}
		cols[strings.ToLower(name)] = true
	}
	if e = rows.Err(); e != nil {
		return "", e
	}
	if !cols[fields[0]] {
		return "", fmt.Errorf("missing EasyWorship %s.%s", table, fields[0])
	}
	var parts []string
	for _, key := range fields {
		expr := "NULL"
		if cols[key] {
			expr = alias + "." + key
		}
		parts = append(parts, expr)
	}
	return strings.Join(parts, ","), nil
}

// Read at most one page. Both companions are attached read-only to the same
// connection so the join and every value fingerprinted come from one statement.
const EWPageSize = 32

func VisitEWPage(ctx context.Context, path string, after *int64, ids []int64, visit func(EWRow)) error {
	if len(ids) > EWPageSize {
		return fmt.Errorf("too many selected EasyWorship rows")
	}
	return visitEWRows(ctx, path, after, EWPageSize, ids, visit)
}

func VisitEWLibrary(ctx context.Context, path string, visit func(EWRow)) error {
	if IsEWDemoPack(path) {
		return visitEWDemoPack(ctx, path, visit)
	}
	return visitEWRows(ctx, path, nil, 0, nil, visit)
}

func visitEWRows(ctx context.Context, path string, after *int64, limit int, ids []int64, visit func(EWRow)) error {
	path, e := filepath.Abs(path)
	if e != nil {
		return e
	}
	if strings.EqualFold(filepath.Ext(path), ".ewp") {
		path, e = profileSongsPath(path)
		if e != nil {
			return e
		}
	}
	if !strings.EqualFold(filepath.Base(path), "Songs.db") {
		return fmt.Errorf("select EasyWorship Songs.db")
	}
	path, e = filepath.EvalSymlinks(path)
	if e != nil {
		return e
	}
	paradox, err := ewParadox(path)
	if err != nil {
		return err
	}
	if paradox {
		return readEWParadox(ctx, path, after, limit, ids, visit)
	}
	return readEWDatabases(ctx, path, path, after, limit, ids, visit)
}

func readEWDatabases(ctx context.Context, path, source string, after *int64, limit int, ids []int64, visit func(EWRow)) error {
	words, e := ewChild(filepath.Dir(path), "SongWords.db")
	if e != nil {
		return fmt.Errorf("open companion SongWords.db: %w", e)
	}
	db, e := sql.Open("sqlite", ewURI(path))
	if e != nil {
		return e
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	if _, e = db.Exec("ATTACH DATABASE ? AS lyrics", ewURI(words)); e != nil {
		return e
	}
	sf := []string{"title", "author", "copyright", "song_item_uid", "song_uid", "song_rev_uid", "administrator", "description", "tags", "provider_id", "vendor_id", "reference_number", "presentation_id", "layout_revision", "revision"}
	wf := []string{"song_id", "slide_uids", "slide_revisions", "slide_layout_revisions"}
	s, e := ewProjection(db, "main", "song", "s", sf)
	if e != nil {
		return e
	}
	w, e := ewProjection(db, "lyrics", "word", "w", wf)
	if e != nil {
		return e
	}
	// Also cap bytes inside SQLite before returning them to the sidecar.
	query := "SELECT s.rowid,(SELECT count(*) FROM lyrics.word copies WHERE copies.song_id=s.rowid)," + s + "," + w + ",CASE WHEN length(CAST(w.words AS blob))<=2097152 THEN w.words END FROM main.song s LEFT JOIN lyrics.word w ON w.rowid=(SELECT word.rowid FROM lyrics.word WHERE word.song_id=s.rowid LIMIT 1)"
	var args []any
	if ids != nil {
		if len(ids) == 0 {
			return nil
		}
		placeholders := make([]string, len(ids))
		for i, id := range ids {
			placeholders[i] = "?"
			args = append(args, id)
		}
		query += " WHERE s.rowid IN (" + strings.Join(placeholders, ",") + ")"
	} else if after != nil {
		query += " WHERE s.rowid>?"
		args = append(args, *after)
	}
	query += " ORDER BY s.rowid"
	if limit > 0 {
		query += " LIMIT ?"
		args = append(args, limit)
	}
	rows, e := db.QueryContext(ctx, query, args...)
	if e != nil {
		return e
	}
	defer rows.Close()

	keys := append(sf, wf...)
	for rows.Next() {
		var row EWRow
		var raw []byte
		values := make([]any, len(keys))
		var copies int
		dest := []any{&row.RowID, &copies}
		for i := range values {
			dest = append(dest, &values[i])
		}
		dest = append(dest, &raw)
		if e = rows.Scan(dest...); e != nil {
			return e
		}
		meta := map[string]any{}
		for i, k := range keys {
			meta[k] = values[i]
		}
		row.Title = ewString(meta["title"])
		h := sha256.New()
		_ = json.NewEncoder(h).Encode(values)
		h.Write(raw)
		row.Fingerprint = fmt.Sprintf("%x", h.Sum(nil))
		if copies > 1 {
			row.Error = "Multiple lyric records refer to this song"
		} else if len(raw) == 0 {
			row.Error = "Missing, empty or oversized lyric document"
		} else {
			row.OriginalRTF = raw
			row.Document, e = ewDocument(source, meta, string(raw), &row)
			if e != nil {
				row.Error = e.Error()
			}
		}
		visit(row)
	}
	return rows.Err()
}
func ewString(v any) string {
	if v == nil {
		return ""
	}
	if b, ok := v.([]byte); ok {
		return string(b)
	}
	return fmt.Sprint(v)
}
func ewDocument(path string, m map[string]any, raw string, row *EWRow) (map[string]any, error) {
	paragraphs, version, e := readEWRTF(raw, &row.Warnings)
	if e != nil {
		return nil, e
	}
	key := "uid:" + ewString(m["song_item_uid"])
	if key == "uid:" {
		key = fmt.Sprintf("row:%d", row.RowID)
	}
	id := fmt.Sprintf("ew-%x", sha256.Sum256([]byte(path+"\x00"+key)))
	sections := []ParsedSection{}
	order := []ParsedSequenceEntry{}
	start := 0
	add := func(end int) {
		for end > start && strings.TrimSpace(paragraphs[end-1].text()) == "" {
			end--
		}
		if start == end {
			return
		}
		sid := fmt.Sprintf("%s-s%d", id, len(sections)+1)
		sec := ParsedSection{ID: sid, Kind: "section", Blocks: []ParsedBlock{}}
		first := paragraphs[start]
		heading := strings.TrimSpace(first.text())
		if heading != "" && (first.reference || isSectionHeaderLine(heading)) {
			label := parseSectionHeaderLine(heading)
			sec.Kind = label.role
			sec.Number = label.number
			sec.Label = heading
			start++
		}
		for i := start; i < end; i++ {
			p := paragraphs[i]
			if p.marker {
				continue
			}
			if p.hidden {
				row.Warnings = appendOnce(row.Warnings, "Hidden text omitted")
				continue
			}
			block := func() ParsedBlock {
				return ParsedBlock{Type: "spacer", Translations: []any{}, Annotations: []any{}, ID: fmt.Sprintf("%s-b%d", sid, len(sec.Blocks)+1), Align: p.align, Primary: ParsedBlockPrimary{Lang: "und", Segments: []ParsedSegment{}}}
			}
			firstBlock := len(sec.Blocks)
			b := block()
			for _, run := range p.runs {
				for n, part := range strings.Split(run.Text, "\n") {
					if n > 0 {
						sec.Blocks = append(sec.Blocks, b)
						b = block()
					}
					if part != "" {
						b.Type = "lyricLine"
						b.Primary.Segments = append(b.Primary.Segments, ParsedSegment{Type: "text", Text: part, Style: run.Style})
					}
				}
			}
			sec.Blocks = append(sec.Blocks, b)
			// A soft break starts a line within the paragraph. Apply its
			// first-line indent and external spacing once across those lines.
			for j := firstBlock; j < len(sec.Blocks); j++ {
				metrics := map[string]int{"leftPt": p.metrics.left, "rightPt": p.metrics.right}
				if j == firstBlock {
					metrics["firstLinePt"] = p.metrics.first
					metrics["beforePt"] = p.metrics.before
				}
				if j == len(sec.Blocks)-1 {
					metrics["afterPt"] = p.metrics.after
				}
				for key, twips := range metrics {
					if twips != 0 {
						if sec.Blocks[j].ParagraphStyle == nil {
							sec.Blocks[j].ParagraphStyle = map[string]float64{}
						}
						sec.Blocks[j].ParagraphStyle[key] = float64(twips) / 20
					}
				}
			}
		}
		sections = append(sections, sec)
		order = append(order, ParsedSequenceEntry{ID: sid + "-cue", SectionID: sid})
	}
	for i := 1; i < len(paragraphs); i++ {
		p, prev := paragraphs[i], paragraphs[i-1]
		split := p.reference && !prev.reference
		if version <= 1 {
			split = split || strings.TrimSpace(prev.text()) == "" && strings.TrimSpace(p.text()) != ""
		} else {
			split = split || prev.marker && !p.marker
		}
		if split {
			add(i)
			start = i
		}
	}
	add(len(paragraphs))
	if len(sections) == 0 {
		return nil, fmt.Errorf("no readable lyric slides")
	}
	row.Cues = len(sections)
	if u := ewString(m["slide_uids"]); u != "" {
		uids := strings.Split(u, ",")
		seen := map[string]bool{}
		for _, uid := range uids {
			if strings.TrimSpace(uid) != "" {
				seen[uid] = true
			}
		}
		switch {
		case len(uids) != len(sections):
			row.Warnings = append(row.Warnings, "Slide UID count differs from cue count")
		case len(seen) != len(sections):
			row.Warnings = append(row.Warnings, "Missing or duplicate slide UIDs")
		default:
			for i, uid := range uids {
				sid := fmt.Sprintf("%s-slide-%x", id, sha256.Sum256([]byte(uid)))
				sections[i].ID = sid
				order[i] = ParsedSequenceEntry{ID: sid + "-cue", SectionID: sid}
				for j := range sections[i].Blocks {
					sections[i].Blocks[j].ID = fmt.Sprintf("%s-b%d", sid, j+1)
				}
			}
		}
	}
	if p, _ := strconv.ParseInt(ewString(m["presentation_id"]), 10, 64); p > 0 {
		row.Warnings = append(row.Warnings, "Linked visual layout omitted")
	}
	m["library"] = path
	m["rowId"] = strconv.FormatInt(row.RowID, 10)
	m["warnings"] = row.Warnings
	authors := []string{}
	if a := ewString(m["author"]); a != "" {
		authors = append(authors, a)
	}
	tags := []string{}
	if t := ewString(m["tags"]); t != "" {
		tags = append(tags, t)
	}
	return map[string]any{
		"schema": "ems.song.v1", "id": id, "title": row.Title,
		"languages": []any{map[string]any{"id": "und", "default": true}},
		"sections":  sections, "playOrder": order,
		"presentation": map[string]any{"explicitPageBoundaries": true},
		"metadata": map[string]any{
			"authors": authors, "tags": tags, "copyright": ewString(m["copyright"]),
			"extra": map[string]any{"easyworship": m},
		},
	}, nil
}
func appendOnce(messages []string, message string) []string {
	for _, v := range messages {
		if v == message {
			return messages
		}
	}
	return append(messages, message)
}
