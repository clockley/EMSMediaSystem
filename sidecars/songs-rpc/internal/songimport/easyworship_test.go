package songimport

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestMain(m *testing.M) {
	switch os.Getenv("EMS_FAKE_PARADOX_MODE") {
	case "pages":
		after, _ := strconv.ParseInt(os.Args[3], 10, 64)
		title := base64.StdEncoding.EncodeToString([]byte("Hymn"))
		words := base64.StdEncoding.EncodeToString([]byte(`{\rtf1 Sing}`))
		start, end := int64(1), int64(EWPageSize)
		if after >= int64(EWPageSize) {
			start, end = int64(EWPageSize+1), int64(EWPageSize+2)
		}
		for id := start; id <= end; id++ {
			fmt.Printf(`{"RecID":%d,"TitleBase64":%q,"Author":"","Copyright":"","Administrator":"","Number":"","Encoding":"CP1252","Custom":false,"Error":"","WordsBase64":%q}`+"\n", id, title, words)
		}
		os.Exit(0)
	case "hang-partial":
		_, _ = os.Stdout.WriteString(`{"RecID":1,"TitleBase64":"`)
		if ready := os.Getenv("EMS_FAKE_PARADOX_READY"); ready != "" {
			_ = os.WriteFile(ready, []byte("ok"), 0600)
		}
		time.Sleep(30 * time.Second)
		os.Exit(0)
	case "crash-partial":
		_, _ = os.Stdout.WriteString(`{"RecID":1`)
		_, _ = os.Stderr.WriteString("Corrupt memo block\n")
		os.Exit(1)
	}
	os.Exit(m.Run())
}

func TestEWModernRTF(t *testing.T) {
	raw := `{\rtf1\ansi\sdeasyworship2{\fonttbl{\f1 Calibri;}}{\colortbl;\red255\green0\blue0;}\pard\sdewparatemplatestyle102\sdparawysiwghidden Solo\par\pard\qc\li120\sb60\sa80\fs32\f1\cf1{\b First} and \i second\line \u-10179?\u-8704?\par\pard\sdslidemarker\par\pard Next\par}`
	row := EWRow{}
	doc, err := ewDocument("lib", map[string]any{"slide_uids": "a,b"}, raw, &row)
	if err != nil {
		t.Fatal(err)
	}
	sections := doc["sections"].([]ParsedSection)
	if len(sections) != 2 || sections[0].Label != "Solo" || len(sections[0].Blocks) != 2 || sections[1].Label != "" {
		t.Fatalf("wrong slides: %+v", sections)
	}
	b := sections[0].Blocks[0]
	r := b.Primary.Segments[0]
	if r.Text != "First" || b.Align != "" || len(r.Style) != 0 || len(b.ParagraphStyle) != 0 || len(sections[0].Blocks[1].ParagraphStyle) != 0 {
		t.Fatalf("lyrics should stay unformatted for the EMS theme: %+v", b)
	}
	parsed, _, err := readEWRTF(raw, &row.Warnings)
	if err != nil {
		t.Fatal(err)
	}
	run := parsed[1].runs[0]
	if parsed[1].align != "center" || run.Text != "First" || run.Style["fontWeight"] != "bold" || run.Style["fontFamily"] != "Calibri" || run.Style["fontSizePt"] != 16.0 || run.Style["color"] != "#ff0000" {
		t.Fatalf("RTF formatting was not retained by the parser: %+v", run)
	}
	if parsed[1].metrics.left != 120 || parsed[1].metrics.before != 60 || parsed[1].metrics.after != 80 {
		t.Fatalf("RTF paragraph metrics were not retained: %+v", parsed[1].metrics)
	}
	if got := parsedBlockText(sections[0].Blocks[1]); got != "😀" {
		t.Fatal(got)
	}
}
func TestEWLegacyRTF(t *testing.T) {
	row := EWRow{}
	raw := `{\rtf1\ansi\ansicpg1251 Verse 1\par \'cf\'f0\'e8\'e2\'e5\'f2\par\par Chorus\par{\*\mystery ignore}{\pict\bin3 {}}}Sing\par}`
	doc, err := ewDocument("lib", map[string]any{"slide_uids": "only-one"}, raw, &row)
	if err != nil {
		t.Fatal(err)
	}
	s := doc["sections"].([]ParsedSection)
	if len(s) != 2 || parsedBlockText(s[0].Blocks[0]) != "Привет" || parsedBlockText(s[1].Blocks[0]) != "Sing" || len(row.Warnings) == 0 {
		t.Fatal(s, row.Warnings)
	}
	for _, invalid := range []string{`{\rtf1 truncated`, `{\rtf1\bin999 a}`, strings.Repeat("{", 140)} {
		if _, _, err := readEWRTF(invalid, &row.Warnings); err == nil {
			t.Fatal("accepted malformed RTF")
		}
	}
}

func TestEWSectionHeadersAndUnblankedSplits(t *testing.T) {
	raw := strings.Join([]string{
		`{\rtf1\ansi`,
		`Slide 1\par Behold the Lamb\par Who was slain\par\par`,
		`Verse 1 (a) \par And the Lord wasn't jokin'\par`,
		`Chorus 1(a)\par My Savior loves\par\par`,
		`Slide (Vamp)\par Who will not fear You\par\par`,
		`Misc 1\par BRIDGE\par You hold tomorrow\par\par`,
		`End\par Sweet Jesus my Savior\par}`,
	}, "\n")
	row := EWRow{RowID: 7, Title: "EW Headers"}
	doc, err := ewDocument("lib", map[string]any{"title": "EW Headers"}, raw, &row)
	if err != nil {
		t.Fatal(err)
	}
	sections := doc["sections"].([]ParsedSection)
	want := []struct {
		kind, label, firstLine string
		blocks                 int
	}{
		{"section", "Slide 1", "Behold the Lamb", 2},
		{"verse", "Verse 1 (a)", "And the Lord wasn't jokin'", 1},
		{"chorus", "Chorus 1(a)", "My Savior loves", 1},
		{"vamp", "Slide (Vamp)", "Who will not fear You", 1},
		{"bridge", "BRIDGE", "You hold tomorrow", 1},
		{"ending", "End", "Sweet Jesus my Savior", 1},
	}
	if len(sections) != len(want) {
		t.Fatalf("got %d sections, want %d: %+v", len(sections), len(want), sections)
	}
	for i, exp := range want {
		sec := sections[i]
		if sec.Kind != exp.kind || sec.Label != exp.label || len(sec.Blocks) != exp.blocks || parsedBlockText(sec.Blocks[0]) != exp.firstLine {
			t.Fatalf("section %d = %+v (first=%q), want %+v", i, sec, parsedBlockText(sec.Blocks[0]), exp)
		}
	}
}

func TestInstalledEWDiscovery(t *testing.T) {
	root := t.TempDir()
	public := filepath.Join(root, "Public")
	data := filepath.Join(root, "ProgramData")
	library := filepath.Join(public, "Documents", "Softouch", "EasyWorship", "Choir")
	makeFile := func(path, body string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for _, base := range []string{library, filepath.Join(root, "Custom")} {
		dir := filepath.Join(base, "v6.1", "Databases", "Data")
		makeFile(filepath.Join(dir, "Songs.db"), "SQLite format 3\x00")
		makeFile(filepath.Join(dir, "SongWords.db"), "")
	}
	profiles := filepath.Join(data, "Softouch", "EasyWorship.v7", "Profiles")
	makeFile(filepath.Join(profiles, "choir.ewp"), "[Profile]\nAppInstDataDir="+library)
	makeFile(filepath.Join(profiles, "custom.ewp"), "[Profile]\nAppInstDataDir="+filepath.Join(root, "Custom"))
	makeFile(filepath.Join(profiles, "stale.ewp"), "[Profile]\nAppInstDataDir="+filepath.Join(root, "Missing"))
	if found := discoverSongLibraries(data, public); len(found) != 2 {
		t.Fatalf("expected two distinct libraries: %v", found)
	}
	if found := discoverSongLibraries("", public); len(found) != 1 {
		t.Fatalf("expected public library: %v", found)
	}
}

func TestLibraryVersionLabel(t *testing.T) {
	dir := t.TempDir()
	paradox := filepath.Join(dir, "Databases", "Data", "Songs.DB")
	if err := os.MkdirAll(filepath.Dir(paradox), 0755); err != nil {
		t.Fatal(err)
	}
	hdr := make([]byte, 120)
	binary.LittleEndian.PutUint16(hdr[0:], 100)
	binary.LittleEndian.PutUint16(hdr[2:], 2048)
	hdr[5] = 2
	binary.LittleEndian.PutUint16(hdr[33:], 1)
	if err := os.WriteFile(paradox, hdr, 0600); err != nil {
		t.Fatal(err)
	}
	sqlite := filepath.Join(dir, "Modern", "Songs.db")
	if err := os.MkdirAll(filepath.Dir(sqlite), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sqlite, []byte("SQLite format 3\x00"), 0600); err != nil {
		t.Fatal(err)
	}
	for path, want := range map[string]string{
		"/x/Softouch/Easyworship/Default/v6.1/Databases/Data/Songs.db": "EasyWorship 6.1",
		"/x/ProgramData/Softouch/EasyWorship.v7/Default/Songs.db":      "EasyWorship 7",
		"/x/Softouch/EasyWorship 2009/Databases/Data/Songs.db":         "EasyWorship 2009",
		"/x/Softouch/easyworship.v8/Default/Songs.db":                  "EasyWorship 8",
		paradox: "EasyWorship 2009",
		sqlite:  "",
	} {
		if got := LibraryVersionLabel(path); got != want {
			t.Fatalf("LibraryVersionLabel(%s) = %q, want %q", path, got, want)
		}
	}
	for path, want := range map[string]string{
		"/x/Softouch/Easyworship/Default/v6.1/Databases/Data/Songs.db":     "EasyWorship 6.1 (Default)",
		"/x/Softouch/EasyWorship 2009/Databases/Data/Songs.db":             "EasyWorship 2009",
		"/x/Softouch/EasyWorship 2009/Default_1_2/Databases/Data/Songs.db": "EasyWorship 2009 (Default_1_2)",
	} {
		if got := LibraryProfileLabel(path); got != want {
			t.Fatalf("LibraryProfileLabel(%s) = %q, want %q", path, got, want)
		}
	}
	profiled := filepath.Join(dir, "Default_1_2", "Databases", "Data", "Songs.DB")
	if err := os.MkdirAll(filepath.Dir(profiled), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(profiled, hdr, 0600); err != nil {
		t.Fatal(err)
	}
	if got := LibraryProfileLabel(profiled); got != "EasyWorship 2009 (Default_1_2)" {
		t.Fatalf("LibraryProfileLabel(%s) = %q", profiled, got)
	}
}

func TestLibrarySignature(t *testing.T) {
	dir := t.TempDir()
	songs := filepath.Join(dir, "Songs.db")
	words := filepath.Join(dir, "SongWords.db")
	for _, path := range []string{songs, words} {
		if err := os.WriteFile(path, []byte("SQLite format 3\x00"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	first := LibrarySignature(songs)
	if first == "" || first != LibrarySignature(songs) {
		t.Fatal(first)
	}
	// A change to a companion file alone must alter the signature.
	if err := os.WriteFile(words, []byte("SQLite format 3\x00more"), 0600); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-time.Hour)
	if err := os.Chtimes(words, old, old); err != nil {
		t.Fatal(err)
	}
	if changed := LibrarySignature(songs); changed == first {
		t.Fatal("companion change not detected in signature")
	}
	if LibrarySignature(filepath.Join(dir, "missing.db")) != "" {
		t.Fatal("missing file should have empty signature")
	}
}

func TestEWVisibleTextAtControlBoundaries(t *testing.T) {
	var warnings []string
	for raw, want := range map[string]string{
		`{\rtf1{\v secret \u9731?}Public}`: "Public",
		`{\rtf1\b-Hymn}`:                   "-Hymn",
		`{\rtf1{\u233}cho}`:                "écho",
		`{\rtf1\u-10179?}`:                 "�",
	} {
		pars, _, err := readEWRTF(raw, &warnings)
		if err != nil || len(pars) != 1 || pars[0].text() != want {
			t.Fatalf("%s: %+v, %v; want %q", raw, pars, err, want)
		}
	}
}

func TestParadoxRacesAndCompanionResolution(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	t.Run("inter-page in-place write with preserved mtime and size is rejected", func(t *testing.T) {
		t.Setenv("EMS_FAKE_PARADOX_MODE", "pages")
		dir := t.TempDir()
		dbPath := filepath.Join(dir, "Songs.DB")
		mbPath := filepath.Join(dir, "Songs.mb")
		if err := os.WriteFile(dbPath, []byte("table-bytes-v1"), 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(mbPath, []byte("memo-bytes-v1"), 0600); err != nil {
			t.Fatal(err)
		}
		fixed := time.Date(2026, 1, 15, 12, 0, 0, 0, time.UTC)
		if err := os.Chtimes(dbPath, fixed, fixed); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(mbPath, fixed, fixed); err != nil {
			t.Fatal(err)
		}

		// Clean multi-page read succeeds across both pages (32 + 2 = 34 rows).
		count := 0
		if err := readEWParadoxWithHelper(t.Context(), exe, dbPath, nil, 0, nil, nil, func(EWRow) { count++ }); err != nil {
			t.Fatalf("clean multi-page read failed: %v", err)
		}
		if count != EWPageSize+2 {
			t.Fatalf("got %d rows, want %d", count, EWPageSize+2)
		}

		// Mutate Songs.mb in-place between page 0 and page 1 while keeping Size and ModTime identical.
		err = readEWParadoxWithHelper(t.Context(), exe, dbPath, nil, 0, nil, func(page int) {
			if page == 1 {
				if werr := os.WriteFile(mbPath, []byte("memo-bytes-v2"), 0600); werr != nil {
					t.Fatal(werr)
				}
				if cerr := os.Chtimes(mbPath, fixed, fixed); cerr != nil {
					t.Fatal(cerr)
				}
			}
		}, func(EWRow) {})
		if err == nil || !strings.Contains(err.Error(), "changed during read") {
			t.Fatalf("expected concurrent modification error, got: %v", err)
		}
	})

	t.Run("ambiguous case-variant MB companions fail closed", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("Windows filesystems are case-insensitive by default")
		}
		dir := t.TempDir()
		dbPath := filepath.Join(dir, "Songs.DB")
		for _, name := range []string{"Songs.DB", "Songs.MB", "Songs.mb"} {
			if err := os.WriteFile(filepath.Join(dir, name), []byte("data"), 0600); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := os.Stat(filepath.Join(dir, "Songs.mb")); err == nil {
			entries, _ := os.ReadDir(dir)
			if len(entries) == 3 {
				if _, err := paradoxSources(dbPath); err == nil || !strings.Contains(err.Error(), "ambiguous") {
					t.Fatalf("expected ambiguous memo error, got: %v", err)
				}
			}
		}
	})

	t.Run("cancellation mid-line returns context error rather than JSON truncation", func(t *testing.T) {
		dir := t.TempDir()
		ready := filepath.Join(dir, "ready")
		t.Setenv("EMS_FAKE_PARADOX_MODE", "hang-partial")
		t.Setenv("EMS_FAKE_PARADOX_READY", ready)
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		go func() {
			for range 200 {
				if _, err := os.Stat(ready); err == nil {
					cancel()
					return
				}
				time.Sleep(10 * time.Millisecond)
			}
			cancel()
		}()
		_, err := paradoxPage(ctx, exe, []string{"Songs.DB", "page", "0"})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled, got: %v", err)
		}
	})

	t.Run("crash mid-line preserves stderr diagnostic", func(t *testing.T) {
		t.Setenv("EMS_FAKE_PARADOX_MODE", "crash-partial")
		_, err := paradoxPage(t.Context(), exe, []string{"Songs.DB", "page", "0"})
		if err == nil || !strings.Contains(err.Error(), "Corrupt memo block") {
			t.Fatalf("expected stderr diagnostic in error, got: %v", err)
		}
	})
}

func makeParadoxHeaderBytes(numRecords int32) []byte {
	hdr := make([]byte, 2048)
	binary.LittleEndian.PutUint16(hdr[0:], 60)
	binary.LittleEndian.PutUint16(hdr[2:], 2048)
	hdr[5] = 2
	binary.LittleEndian.PutUint32(hdr[6:], uint32(numRecords))
	binary.LittleEndian.PutUint16(hdr[33:], 4)
	return hdr
}

func makeSQLiteSongPair(t *testing.T, dir string, withRow bool) string {
	t.Helper()
	if err := os.MkdirAll(dir, 0755); err != nil {
		t.Fatal(err)
	}
	songsDB := filepath.Join(dir, "Songs.db")
	wordsDB := filepath.Join(dir, "SongWords.db")
	db, err := sql.Open("sqlite", songsDB)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("CREATE TABLE song(title TEXT)"); err != nil {
		db.Close()
		t.Fatal(err)
	}
	if withRow {
		if _, err := db.Exec("INSERT INTO song VALUES ('Modern Song')"); err != nil {
			db.Close()
			t.Fatal(err)
		}
	}
	db.Close()
	wdb, err := sql.Open("sqlite", wordsDB)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := wdb.Exec("CREATE TABLE word(song_id INTEGER, words TEXT)"); err != nil {
		wdb.Close()
		t.Fatal(err)
	}
	wdb.Close()
	real, err := filepath.EvalSymlinks(songsDB)
	if err != nil {
		t.Fatal(err)
	}
	return real
}

func makeParadoxSongPair(t *testing.T, dir, dbName string, records int32) string {
	t.Helper()
	if err := os.MkdirAll(dir, 0755); err != nil {
		t.Fatal(err)
	}
	songsDB := filepath.Join(dir, dbName)
	if err := os.WriteFile(songsDB, makeParadoxHeaderBytes(records), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "Songs.MB"), make([]byte, 512), 0600); err != nil {
		t.Fatal(err)
	}
	real, err := filepath.EvalSymlinks(songsDB)
	if err != nil {
		t.Fatal(err)
	}
	return real
}

func TestMultiInstallModernAndLegacyAutoDiscovery(t *testing.T) {
	root := t.TempDir()
	prefix := filepath.Join(root, "wineprefix")
	driveC := filepath.Join(prefix, "drive_c")
	driveD := filepath.Join(root, "drive_d")
	if err := os.MkdirAll(filepath.Join(prefix, "dosdevices"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(driveC, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(driveD, 0755); err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" {
		if err := os.Symlink(driveC, filepath.Join(prefix, "dosdevices", "c:")); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(driveD, filepath.Join(prefix, "dosdevices", "d:")); err != nil {
			t.Fatal(err)
		}
	}

	writeText := func(path, body string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}

	var expected []string

	// 1. Coexisting modern SQLite (empty v6.1) AND legacy Paradox (populated) inside the SAME Default profile!
	defaultRoot := filepath.Join(driveC, "Users", "Public", "Documents", "Softouch", "EasyWorship", "Default")
	modernDefault := makeSQLiteSongPair(t, filepath.Join(defaultRoot, "v6.1", "Databases", "Data"), false)
	legacyDefault := makeParadoxSongPair(t, filepath.Join(defaultRoot, "Databases", "Data"), "Songs.DB", 223)
	expected = append(expected, modernDefault, legacyDefault)

	// 2. Second legacy EW2009 profile Default_1 under Softouch/EasyWorship.
	legacyDefault1 := makeParadoxSongPair(t, filepath.Join(driveC, "Users", "Public", "Documents", "Softouch", "EasyWorship", "Default_1", "Databases", "Data"), "Songs.DB", 15)
	expected = append(expected, legacyDefault1)

	// 3. EW7 + EW8 ProgramData installations with separate demo packs + EW6 custom profile.
	demoV4 := filepath.Join(driveC, "ProgramData", "Softouch", "EasyWorship.v7", "Plugins", "Packages", "demo.v4.ewpck")
	demoV5 := filepath.Join(driveC, "ProgramData", "Softouch", "EasyWorship.v8", "Plugins", "Packages", "demo.v5.ewpck")
	writeText(demoV4, "zip-placeholder")
	writeText(demoV5, "zip-placeholder")
	realDemoV4, _ := filepath.EvalSymlinks(demoV4)
	realDemoV5, _ := filepath.EvalSymlinks(demoV5)
	expected = append(expected, realDemoV4, realDemoV5)

	// EW7 Default.ewp pointing to the shared Default profile (must deduplicate cleanly AND prefer populated legacy DB on single-path manual open!).
	ew7DefaultEWP := filepath.Join(driveC, "ProgramData", "Softouch", "EasyWorship.v7", "Profiles", "Default.ewp")
	ewpTarget := defaultRoot
	if runtime.GOOS != "windows" {
		ewpTarget = `C:\Users\Public\Documents\Softouch\EasyWorship\Default`
	}
	writeText(ew7DefaultEWP, "[Profile]\r\nAppInstDataDir="+ewpTarget+"\r\n")

	// Manual .ewp open prefers populated legacy Songs.DB while v6.1 Songs.db has 0 rows!
	chosen, err := profileSongsPath(ew7DefaultEWP)
	if err != nil {
		t.Fatalf("profileSongsPath failed: %v", err)
	}
	realChosen, _ := filepath.EvalSymlinks(chosen)
	if realChosen != legacyDefault {
		t.Fatalf("profileSongsPath chose empty %s over populated legacy %s", realChosen, legacyDefault)
	}

	// EW6.0 product dir (not previously in hardcoded list!) with a modern v6.1 profile on drive D.
	youthRoot := filepath.Join(driveD, "EW6_Youth")
	modernYouth := makeSQLiteSongPair(t, filepath.Join(youthRoot, "v6.1", "Databases", "Data"), true)
	expected = append(expected, modernYouth)
	youthTarget := youthRoot
	if runtime.GOOS != "windows" {
		youthTarget = `D:\EW6_Youth`
	}
	writeText(filepath.Join(driveC, "ProgramData", "Softouch", "EasyWorship.v6", "Profiles", "Youth.ewp"), "[Profile]\nAppInstDataDir="+youthTarget+"\n")

	// 4. Legacy EW2006 under Program Files (x86)\Softouch\EasyWorship\Databases\Data\Songs.DB.
	legacy2006 := makeParadoxSongPair(t, filepath.Join(driveC, "Program Files (x86)", "Softouch", "EasyWorship", "Databases", "Data"), "Songs.DB", 40)
	expected = append(expected, legacy2006)

	// 5. UAC VirtualStore legacy database under User AppData\Local\VirtualStore\Program Files (x86)\Softouch\EasyWorship.
	legacyVirtualStore := makeParadoxSongPair(t, filepath.Join(driveC, "Users", "Booth", "AppData", "Local", "VirtualStore", "Program Files (x86)", "Softouch", "EasyWorship", "Databases", "Data"), "Songs.DB", 12)
	expected = append(expected, legacyVirtualStore)

	// 6. Per-user OneDrive\Documents\Softouch\EasyWorship profile.
	pastorModern := makeSQLiteSongPair(t, filepath.Join(driveC, "Users", "Pastor", "OneDrive", "Documents", "Softouch", "EasyWorship", "SermonSongs", "v6.1", "Databases", "Data"), true)
	expected = append(expected, pastorModern)

	// 7. Custom EW2009 profile registered in Wine user.reg (on non-Windows) or extraPaths.
	regCustomRoot := filepath.Join(driveD, "CustomRegistryEW2009")
	legacyRegCustom := makeParadoxSongPair(t, filepath.Join(regCustomRoot, "Databases", "Data"), "Songs.DB", 88)
	expected = append(expected, legacyRegCustom)

	var cfg ewDiscoveryConfig
	if runtime.GOOS != "windows" {
		writeText(filepath.Join(prefix, "user.reg"), "WINE REGISTRY Version 2\n\n[Software\\\\Softouch\\\\EasyWorship\\\\Profiles] 1700000000\n\"Sanctuary\"=\"D:\\\\CustomRegistryEW2009\"\n")
		cfg.addWinePrefix(prefix)
	} else {
		cfg.appDataRoots = append(cfg.appDataRoots, filepath.Join(driveC, "ProgramData"))
		cfg.programRoots = append(cfg.programRoots, filepath.Join(driveC, "Program Files (x86)"))
		cfg.addWindowsDriveUsers(driveC)
		cfg.driveRoots = append(cfg.driveRoots, driveC, driveD)
		cfg.extraPaths = append(cfg.extraPaths, regCustomRoot)
	}

	found := discoverAllSongLibraries(cfg)
	for _, want := range expected {
		if !slices.Contains(found, want) {
			t.Fatalf("missing expected library %s in discovered list:\n%s", want, strings.Join(found, "\n"))
		}
	}
	if len(found) != len(expected) {
		t.Fatalf("expected %d unique libraries, got %d:\n%s", len(expected), len(found), strings.Join(found, "\n"))
	}
}
