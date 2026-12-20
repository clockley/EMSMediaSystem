package protocol

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"
)

func TestParseClientAccepts(t *testing.T) {
	c, err := ParseClient([]byte(`{"v":1,"type":"schedule.select","requestId":"req-42","itemId":"i17","scheduleRevision":12}`))
	if err != nil || c.Type != TypeSelect || c.ItemID != "i17" || c.ScheduleRevision != 12 || c.RequestID != "req-42" {
		t.Fatalf("unexpected: %+v %v", c, err)
	}
	if _, err := ParseClient([]byte(`{"v":1,"type":"hello"}`)); err != nil {
		t.Fatal(err)
	}
	if _, err := ParseClient([]byte(`{"v":1,"type":"ping","requestId":"p1"}`)); err != nil {
		t.Fatal(err)
	}
}

func TestParseClientRejects(t *testing.T) {
	bad := map[string]string{
		"empty":         ``,
		"not json":      `nope`,
		"no version":    `{"type":"hello"}`,
		"wrong version": `{"v":2,"type":"hello"}`,
		"unknown type":  `{"v":1,"type":"shell.exec"}`,
		"unknown field": `{"v":1,"type":"hello","path":"/etc/passwd"}`,
		"trailing":      `{"v":1,"type":"hello"}{"v":1,"type":"hello"}`,
		"select no id":  `{"v":1,"type":"schedule.select","requestId":"r","scheduleRevision":1}`,
		"select no req": `{"v":1,"type":"schedule.select","itemId":"a","scheduleRevision":1}`,
		"select no rev": `{"v":1,"type":"schedule.select","requestId":"r","itemId":"a"}`,
		"neg rev":       `{"v":1,"type":"presentation.display","requestId":"r","itemId":"a","scheduleRevision":-1}`,
		"bad id chars":  `{"v":1,"type":"presentation.display","requestId":"r","itemId":"../a","scheduleRevision":1}`,
		"long id":       `{"v":1,"type":"presentation.display","requestId":"r","itemId":"` + strings.Repeat("a", 65) + `","scheduleRevision":1}`,
		"hello w/ item": `{"v":1,"type":"hello","itemId":"a"}`,
		"oversized":     `{"v":1,"type":"hello","requestId":"` + strings.Repeat("a", MaxInboundBytes) + `"}`,
	}
	for name, in := range bad {
		if _, err := ParseClient([]byte(in)); err == nil {
			t.Errorf("%s: expected rejection", name)
		}
	}
}

func TestValidateItemsRestrictsDisplayable(t *testing.T) {
	items, err := ValidateItems([]Item{
		{ID: "a", Kind: KindSong, Name: "  Amazing\x00 Grace ", Displayable: true},
		{ID: "b", Kind: KindOther, Name: "Video", Displayable: true},
		{ID: "c", Kind: KindSection, Name: "Worship"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if items[0].Name != "Amazing Grace" || !items[0].Displayable {
		t.Fatalf("song: %+v", items[0])
	}
	if items[1].Displayable {
		t.Fatal("non song/scripture items must never be displayable")
	}
	if _, err := ValidateItems([]Item{{ID: "a", Kind: KindSong}, {ID: "a", Kind: KindSong}}); err == nil {
		t.Fatal("duplicate ids must fail")
	}
	if _, err := ValidateItems([]Item{{ID: "a", Kind: "exec"}}); err == nil {
		t.Fatal("unknown kind must fail")
	}
	if _, err := ValidateItems([]Item{{ID: "bad id", Kind: KindSong}}); err == nil {
		t.Fatal("invalid id must fail")
	}
	many := make([]Item, MaxItems+1)
	for i := range many {
		many[i] = Item{ID: "i" + strings.Repeat("x", 1) + string(rune('a'+i%26)) + strings.Repeat("0", i/26), Kind: KindOther}
	}
	if _, err := ValidateItems(many); err == nil {
		t.Fatal("too many items must fail")
	}
}

func TestSanitizeNameStripsSpoofingControls(t *testing.T) {
	if got := SanitizeName("\u202e\u0007  hi\u200b  "); got != "hi" {
		t.Fatalf("got %q", got)
	}
}

func TestSanitizeNameBoundsRunes(t *testing.T) {
	long := strings.Repeat("é", 500)
	if got := SanitizeName(long); len([]rune(got)) != MaxNameRunes {
		t.Fatalf("len=%d", len([]rune(got)))
	}
}

func TestSnapshotTruncatesToFit(t *testing.T) {
	items := make([]Item, 0, MaxItems)
	for i := 0; i < MaxItems; i++ {
		items = append(items, Item{ID: "item-" + strings.Repeat("a", 50) + string(rune('A'+i%26)), Kind: KindSong,
			Name: strings.Repeat("N", MaxNameRunes), Displayable: true})
	}
	b, _ := Snapshot(3, items)
	if len(b) > MaxSnapshotBytes {
		t.Fatalf("snapshot too large: %d", len(b))
	}
	var got struct {
		Revision  int64  `json:"revision"`
		Items     []Item `json:"items"`
		Truncated bool   `json:"truncated"`
	}
	if err := json.Unmarshal(b, &got); err != nil || got.Revision != 3 {
		t.Fatalf("%v %+v", err, got)
	}
	if !got.Truncated && len(got.Items) != len(items) {
		t.Fatal("truncated snapshot must be flagged")
	}
}

func TestOutboundShapes(t *testing.T) {
	var m map[string]any
	_ = json.Unmarshal(Ack("r1"), &m)
	if m["type"] != "ack" || m["ok"] != true || m["requestId"] != "r1" || m["v"].(float64) != 1 {
		t.Fatalf("ack: %v", m)
	}
	_ = json.Unmarshal(Error("r1", CodeStaleSchedule, "stale"), &m)
	if m["code"] != "stale_schedule" {
		t.Fatalf("error: %v", m)
	}
	frame, _ := Snapshot(1, nil)
	_ = json.Unmarshal(frame, &m)
	if _, ok := m["items"].([]any); !ok {
		t.Fatalf("empty snapshot must have items array, got %v", m["items"])
	}
}

func TestParseClientAcceptsStop(t *testing.T) {
	c, err := ParseClient([]byte(`{"v":1,"type":"presentation.stop","requestId":"r1","itemId":"a","scheduleRevision":2}`))
	if err != nil || c.Type != TypeStop || c.ItemID != "a" || c.ScheduleRevision != 2 {
		t.Fatalf("%+v %v", c, err)
	}
	if _, err := ParseClient([]byte(`{"v":1,"type":"presentation.stop","itemId":"a","scheduleRevision":2}`)); err == nil {
		t.Fatal("stop needs a requestId")
	}
}

func TestParseClientThumbnailAndBibleRequests(t *testing.T) {
	good := map[string]func(Client) bool{
		`{"v":1,"type":"thumbnail.get","requestId":"t1","itemId":"i1"}`: func(c Client) bool { return c.Type == TypeThumbnailGet && c.ItemID == "i1" },
		`{"v":1,"type":"thumbnail.get","requestId":"t1","itemId":"i1","index":17}`: func(c Client) bool {
			return c.Index == 17
		},
		`{"v":1,"type":"bible","requestId":"b1","op":"versions"}`: func(c Client) bool { return c.Op == BibleVersions },
		`{"v":1,"type":"bible","requestId":"b1","op":"books","version":"KJV"}`: func(c Client) bool {
			return c.Version == "KJV"
		},
		`{"v":1,"type":"bible","requestId":"b1","op":"chapter","version":"KJV","book":" 1 John ","chapter":3}`: func(c Client) bool {
			return c.Book == "1 John" && c.Chapter == 3
		},
		`{"v":1,"type":"bible","requestId":"b1","op":"present","version":"NIV 2011","book":"John","chapter":3,"verses":[18,16,16,17]}`: func(c Client) bool {
			return len(c.Verses) == 3 && c.Verses[0] == 16 && c.Verses[2] == 18
		},
		`{"v":1,"type":"bible","requestId":"b1","op":"step","direction":-1}`:              func(c Client) bool { return c.Direction == -1 && c.ItemID == "" },
		`{"v":1,"type":"bible","requestId":"b1","op":"step","direction":1,"itemId":"i1"}`: func(c Client) bool { return c.Direction == 1 && c.ItemID == "i1" },
		`{"v":1,"type":"bible","requestId":"b1","op":"stop"}`:                             func(c Client) bool { return c.Op == BibleStop },
	}
	for raw, check := range good {
		c, err := ParseClient([]byte(raw))
		if err != nil || !check(c) {
			t.Errorf("%s: %+v %v", raw, c, err)
		}
	}
	bad := []string{
		`{"v":1,"type":"thumbnail.get","itemId":"i1"}`,
		`{"v":1,"type":"thumbnail.get","requestId":"t1","itemId":"i1","binary":true}`,
		`{"v":1,"type":"hello","binary":true}`,
		`{"v":1,"type":"slides","requestId":"s1","op":"list","binary":false}`,
		`{"v":1,"type":"thumbnail.get","requestId":"t1","itemId":"../x"}`,
		`{"v":1,"type":"thumbnail.get","requestId":"t1","itemId":"i1","scheduleRevision":1}`,
		`{"v":1,"type":"bible","op":"versions"}`,
		`{"v":1,"type":"bible","requestId":"b1"}`,
		`{"v":1,"type":"bible","requestId":"b1","op":"delete"}`,
		`{"v":1,"type":"bible","requestId":"b1","op":"versions","version":"KJV"}`,
		`{"v":1,"type":"bible","requestId":"b1","op":"versions","scheduleRevision":1}`,
		`{"v":1,"type":"bible","requestId":"b1","op":"books"}`,
		`{"v":1,"type":"bible","requestId":"b1","op":"books","version":"../etc"}`,
		`{"v":1,"type":"bible","requestId":"b1","op":"books","version":"KJV","book":"John"}`,
		`{"v":1,"type":"bible","requestId":"b1","op":"chapter","version":"KJV","book":"John"}`,
		`{"v":1,"type":"bible","requestId":"b1","op":"chapter","version":"KJV","book":"John","chapter":0}`,
		`{"v":1,"type":"bible","requestId":"b1","op":"chapter","version":"KJV","book":"John","chapter":201}`,
		`{"v":1,"type":"bible","requestId":"b1","op":"chapter","version":"KJV","book":"<b>","chapter":1}`,
		`{"v":1,"type":"bible","requestId":"b1","op":"chapter","version":"KJV","book":"","chapter":1}`,
		`{"v":1,"type":"bible","requestId":"b1","op":"present","version":"KJV","book":"John","chapter":3}`,
		`{"v":1,"type":"bible","requestId":"b1","op":"present","version":"KJV","book":"John","chapter":3,"verses":[]}`,
		`{"v":1,"type":"bible","requestId":"b1","op":"present","version":"KJV","book":"John","chapter":3,"verses":[0]}`,
		`{"v":1,"type":"bible","requestId":"b1","op":"present","version":"KJV","book":"John","chapter":3,"verses":[201]}`,
		`{"v":1,"type":"bible","requestId":"b1","op":"present","version":"KJV","book":"John","chapter":3,"verses":[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25]}`,
		`{"v":1,"type":"bible","requestId":"b1","op":"step"}`,
		`{"v":1,"type":"bible","requestId":"b1","op":"step","direction":0}`,
		`{"v":1,"type":"bible","requestId":"b1","op":"step","direction":2}`,
		`{"v":1,"type":"bible","requestId":"b1","op":"step","direction":1,"itemId":"../x"}`,
		`{"v":1,"type":"bible","requestId":"b1","op":"stop","direction":1}`,
		`{"v":1,"type":"bible","requestId":"b1","op":"stop","itemId":"i1"}`,
		`{"v":1,"type":"ping","op":"versions"}`,
		`{"v":1,"type":"presentation.display","requestId":"d","itemId":"i","scheduleRevision":1,"book":"John"}`,
	}
	for _, raw := range bad {
		if c, err := ParseClient([]byte(raw)); err == nil {
			t.Errorf("accepted %s as %+v", raw, c)
		}
	}
}

func TestThumbnailWebP(t *testing.T) {
	const token = "0123456789abcdef"
	req := Client{RequestID: strings.Repeat("r", MaxRequestIDLen), ItemID: strings.Repeat("i", MaxIDLength)}
	data, _ := hex.DecodeString("52494646220000005745425056503820160000001001009d012a0100010001c0280000142000fefc9d00")
	badWidth := bytes.Clone(data)
	badWidth[27] = 2
	badSize := bytes.Clone(data)
	badSize[16] -= 2
	for _, bad := range [][]byte{nil, []byte("junk"), {0xff, 0xd8, 0xff}, badWidth, badSize, data[:32], make([]byte, MaxThumbBytes+1)} {
		if Thumbnail(req, token, bad) != nil {
			t.Fatal("accepted invalid WebP")
		}
	}
	if Thumbnail(req, "bad", data) != nil {
		t.Fatal("invalid token")
	}
	header, body, split := bytes.Cut(Thumbnail(req, token, data), []byte{'\n'})
	var got thumbnailMsg
	if json.Unmarshal(header, &got) != nil || got.V != 1 || got.Type != "thumbnail" || got.RequestID != req.RequestID ||
		got.ItemID != req.ItemID || got.Thumb != token || got.MIME != "image/webp" || !split || len(header) > 256 ||
		bytes.Contains(header, []byte("data")) || !bytes.Equal(data, body) {
		t.Fatalf("invalid WebP frame header %s", header)
	}
}

func TestOutboundBibleMessagesAreBounded(t *testing.T) {
	if LookupFrames("r", TypeBibleResult, BibleVersions, json.RawMessage(`{bad`)) != nil || LookupFrames("r", TypeBibleResult, BibleVersions, nil) != nil ||
		LookupFrames("r", TypeBibleResult, BibleVersions, json.RawMessage(`"`+strings.Repeat("x", MaxResultBytes)+`"`)) != nil {
		t.Fatal("an unusable Bible answer must not be built")
	}
	if b := LookupFrames("r", TypeBibleResult, BibleVersions, json.RawMessage(`{"versions":[]}`)); len(b) != 1 || !strings.Contains(string(b[0]), `"type":"bible.result"`) {
		t.Fatalf("bible result: %s", b)
	}
}

func TestHelloAdvertisesThumbnailsAndBible(t *testing.T) {
	h := string(Hello("r"))
	for _, want := range []string{CapabilityStop, CapabilityThumbs, CapabilitySlideThumbs, CapabilityBible, CapabilitySlides} {
		if !strings.Contains(h, want) {
			t.Errorf("hello lacks %s: %s", want, h)
		}
	}
}

func TestSlidesRequestsAndState(t *testing.T) {
	good := map[string]func(Client) bool{
		`{"v":1,"type":"slides","requestId":"s1","op":"list"}`:                                func(c Client) bool { return c.Op == SlidesList && c.ItemID == "" },
		`{"v":1,"type":"slides","requestId":"s1","op":"list","itemId":"song1"}`:               func(c Client) bool { return c.Op == SlidesList && c.ItemID == "song1" },
		`{"v":1,"type":"slides","requestId":"s1","op":"step","direction":1,"itemId":"song1"}`: func(c Client) bool { return c.Op == SlidesStep && c.Direction == 1 },
		`{"v":1,"type":"slides","requestId":"s1","op":"select","index":0,"itemId":"song1"}`:   func(c Client) bool { return c.Op == SlidesSelect && c.Index == 0 && !c.HasScheduleRevision },
		`{"v":1,"type":"slides","requestId":"s1","op":"select","index":2,"itemId":"s1","scheduleRevision":4}`: func(c Client) bool {
			return c.Op == SlidesSelect && c.Index == 2 && c.HasScheduleRevision && c.ScheduleRevision == 4
		},
	}
	for raw, check := range good {
		c, err := ParseClient([]byte(raw))
		if err != nil || !check(c) {
			t.Errorf("%s: %+v %v", raw, c, err)
		}
	}
	bad := []string{
		`{"v":1,"type":"slides","op":"list"}`,
		`{"v":1,"type":"slides","requestId":"s1","op":"drop"}`,
		`{"v":1,"type":"slides","requestId":"s1","op":"list","index":0}`,
		`{"v":1,"type":"slides","requestId":"s1","op":"step","direction":2}`,
		`{"v":1,"type":"slides","requestId":"s1","op":"select","index":-1}`,
		`{"v":1,"type":"slides","requestId":"s1","op":"select","index":200}`,
		`{"v":1,"type":"slides","requestId":"s1","op":"select","index":0,"scheduleRevision":-1}`,
		`{"v":1,"type":"ping","requestId":"p1","index":0}`,
	}
	for _, raw := range bad {
		if c, err := ParseClient([]byte(raw)); err == nil {
			t.Errorf("accepted %s as %+v", raw, c)
		}
	}
	if _, err := ValidateSlides(&Slides{Source: "evil", Kind: KindSong, Title: "x", Count: 1}); err == nil {
		t.Fatal("invalid source should fail")
	}
	clean, err := ValidateSlides(&Slides{Source: "schedule", Kind: KindSong, Title: "Grace\u202e", Label: "Chorus\n1", Text: "a\u0000b\nc", Index: 0, Count: 2, CanNext: true})
	if err != nil || clean.Title != "Grace" || clean.Label != "Chorus 1" || clean.Text != "ab\nc" {
		t.Fatalf("sanitized: %+v %v", clean, err)
	}
	if LookupFrames("r", TypeSlidesResult, SlidesList, json.RawMessage(`{bad`)) != nil {
		t.Fatal("invalid json must not be sent")
	}
	if b := LookupFrames("r", TypeSlidesResult, SlidesList, json.RawMessage(`{"slides":[]}`)); len(b) != 1 || !strings.Contains(string(b[0]), `"type":"slides.result"`) {
		t.Fatalf("slides result: %s", b)
	}
}

func TestCompleteScriptureFrames(t *testing.T) {
	for _, tc := range []struct{ kind, op, content string }{
		{TypeBibleResult, BibleChapter, strings.Repeat("語🌎", 30000)},
		{TypeSlidesResult, SlidesList, strings.Repeat("a", 200000)},
		{TypeBibleResult, BibleChapter, strings.Repeat("<&>", 9000)}, // JSON escaping can overflow a single frame
	} {
		data := json.RawMessage(`{"kind":"scripture","text":"` + tc.content + `"}`)
		frames := LookupFrames("r", tc.kind, tc.op, data)
		var joined []byte
		for i, frame := range frames {
			var part scripturePart
			if len(frame) > MaxResultBytes || json.Unmarshal(frame, &part) != nil ||
				part.Type != "scripture.part" || part.Op != tc.op || part.RequestID != "r" ||
				part.Index != i || part.Count != len(frames) {
				t.Fatalf("invalid part %d of %d", i, len(frames))
			}
			joined = append(joined, part.Data...)
		}
		if !bytes.Equal(data, joined) {
			t.Fatal("Scripture changed during framing")
		}
	}
	if LookupFrames("x", TypeBibleResult, BibleChapter, json.RawMessage(`"`+strings.Repeat("x", MaxScriptureBytes)+`"`)) != nil {
		t.Fatal("accepted oversized chapter")
	}
}

func TestLiveScripturePreservesBothCopiesOrUsesReferenceOnly(t *testing.T) {
	credit := strings.Repeat("© Publisher ", 40)
	for _, body := range []string{strings.Repeat("語  a\r\n\n\n\u200d", 500), strings.Repeat("x", maxLiveContentBytes), "a\x00b", strings.Repeat("&", 10000)} {
		sc, err := ValidateScripture(&Scripture{Source: "bible", Reference: "John 1", Count: 1, Text: body, Credit: credit})
		sl, err2 := ValidateSlides(&Slides{Source: "bible", Kind: KindScripture, Label: "John 1", Count: 1, Text: body, Credit: credit})
		if err != nil || err2 != nil || sc.Text != sl.Text || sc.Credit != sl.Credit || sc.TextUnavailable != sl.TextUnavailable {
			t.Fatalf("mismatched live content: %v %v", err, err2)
		}
		if strings.HasPrefix(body, "語") {
			if sc.TextUnavailable || sc.Text != body || sc.Credit != credit {
				t.Fatal("text or credit changed")
			}
		} else if !sc.TextUnavailable || sc.Text != "" || sc.Credit != "" || sc.Reference != "John 1" {
			t.Fatal("expected reference only")
		}
	}
}
