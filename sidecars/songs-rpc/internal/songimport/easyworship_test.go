package songimport

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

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
	if b.Align != "center" || r.Text != "First" || r.Style["fontWeight"] != "bold" || r.Style["fontFamily"] != "Calibri" || r.Style["fontSizePt"] != 16.0 || r.Style["color"] != "#ff0000" {
		t.Fatalf("wrong formatting: %+v", b)
	}
	if b.ParagraphStyle["leftPt"] != 6 || b.ParagraphStyle["beforePt"] != 3 || b.ParagraphStyle["afterPt"] != 0 || sections[0].Blocks[1].ParagraphStyle["afterPt"] != 4 || sections[0].Blocks[1].ParagraphStyle["beforePt"] != 0 {
		t.Fatal("soft break duplicated paragraph spacing")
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
		makeFile(filepath.Join(dir, "Songs.db"), "")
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
