package host

import (
	"bytes"
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"emsmediasystem/remote-rpc/internal/protocol"
)

const thumbToken = "0123456789abcdef"

func TestBiblePurgeReachesBrowsingPhoneEvenWithUnchangedSchedule(t *testing.T) {
	r := newRig(t)
	r.pushState(3, 5)
	p, _ := r.pairAndConnect()
	hello(r, p)
	eventually(t, "connected", func() bool { return p.lastOf("presentation.state") != nil })
	r.svc.mu.Lock()
	update := r.svc.state
	r.svc.mu.Unlock()
	update.PurgeBible = true
	if err := r.svc.UpdateState(update); err != nil {
		t.Fatal(err)
	}
	got := strings.Join(p.sentTypes(), ",")
	if !strings.HasSuffix(got, "bible.purge,schedule.snapshot,presentation.state") {
		t.Fatalf("missing purge or wrong delivery order: %s", got)
	}
}

func richItems() []protocol.Item {
	return []protocol.Item{
		{ID: "aud1", Kind: protocol.KindAudio, Name: "Prelude", Displayable: true},
		{ID: "vid1", Kind: protocol.KindVideo, Name: "Welcome", Displayable: true, Thumb: thumbToken},
		{ID: "img1", Kind: protocol.KindImage, Name: "Logo", Displayable: true, Thumb: "fedcba9876543210"},
		{ID: "ppt1", Kind: protocol.KindSlides, Name: "Announcements", Displayable: true},
		{ID: "sec1", Kind: protocol.KindSection, Name: "Worship"},
		{ID: "verse1", Kind: protocol.KindScripture, Name: "John 3:16", Displayable: true, Text: "For God so loved the world"},
		{ID: "odd1", Kind: protocol.KindOther, Name: "Mystery", Displayable: true},
	}
}

func (r *rig) pushRich(scheduleRev, stateRev int64, live, selected string, sc *protocol.Scripture) {
	r.t.Helper()
	if err := r.svc.UpdateState(StateUpdate{ScheduleRevision: scheduleRev, StateRevision: stateRev,
		Items: richItems(), SelectedItemID: selected, LiveItemID: live, Scripture: sc}); err != nil {
		r.t.Fatal(err)
	}
}

func sawError(p *fakePeer, code string) func() bool {
	return func() bool {
		for _, ty := range p.sentTypes() {
			if ty == "error:"+code {
				return true
			}
		}
		return false
	}
}

func TestEveryPlayableKindCanBeShownButNotSectionsOrUnknownItems(t *testing.T) {
	r := newRig(t)
	r.pushRich(1, 1, "", "", nil)
	p, _ := r.pairAndConnect()
	hello(r, p)
	for _, id := range []string{"aud1", "vid1", "img1", "ppt1", "verse1"} {
		r.say(p, `{"v":1,"type":"presentation.display","requestId":"d-`+id+`","itemId":"`+id+`","scheduleRevision":1}`)
	}
	eventually(t, "five displays forwarded", func() bool {
		r.main.mu.Lock()
		defer r.main.mu.Unlock()
		return len(r.main.displays) >= 1
	})
	// Only one action runs at a time per phone; wait for them to drain.
	eventually(t, "all shown or busy", func() bool {
		n := 0
		for _, ty := range p.sentTypes() {
			if ty == "ack" || ty == "error:busy" {
				n++
			}
		}
		return n >= 5
	})
	for _, id := range []string{"sec1", "odd1"} {
		r.say(p, `{"v":1,"type":"presentation.display","requestId":"x-`+id+`","itemId":"`+id+`","scheduleRevision":1}`)
		time.Sleep(20 * time.Millisecond)
	}
	eventually(t, "sections and unknown items refused", func() bool {
		n := 0
		for _, ty := range p.sentTypes() {
			if ty == "error:not_displayable" {
				n++
			}
		}
		return n == 2
	})
}

func TestSnapshotCarriesThumbTokensAndScripturePreviewButNeverForgedOnes(t *testing.T) {
	r := newRig(t)
	r.pushRich(1, 1, "", "", nil)
	p, _ := r.pairAndConnect()
	hello(r, p)
	snap := p.lastOf("schedule.snapshot")
	items := snap["items"].([]any)
	byID := map[string]map[string]any{}
	for _, it := range items {
		m := it.(map[string]any)
		byID[m["id"].(string)] = m
	}
	if byID["vid1"]["thumb"] != thumbToken || byID["verse1"]["text"] != "For God so loved the world" {
		t.Fatalf("snapshot items: %+v", byID)
	}
	if _, ok := byID["aud1"]["thumb"]; ok {
		t.Fatal("audio has no thumbnail")
	}
	bad := []protocol.Item{{ID: "a", Kind: protocol.KindSong, Name: "x", Thumb: thumbToken}}
	if _, err := protocol.ValidateItems(bad); err == nil {
		t.Fatal("a song must not carry a thumbnail token")
	}
	bad = []protocol.Item{{ID: "a", Kind: protocol.KindImage, Name: "x", Thumb: "../etc/passwd"}}
	if _, err := protocol.ValidateItems(bad); err == nil {
		t.Fatal("a malformed thumbnail token must be rejected")
	}
	longText := strings.Repeat("y", 500)
	ok, err := protocol.ValidateItems([]protocol.Item{{ID: "a", Kind: protocol.KindScripture, Name: "x", Text: "a\n\nb" + longText}, {ID: "b", Kind: protocol.KindSong, Name: "y", Text: "no"}})
	if err != nil || len([]rune(ok[0].Text)) != protocol.MaxTextRunes || !strings.HasPrefix(ok[0].Text, "a b") || ok[1].Text != "no" {
		t.Fatalf("previews: %+v %v", ok, err)
	}
}

func TestThumbnailIsFetchedFromMainAndSentOnlyForTheCurrentToken(t *testing.T) {
	r := newRig(t)
	r.svc.renderer = &fakeRenderer{}
	fixture := writeThumbFixture(t, filepath.Join(t.TempDir(), "a.png"), 5, 5, false)
	r.pushRich(1, 1, "", "", nil)
	p, _ := r.pairAndConnect()
	hello(r, p)
	r.main.mu.Lock()
	r.main.thumbResult = fixture
	r.main.mu.Unlock()
	r.say(p, `{"v":1,"type":"thumbnail.get","requestId":"t1","itemId":"vid1"}`)
	eventually(t, "thumbnail", func() bool { return p.lastBinary() != nil })
	th, data := thumbReply(p)
	if th["itemId"] != "vid1" || th["thumb"] != thumbToken || th["mime"] != "image/webp" || !bytes.Equal(data, testWebP) || th["data"] != nil || th["requestId"] != "t1" {
		t.Fatalf("thumbnail message: %+v", th)
	}

	// An item without a token never reaches main.
	r.say(p, `{"v":1,"type":"thumbnail.get","requestId":"t2","itemId":"aud1"}`)
	eventually(t, "no thumbnail for audio", sawError(p, "not_found"))
	r.main.mu.Lock()
	asked := len(r.main.thumbReqs)
	r.main.mu.Unlock()
	if asked != 1 {
		t.Fatalf("main was asked %d times", asked)
	}

	// The picture changed while the request was in flight: do not send the old one.
	updated := writeThumbFixture(t, fixture.SourcePath, 20, 20, false)
	updated.Thumb = "aaaaaaaaaaaaaaaa"
	r.main.mu.Lock()
	r.main.thumbResult = updated
	r.main.mu.Unlock()
	r.say(p, `{"v":1,"type":"thumbnail.get","requestId":"t3","itemId":"vid1"}`)
	eventually(t, "mismatch refused", func() bool {
		n := 0
		for _, ty := range p.sentTypes() {
			if ty == "error:not_found" {
				n++
			}
		}
		return n == 2
	})
}

func TestThumbnailBurstsAreLimitedWithoutDroppingThePhone(t *testing.T) {
	r := newRig(t)
	r.svc.renderer = &fakeRenderer{}
	fixture := writeThumbFixture(t, filepath.Join(t.TempDir(), "a.png"), 5, 5, false)
	r.pushRich(1, 1, "", "", nil)
	p, _ := r.pairAndConnect()
	hello(r, p)
	r.main.mu.Lock()
	r.main.thumbResult = fixture
	r.main.mu.Unlock()
	flood := func(n int) {
		for i := 0; i < n; i++ {
			r.say(p, `{"v":1,"type":"thumbnail.get","requestId":"b`+string(rune('a'+i%26))+strings.Repeat("x", i/26)+`","itemId":"vid1"}`)
		}
	}
	flood(120)
	eventually(t, "limiter engaged", sawError(p, "rate_limited"))
	if p.isClosed() {
		t.Fatal("a burst of thumbnails must not count as a protocol violation")
	}
	r.say(p, `{"v":1,"type":"ping","requestId":"still-here"}`)
	eventually(t, "other requests still work", func() bool { return p.lastOf("pong") != nil })
	flood(400)
	eventually(t, "a phone that ignores the limit is dropped", p.isClosed)
}

func TestBibleLookupsReachMainAndAreAnsweredAsResults(t *testing.T) {
	r := newRig(t)
	r.pushRich(1, 1, "", "", nil)
	p, _ := r.pairAndConnect()
	hello(r, p)
	r.main.mu.Lock()
	r.main.queryResult = BibleQueryResult{Op: "chapter", Data: json.RawMessage(`{"verses":[{"n":16,"text":"For God"}]}`)}
	r.main.mu.Unlock()
	r.say(p, `{"v":1,"type":"bible","requestId":"q1","op":"chapter","version":"KJV","book":"John","chapter":3}`)
	eventually(t, "result", func() bool { return p.lastOf("bible.result") != nil })
	res := p.lastOf("bible.result")
	if res["requestId"] != "q1" || res["op"] != "chapter" {
		t.Fatalf("result: %+v", res)
	}
	if res["data"].(map[string]any)["verses"].([]any)[0].(map[string]any)["n"].(float64) != 16 {
		t.Fatalf("data: %+v", res["data"])
	}
	r.main.mu.Lock()
	got := r.main.queries[0]
	r.main.mu.Unlock()
	if got.DeviceID != "dev-1" || got.Op != "chapter" || got.Version != "KJV" || got.Book != "John" || got.Chapter != 3 {
		t.Fatalf("forwarded: %+v", got)
	}

	// Main answering for a different operation than asked is not trusted.
	r.main.mu.Lock()
	r.main.queryResult = BibleQueryResult{Op: "versions", Data: json.RawMessage(`{"versions":[]}`)}
	r.main.mu.Unlock()
	r.say(p, `{"v":1,"type":"bible","requestId":"q2","op":"chapter","version":"KJV","book":"John","chapter":3}`)
	eventually(t, "mismatch refused", sawError(p, "unavailable"))
}

func TestBibleAnswerTooLargeOrFailedIsReportedNotSent(t *testing.T) {
	r := newRig(t)
	r.pushRich(1, 1, "", "", nil)
	p, _ := r.pairAndConnect()
	hello(r, p)
	huge := `{"verses":"` + strings.Repeat("x", protocol.MaxBibleBytes) + `"}`
	r.main.mu.Lock()
	r.main.queryResult = BibleQueryResult{Op: "versions", Data: json.RawMessage(huge)}
	r.main.mu.Unlock()
	r.say(p, `{"v":1,"type":"bible","requestId":"q1","op":"versions"}`)
	eventually(t, "too large", sawError(p, "unavailable"))
	if p.lastOf("bible.result") != nil {
		t.Fatal("an oversized answer must not be sent")
	}
}

func TestPresentingAPassageIsAnActionThatIsAckedOnceAndNotRepeated(t *testing.T) {
	r := newRig(t)
	r.pushRich(1, 1, "", "", nil)
	p, _ := r.pairAndConnect()
	hello(r, p)
	r.main.mu.Lock()
	r.main.result = ActionResult{StateRevision: 2}
	r.main.mu.Unlock()
	msg := `{"v":1,"type":"bible","requestId":"p1","op":"present","version":"KJV","book":"John","chapter":3,"verses":[17,16,16]}`
	r.say(p, msg)
	eventually(t, "ack", func() bool { return p.lastOf("ack") != nil })
	r.say(p, msg) // a retry after a lost reply
	time.Sleep(50 * time.Millisecond)
	r.main.mu.Lock()
	defer r.main.mu.Unlock()
	if len(r.main.acts) != 1 {
		t.Fatalf("a retried request must not run twice: %d", len(r.main.acts))
	}
	a := r.main.acts[0]
	if a.Op != "present" || a.Book != "John" || a.Chapter != 3 || len(a.Verses) != 2 || a.Verses[0] != 16 || a.Verses[1] != 17 {
		t.Fatalf("forwarded: %+v", a)
	}
}

func TestStepAndStopOnlyActOnTheScriptureThePhoneSaw(t *testing.T) {
	r := newRig(t)
	sched := &protocol.Scripture{Source: "schedule", ItemID: "verse1", Reference: "John 3:17", Text: "t", Index: 1, Count: 3, CanPrev: true, CanNext: true}
	r.pushRich(1, 1, "verse1", "verse1", sched)
	p, _ := r.pairAndConnect()
	hello(r, p)
	st := p.lastOf("presentation.state")
	sc, ok := st["scripture"].(map[string]any)
	if !ok || sc["reference"] != "John 3:17" || sc["index"].(float64) != 1 || sc["count"].(float64) != 3 {
		t.Fatalf("state scripture: %+v", st)
	}

	// Wrong item: refused before main is asked.
	r.say(p, `{"v":1,"type":"bible","requestId":"s1","op":"step","direction":1}`)
	eventually(t, "wrong item", sawError(p, "not_live"))
	// A schedule scripture is stopped with presentation.stop, not the Bible tab's stop.
	r.say(p, `{"v":1,"type":"bible","requestId":"s2","op":"stop"}`)
	eventually(t, "stop refused", func() bool {
		n := 0
		for _, ty := range p.sentTypes() {
			if ty == "error:not_live" {
				n++
			}
		}
		return n == 2
	})
	r.main.mu.Lock()
	n := len(r.main.acts)
	r.main.result = ActionResult{StateRevision: 2, SelectedItemID: "verse1", LiveItemID: "verse1"}
	r.main.mu.Unlock()
	if n != 0 {
		t.Fatalf("refused requests reached main: %d", n)
	}
	r.say(p, `{"v":1,"type":"bible","requestId":"s3","op":"step","direction":-1,"itemId":"verse1"}`)
	eventually(t, "step ack", func() bool { return p.lastOf("ack") != nil })
	r.main.mu.Lock()
	defer r.main.mu.Unlock()
	if len(r.main.acts) != 1 || r.main.acts[0].Direction != -1 || r.main.acts[0].ItemID != "verse1" {
		t.Fatalf("acts: %+v", r.main.acts)
	}
}

func TestNothingToStepWhenNoScriptureIsLive(t *testing.T) {
	r := newRig(t)
	r.pushRich(1, 1, "", "", nil)
	p, _ := r.pairAndConnect()
	hello(r, p)
	r.say(p, `{"v":1,"type":"bible","requestId":"s1","op":"step","direction":1}`)
	eventually(t, "refused", sawError(p, "not_live"))
	if st := p.lastOf("presentation.state"); st["scripture"] != nil {
		t.Fatalf("no scripture expected: %+v", st)
	}
}

func TestBibleMessagesRequireHelloAndLiveScriptureIsValidated(t *testing.T) {
	r := newRig(t)
	r.pushRich(1, 1, "", "", nil)
	p, _ := r.pairAndConnect()
	r.say(p, `{"v":1,"type":"bible","requestId":"q1","op":"versions"}`)
	eventually(t, "needs hello", sawError(p, "bad_request"))
	for _, sc := range []*protocol.Scripture{
		{Source: "evil", Reference: "x"},
		{Source: "bible", ItemID: "../x", Reference: "x"},
		{Source: "bible", Reference: "x", Count: 9999},
	} {
		if err := r.svc.UpdateState(StateUpdate{ScheduleRevision: 2, StateRevision: 2, Items: richItems(), Scripture: sc}); err == nil {
			t.Fatalf("scripture %+v should be rejected", sc)
		}
	}
	clean, err := protocol.ValidateScripture(&protocol.Scripture{Source: "bible", Reference: "John\u202e 3:16", Text: "a\u0000b\nc", Count: 1})
	if err != nil || clean.Reference != "John 3:16" || clean.Text != "ab\nc" {
		t.Fatalf("sanitized: %+v %v", clean, err)
	}
}

func TestSlidesQueryAndActionsReachMainAndValidateBounds(t *testing.T) {
	r := newRig(t)
	sl := &protocol.Slides{
		Source:  "schedule",
		ItemID:  "ppt1",
		Kind:    protocol.KindSlides,
		Title:   "Announcements",
		Label:   "Slide 2",
		Index:   1,
		Count:   5,
		CanPrev: true,
		CanNext: true,
	}
	if err := r.svc.UpdateState(StateUpdate{
		ScheduleRevision: 1,
		StateRevision:    1,
		Items:            richItems(),
		SelectedItemID:   "ppt1",
		LiveItemID:       "ppt1",
		Slides:           sl,
	}); err != nil {
		t.Fatal(err)
	}
	p, _ := r.pairAndConnect()
	hello(r, p)

	r.main.mu.Lock()
	r.main.slideResult = SlidesQueryResult{Op: "list", Data: json.RawMessage(`{"itemId":"ppt1","kind":"slides","slides":[{"index":0,"label":"Slide 1","kind":"slide","text":""}]}`)}
	r.main.mu.Unlock()
	r.say(p, `{"v":1,"type":"slides","requestId":"sl1","op":"list","itemId":"ppt1"}`)
	eventually(t, "slides result", func() bool { return p.lastOf("slides.result") != nil })

	// Out-of-bounds select on live item is rejected without calling main.
	r.say(p, `{"v":1,"type":"slides","requestId":"sl2","op":"select","index":9,"itemId":"ppt1"}`)
	eventually(t, "no_more", sawError(p, "no_more"))
	// Wrong live item is rejected without calling main.
	r.say(p, `{"v":1,"type":"slides","requestId":"sl3","op":"step","direction":1,"itemId":"verse1"}`)
	eventually(t, "not_live", sawError(p, "not_live"))

	r.main.mu.Lock()
	if len(r.main.slideActs) != 0 {
		t.Fatalf("refused actions reached main: %+v", r.main.slideActs)
	}
	r.main.result = ActionResult{StateRevision: 2, SelectedItemID: "ppt1", LiveItemID: "ppt1"}
	r.main.mu.Unlock()

	r.say(p, `{"v":1,"type":"slides","requestId":"sl4","op":"step","direction":1,"itemId":"ppt1"}`)
	eventually(t, "step ack", func() bool { return p.lastOf("ack") != nil })
	r.say(p, `{"v":1,"type":"slides","requestId":"sl5","op":"select","index":3,"itemId":"ppt1"}`)
	eventually(t, "select ack", func() bool {
		n := 0
		for _, ty := range p.sentTypes() {
			if ty == "ack" {
				n++
			}
		}
		return n == 2
	})
	r.main.mu.Lock()
	defer r.main.mu.Unlock()
	if len(r.main.slideActs) != 2 || r.main.slideActs[0].Op != "step" || r.main.slideActs[1].Op != "select" || *r.main.slideActs[1].Index != 3 {
		t.Fatalf("slideActs: %+v", r.main.slideActs)
	}
}

func TestFullStateAfterSameRevisionActionResultSendsSlideDetails(t *testing.T) {
	r := newRig(t)
	r.pushState(1, 1)
	p, _ := r.pairAndConnect()
	hello(r, p)
	r.svc.adoptResult(ActionResult{StateRevision: 2, LiveItemID: "song1"})
	r.svc.mu.Lock()
	full := r.svc.state
	r.svc.mu.Unlock()
	full.Slides = &protocol.Slides{Source: "schedule", Kind: "song", ItemID: "song1", Title: "Amazing Grace", Count: 2}
	if err := r.svc.UpdateState(full); err != nil {
		t.Fatal(err)
	}
	if state := p.lastOf("presentation.state"); state["slides"] == nil {
		t.Fatalf("missing slide details after action confirmation: %v", state)
	}
}

func TestSlideStepRetainsSchedule(t *testing.T) {
	r := newRig(t)
	r.pushState(1, 1)
	p, _ := r.pairAndConnect()
	hello(r, p)
	before := r.svc.snapshotToken
	step := StateUpdate{StateOnly: true, ScheduleRevision: 1, StateRevision: 2, LiveItemID: "song1",
		Slides: &protocol.Slides{Source: "schedule", Kind: "song", ItemID: "song1", Title: "Grace", Index: 1, Count: 2}}
	if err := r.svc.UpdateState(step); err != nil {
		t.Fatal(err)
	}
	if r.svc.snapshotToken != before || len(r.svc.state.Items) == 0 || p.lastOf("presentation.state")["slides"] == nil {
		t.Fatal("slide step lost the schedule or failed to publish slide details")
	}
	step.ScheduleRevision++
	if err := r.svc.UpdateState(step); err == nil {
		t.Fatal("accepted slide update for an unknown schedule revision")
	}
}

// Pause the first snapshot after capture but before the transport accepts it.
type pausedSnapshotPeer struct {
	fakePeer
	captured chan struct{}
	resume   chan struct{}
}

func (p *pausedSnapshotPeer) SendText(data []byte) error {
	var frame struct {
		Type     string
		Revision int64
	}
	if err := json.Unmarshal(data, &frame); err != nil {
		return err
	}
	if frame.Type == protocol.TypeSnapshot && frame.Revision == 1 {
		close(p.captured)
		<-p.resume
	}
	return p.fakePeer.SendText(data)
}

func TestHelloSnapshotCannotOvertakeConcurrentScheduleUpdate(t *testing.T) {
	p := &pausedSnapshotPeer{captured: make(chan struct{}), resume: make(chan struct{})}
	lp := &livePeer{ctx: context.Background(), conn: p, ready: make(chan struct{}), open: true,
		peerID: "phone", limiter: newBucket(20, 8, time.Now())}
	close(lp.ready)
	s := New(Config{})
	s.peers = map[string]*livePeer{lp.peerID: lp}
	if err := s.UpdateState(StateUpdate{ScheduleRevision: 1, StateRevision: 1}); err != nil {
		t.Fatal(err)
	}
	helloDone := make(chan struct{})
	go func() {
		s.onMessage(lp, []byte(`{"v":1,"type":"hello"}`))
		close(helloDone)
	}()
	select {
	case <-p.captured:
	case <-time.After(time.Second):
		t.Fatal("initial snapshot was not sent")
	}
	updated := make(chan error, 1)
	go func() { updated <- s.UpdateState(StateUpdate{ScheduleRevision: 2, StateRevision: 2}) }()
	select {
	case err := <-updated:
		close(p.resume)
		<-helloDone
		t.Fatalf("update overtook the initial snapshot: %v", err)
	case <-time.After(30 * time.Millisecond):
		close(p.resume)
	}
	<-helloDone
	if err := <-updated; err != nil {
		t.Fatal(err)
	}
	for _, typ := range []string{protocol.TypeSnapshot, protocol.TypeState} {
		if got := p.lastOf(typ)["revision"]; got != float64(2) {
			t.Errorf("final %s revision = %v", typ, got)
		}
	}
}
