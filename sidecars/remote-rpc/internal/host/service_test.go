package host

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"emsmediasystem/remote-rpc/internal/pairing"
	"emsmediasystem/remote-rpc/internal/peer"
	"emsmediasystem/remote-rpc/internal/protocol"
	"emsmediasystem/remote-rpc/internal/rpc"
	"emsmediasystem/remote-rpc/internal/signaling"
)

type fakeAPI struct {
	mu        sync.Mutex
	devices   []pairing.Device
	pairing   bool
	calls     []string
	closed    bool
	statusErr error
	revokeErr error
}

func (a *fakeAPI) record(s string) {
	a.mu.Lock()
	a.calls = append(a.calls, s)
	a.mu.Unlock()
}
func (a *fakeAPI) called(s string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, c := range a.calls {
		if c == s {
			return true
		}
	}
	return false
}
func (a *fakeAPI) setStatus(id, status string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	for i := range a.devices {
		if a.devices[i].DeviceID == id {
			a.devices[i].Status = status
		}
	}
}
func (a *fakeAPI) addDevice(d pairing.Device) {
	a.mu.Lock()
	a.devices = append(a.devices, d)
	a.mu.Unlock()
}
func (a *fakeAPI) CreateSession(context.Context) (*pairing.HostSession, error) {
	a.record("create")
	return &pairing.HostSession{SessionID: "sess-1", HostPeerID: "host-peer", Room: "room-1",
		ExpiresAt: time.Now().Add(time.Hour),
		Pairing:   pairing.PairingInfo{Token: "tok", URL: "https://remote.ems.church/#pair=sess-1.tok", ExpiresAt: time.Now().Add(5 * time.Minute)}}, nil
}
func (a *fakeAPI) Status(context.Context, *pairing.HostSession) (pairing.SessionStatus, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.statusErr != nil {
		return pairing.SessionStatus{}, a.statusErr
	}
	return pairing.SessionStatus{PairingActive: a.pairing, Devices: append([]pairing.Device(nil), a.devices...)}, nil
}
func (a *fakeAPI) WaitStatus(ctx context.Context, s *pairing.HostSession, since int) (pairing.SessionStatus, error) {
	return a.Status(ctx, s)
}
func (a *fakeAPI) RotatePairing(context.Context, *pairing.HostSession) (pairing.PairingInfo, error) {
	a.record("rotate")
	return pairing.PairingInfo{URL: "https://remote.ems.church/#pair=sess-1.tok2", ExpiresAt: time.Now().Add(5 * time.Minute)}, nil
}
func (a *fakeAPI) Approve(_ context.Context, _ *pairing.HostSession, id string) (pairing.Device, error) {
	a.record("approve:" + id)
	a.mu.Lock()
	defer a.mu.Unlock()
	for i := range a.devices {
		if a.devices[i].DeviceID == id {
			a.devices[i].Status = "approved"
			return a.devices[i], nil
		}
	}
	return pairing.Device{}, errors.New("unknown device")
}
func (a *fakeAPI) Reject(_ context.Context, _ *pairing.HostSession, id string) (pairing.Device, error) {
	a.record("reject:" + id)
	a.setStatus(id, "rejected")
	return pairing.Device{}, nil
}
func (a *fakeAPI) Revoke(_ context.Context, _ *pairing.HostSession, id string) (pairing.Device, error) {
	a.record("revoke:" + id)
	a.mu.Lock()
	err := a.revokeErr
	a.mu.Unlock()
	if err != nil {
		return pairing.Device{}, err
	}
	a.setStatus(id, "revoked")
	return pairing.Device{}, nil
}
func (a *fakeAPI) HostCredentials(context.Context, *pairing.HostSession) (pairing.Credentials, error) {
	a.record("creds")
	return pairing.Credentials{Token: "a.b.c", Room: "room-1", SelfID: "host-peer"}, nil
}
func (a *fakeAPI) Close(context.Context, *pairing.HostSession) error {
	a.mu.Lock()
	a.closed = true
	a.mu.Unlock()
	return nil
}
func (a *fakeAPI) CloseIdleConnections() { a.record("release") }

type fakeSignal struct {
	events chan signaling.Event
	done   chan struct{}
	once   sync.Once
	mu     sync.Mutex
	sent   []string
}

func newFakeSignal() *fakeSignal {
	return &fakeSignal{events: make(chan signaling.Event, 16), done: make(chan struct{})}
}
func (f *fakeSignal) TTL() time.Duration                { return 5 * time.Minute }
func (f *fakeSignal) ICEServers() []signaling.ICEServer { return nil }
func (f *fakeSignal) Events() <-chan signaling.Event    { return f.events }
func (f *fakeSignal) Done() <-chan struct{}             { return f.done }
func (f *fakeSignal) Err() error                        { return nil }
func (f *fakeSignal) Close()                            { f.once.Do(func() { close(f.done) }) }
func (f *fakeSignal) Send(to string, _ any) error {
	f.mu.Lock()
	f.sent = append(f.sent, to)
	f.mu.Unlock()
	return nil
}
func (f *fakeSignal) offer(from string) {
	f.events <- signaling.Event{Kind: signaling.EventDirect, PeerID: from, Data: json.RawMessage(`{"kind":"offer","sdp":"x"}`)}
}

type fakePeer struct {
	h       peer.Handlers
	mu      sync.Mutex
	signals []string
	texts   []string
	binary  []byte
	closed  bool
}

func (p *fakePeer) HandleSignal(raw json.RawMessage) error {
	p.mu.Lock()
	p.signals = append(p.signals, string(raw))
	p.mu.Unlock()
	return nil
}
func (p *fakePeer) SendText(b []byte) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return errors.New("closed")
	}
	p.texts = append(p.texts, string(b))
	return nil
}
func (p *fakePeer) SendBinary(b []byte) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return errors.New("closed")
	}
	p.binary = b
	return nil
}
func (p *fakePeer) lastBinary() []byte {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.binary
}
func (p *fakePeer) Close() {
	p.mu.Lock()
	already := p.closed
	p.closed = true
	p.mu.Unlock()
	if !already && p.h.OnClosed != nil {
		p.h.OnClosed(nil)
	}
}
func (p *fakePeer) isClosed() bool { p.mu.Lock(); defer p.mu.Unlock(); return p.closed }
func (p *fakePeer) sentTypes() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	var out []string
	for _, t := range p.texts {
		var m struct{ Type, Code string }
		_ = json.Unmarshal([]byte(t), &m)
		if m.Type == "error" {
			out = append(out, "error:"+m.Code)
		} else {
			out = append(out, m.Type)
		}
	}
	return out
}
func (p *fakePeer) lastOf(typ string) map[string]any {
	p.mu.Lock()
	defer p.mu.Unlock()
	for i := len(p.texts) - 1; i >= 0; i-- {
		var m map[string]any
		_ = json.Unmarshal([]byte(p.texts[i]), &m)
		if m["type"] == typ {
			return m
		}
	}
	return nil
}

type note struct {
	method string
	params map[string]any
}

type fakeMain struct {
	mu        sync.Mutex
	notes     []note
	notifyErr error
	selects   []ItemRequest
	displays  []ItemRequest
	stops     []ItemRequest
	result    ActionResult
	err       error
	block     chan struct{}

	thumbnailFunc func(context.Context, ThumbnailRequest) (ThumbnailResult, error)
	thumbReqs     []ThumbnailRequest
	thumbResult   ThumbnailResult
	thumbErr      error
	queries       []BibleRequest
	queryResult   BibleQueryResult
	queryErr      error
	lookupGate    chan struct{}
	acts          []BibleRequest
	slideReqs     []SlidesRequest
	slideResult   SlidesQueryResult
	slideErr      error
	slideActs     []SlidesRequest
}

func (m *fakeMain) Thumbnail(ctx context.Context, r ThumbnailRequest) (ThumbnailResult, error) {
	m.mu.Lock()
	m.thumbReqs = append(m.thumbReqs, r)
	res, err, fn := m.thumbResult, m.thumbErr, m.thumbnailFunc
	m.mu.Unlock()
	if fn != nil {
		return fn(ctx, r)
	}
	return res, err
}
func (m *fakeMain) BibleQuery(ctx context.Context, r BibleRequest) (BibleQueryResult, error) {
	m.mu.Lock()
	m.queries = append(m.queries, r)
	res, err, gate := m.queryResult, m.queryErr, m.lookupGate
	m.mu.Unlock()
	if gate != nil {
		<-gate
	}
	return res, err
}
func (m *fakeMain) BibleAct(ctx context.Context, r BibleRequest) (ActionResult, error) {
	m.mu.Lock()
	m.acts = append(m.acts, r)
	res, err := m.result, m.err
	m.mu.Unlock()
	return res, err
}
func (m *fakeMain) SlidesQuery(ctx context.Context, r SlidesRequest) (SlidesQueryResult, error) {
	m.mu.Lock()
	m.slideReqs = append(m.slideReqs, r)
	res, err, gate := m.slideResult, m.slideErr, m.lookupGate
	m.mu.Unlock()
	if gate != nil {
		<-gate
	}
	return res, err
}
func (m *fakeMain) SlidesAct(ctx context.Context, r SlidesRequest) (ActionResult, error) {
	m.mu.Lock()
	m.slideActs = append(m.slideActs, r)
	res, err := m.result, m.err
	m.mu.Unlock()
	return res, err
}

func (m *fakeMain) Select(ctx context.Context, r ItemRequest) (ActionResult, error) {
	m.mu.Lock()
	m.selects = append(m.selects, r)
	res, err, block := m.result, m.err, m.block
	m.mu.Unlock()
	if block != nil {
		<-block
	}
	return res, err
}
func (m *fakeMain) Display(ctx context.Context, r ItemRequest) (ActionResult, error) {
	m.mu.Lock()
	m.displays = append(m.displays, r)
	res, err := m.result, m.err
	m.mu.Unlock()
	return res, err
}
func (m *fakeMain) Stop(ctx context.Context, r ItemRequest) (ActionResult, error) {
	m.mu.Lock()
	m.stops = append(m.stops, r)
	res, err := m.result, m.err
	m.mu.Unlock()
	return res, err
}
func (m *fakeMain) Notify(method string, params any) error {
	b, _ := json.Marshal(params)
	var p map[string]any
	_ = json.Unmarshal(b, &p)
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.notifyErr != nil && method == "remote.statusChanged" {
		return m.notifyErr
	}
	m.notes = append(m.notes, note{method, p})
	return nil
}
func (m *fakeMain) statusStates() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []string
	for _, x := range m.notes {
		if x.method == "remote.statusChanged" {
			if st, ok := x.params["state"].(string); ok {
				out = append(out, st)
			}
		}
	}
	return out
}
func (m *fakeMain) count(method string) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	n := 0
	for _, x := range m.notes {
		if x.method == method {
			n++
		}
	}
	return n
}

type rig struct {
	t      *testing.T
	svc    *Service
	api    *fakeAPI
	main   *fakeMain
	sig    *fakeSignal
	mu     sync.Mutex
	peers  []*fakePeer
	dialed int
}

func newRig(t *testing.T) *rig {
	t.Helper()
	r := &rig{t: t, api: &fakeAPI{pairing: true}, main: &fakeMain{}, sig: newFakeSignal()}
	r.svc = New(Config{
		// Production wires only NewAPI; the rig must exercise the same path.
		NewAPI: func(string) (PairingAPI, error) { return r.api, nil }, Main: r.main,
		Dial: func(context.Context, signaling.Config) (SignalConn, error) {
			r.mu.Lock()
			r.dialed++
			r.mu.Unlock()
			return r.sig, nil
		},
		NewPeer: func(_ peer.Config, h peer.Handlers) (PeerConn, error) {
			p := &fakePeer{h: h}
			r.mu.Lock()
			r.peers = append(r.peers, p)
			r.mu.Unlock()
			return p, nil
		},
		PollActive: 10 * time.Millisecond, PollIdle: 10 * time.Millisecond,
		Backoff: 10 * time.Millisecond, ActionLimit: time.Second, HelloWait: 200 * time.Millisecond,
	})
	t.Cleanup(func() { _ = r.svc.Stop(context.Background()) })
	return r
}

func (r *rig) peer(i int) *fakePeer {
	r.mu.Lock()
	defer r.mu.Unlock()
	if i >= len(r.peers) {
		return nil
	}
	return r.peers[i]
}

func eventually(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

// pairAndConnect walks a phone through pairing, approval, offer and hello.
func (r *rig) pairAndConnect() (*fakePeer, string) {
	r.t.Helper()
	if _, err := r.svc.Start(context.Background(), "https://example.test"); err != nil {
		r.t.Fatal(err)
	}
	r.api.addDevice(pairing.Device{DeviceID: "dev-1", PeerID: "phone-1", Name: "Pastor's phone", Status: "pending"})
	eventually(r.t, "pairingRequested", func() bool { return r.main.count("remote.pairingRequested") == 1 })
	if err := r.svc.Approve(context.Background(), "dev-1"); err != nil {
		r.t.Fatal(err)
	}
	eventually(r.t, "signaling dial", func() bool {
		r.mu.Lock()
		defer r.mu.Unlock()
		return r.dialed == 1
	})
	r.sig.offer("phone-1")
	eventually(r.t, "offer handled", func() bool {
		p := r.peer(0)
		if p == nil {
			return false
		}
		p.mu.Lock()
		defer p.mu.Unlock()
		return len(p.signals) > 0
	})
	p := r.peer(0)
	p.h.OnOpen()
	return p, "phone-1"
}

func (r *rig) say(p *fakePeer, msg string) { p.h.OnMessage([]byte(msg)) }

func (r *rig) pushState(scheduleRev, stateRev int64) {
	r.t.Helper()
	err := r.svc.UpdateState(StateUpdate{ScheduleRevision: scheduleRev, StateRevision: stateRev,
		Items: []protocol.Item{
			{ID: "sec1", Kind: protocol.KindSection, Name: "Worship"},
			{ID: "song1", Kind: protocol.KindSong, Name: "Amazing Grace", Displayable: true},
			{ID: "vid1", Kind: protocol.KindOther, Name: "Announcements"},
			{ID: "verse1", Kind: protocol.KindScripture, Name: "John 3:16", Displayable: true},
		}, SelectedItemID: "song1"})
	if err != nil {
		r.t.Fatal(err)
	}
}

func TestPendingDeviceIsReportedOnceAndNeverConnectsUntilApproved(t *testing.T) {
	r := newRig(t)
	if _, err := r.svc.Start(context.Background(), "https://example.test"); err != nil {
		t.Fatal(err)
	}
	r.api.addDevice(pairing.Device{DeviceID: "dev-1", PeerID: "phone-1", Name: "Phone", Status: "pending"})
	eventually(t, "pairingRequested", func() bool { return r.main.count("remote.pairingRequested") >= 1 })
	time.Sleep(80 * time.Millisecond) // several poll cycles
	if n := r.main.count("remote.pairingRequested"); n != 1 {
		t.Fatalf("pairingRequested sent %d times", n)
	}
	r.mu.Lock()
	dialed := r.dialed
	r.mu.Unlock()
	if dialed != 1 || !r.api.called("creds") {
		t.Fatal("host signaling should be ready while approval is pending")
	}
	r.sig.offer("phone-1")
	time.Sleep(20 * time.Millisecond)
	if r.peer(0) != nil {
		t.Fatal("a pending device negotiated a peer")
	}
	if err := r.svc.Reject(context.Background(), "dev-1"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-r.sig.Done():
	case <-time.After(time.Second):
		t.Fatal("signaling stayed open after the last pending device was rejected")
	}
}

func TestOffersFromUnapprovedPeersAreIgnored(t *testing.T) {
	r := newRig(t)
	_, _ = r.pairAndConnect()
	r.sig.offer("stranger")
	r.api.addDevice(pairing.Device{DeviceID: "dev-2", PeerID: "phone-2", Name: "Other", Status: "pending"})
	eventually(t, "second pending", func() bool { return r.main.count("remote.pairingRequested") == 2 })
	r.sig.offer("phone-2") // pending is not approved
	time.Sleep(80 * time.Millisecond)
	if r.peer(1) != nil {
		t.Fatal("peer created for an unauthorized offer")
	}
}

func TestHelloSendsSnapshotAndState(t *testing.T) {
	r := newRig(t)
	r.pushState(4, 9)
	p, _ := r.pairAndConnect()
	if device := r.svc.Devices()[0]; !device.Connected || device.Ready {
		t.Fatalf("unexpected device before hello: %+v", device)
	}
	before := r.main.count("remote.devicesChanged")
	r.say(p, `{"v":1,"type":"hello","requestId":"h1"}`)
	got := p.sentTypes()
	want := []string{"hello", "schedule.snapshot", "presentation.state"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("got %v want %v", got, want)
	}
	snap := p.lastOf("schedule.snapshot")
	if snap["revision"].(float64) != 4 || len(snap["items"].([]any)) != 4 {
		t.Fatalf("snapshot: %v", snap)
	}
	if p.lastOf("presentation.state")["selectedItemId"] != "song1" {
		t.Fatal("state must carry the authoritative selection")
	}
	eventually(t, "deviceConnected", func() bool { return r.main.count("remote.deviceConnected") == 1 })
	if !r.svc.Devices()[0].Ready || r.main.count("remote.devicesChanged") != before+1 {
		t.Fatal("the initial presentation must mark the device ready")
	}
	r.say(p, `{"v":1,"type":"hello","requestId":"h2"}`)
	if r.main.count("remote.devicesChanged") != before+1 {
		t.Fatal("repeated hello must not announce the same connection again")
	}
}

func TestActionsRequireHello(t *testing.T) {
	r := newRig(t)
	r.pushState(1, 1)
	p, _ := r.pairAndConnect()
	r.say(p, `{"v":1,"type":"presentation.display","requestId":"r1","itemId":"song1","scheduleRevision":1}`)
	if got := p.sentTypes(); len(got) != 1 || got[0] != "error:bad_request" {
		t.Fatalf("got %v", got)
	}
	if len(r.main.displays) != 0 {
		t.Fatal("main must not be called before hello")
	}
}

func hello(r *rig, p *fakePeer) {
	r.say(p, `{"v":1,"type":"hello"}`)
}

func TestDisplaySongForwardsToMainAndAcks(t *testing.T) {
	r := newRig(t)
	r.pushState(3, 5)
	r.main.result = ActionResult{StateRevision: 6, SelectedItemID: "song1", LiveItemID: "song1"}
	p, _ := r.pairAndConnect()
	hello(r, p)
	r.say(p, `{"v":1,"type":"presentation.display","requestId":"r1","itemId":"song1","scheduleRevision":3}`)
	eventually(t, "ack", func() bool { return p.lastOf("ack") != nil })
	r.main.mu.Lock()
	defer r.main.mu.Unlock()
	if len(r.main.displays) != 1 || r.main.displays[0] != (ItemRequest{DeviceID: "dev-1", ItemID: "song1", ScheduleRevision: 3}) {
		t.Fatalf("main calls: %+v", r.main.displays)
	}
	if st := p.lastOf("presentation.state"); st["liveItemId"] != "song1" || st["revision"].(float64) != 6 {
		t.Fatalf("authoritative state after success: %v", st)
	}
}

func TestSelectAnyItemButDisplayOnlySongAndScripture(t *testing.T) {
	r := newRig(t)
	r.pushState(1, 1)
	p, _ := r.pairAndConnect()
	hello(r, p)
	r.say(p, `{"v":1,"type":"schedule.select","requestId":"s1","itemId":"vid1","scheduleRevision":1}`)
	eventually(t, "select ack", func() bool { return p.lastOf("ack") != nil })
	r.say(p, `{"v":1,"type":"presentation.display","requestId":"d1","itemId":"vid1","scheduleRevision":1}`)
	eventually(t, "display refused", func() bool {
		for _, ty := range p.sentTypes() {
			if ty == "error:not_displayable" {
				return true
			}
		}
		return false
	})
	r.say(p, `{"v":1,"type":"presentation.display","requestId":"d2","itemId":"sec1","scheduleRevision":1}`)
	eventually(t, "section display refused", func() bool {
		n := 0
		for _, ty := range p.sentTypes() {
			if ty == "error:not_displayable" {
				n++
			}
		}
		return n == 2
	})
	time.Sleep(20 * time.Millisecond)
	r.say(p, `{"v":1,"type":"presentation.display","requestId":"d3","itemId":"verse1","scheduleRevision":1}`)
	eventually(t, "scripture display", func() bool {
		r.main.mu.Lock()
		defer r.main.mu.Unlock()
		return len(r.main.displays) == 1 && r.main.displays[0].ItemID == "verse1"
	})
}

func TestStaleRevisionIsRejectedWithFreshSnapshot(t *testing.T) {
	r := newRig(t)
	r.pushState(7, 1)
	p, _ := r.pairAndConnect()
	hello(r, p)
	before := len(p.sentTypes())
	r.say(p, `{"v":1,"type":"presentation.display","requestId":"r1","itemId":"song1","scheduleRevision":6}`)
	eventually(t, "stale error", func() bool {
		for _, ty := range p.sentTypes()[before:] {
			if ty == "error:stale_schedule" {
				return true
			}
		}
		return false
	})
	eventually(t, "resync snapshot", func() bool { return len(p.sentTypes()) > before+1 && p.sentTypes()[before+1] == "schedule.snapshot" })
	if len(r.main.displays) != 0 {
		t.Fatal("stale command must never reach main")
	}
}

func TestRetriedRequestIsNotExecutedTwice(t *testing.T) {
	r := newRig(t)
	r.pushState(1, 1)
	r.main.result = ActionResult{StateRevision: 2, SelectedItemID: "song1", LiveItemID: "song1"}
	p, _ := r.pairAndConnect()
	hello(r, p)
	msg := `{"v":1,"type":"presentation.display","requestId":"same","itemId":"song1","scheduleRevision":1}`
	r.say(p, msg)
	eventually(t, "first ack", func() bool { return p.lastOf("ack") != nil })
	acks := 0
	r.say(p, msg)
	eventually(t, "replayed ack", func() bool {
		acks = 0
		for _, ty := range p.sentTypes() {
			if ty == "ack" {
				acks++
			}
		}
		return acks == 2
	})
	if len(r.main.displays) != 1 {
		t.Fatalf("executed %d times", len(r.main.displays))
	}
}

func TestMainFailureIsMappedAndNotCached(t *testing.T) {
	r := newRig(t)
	r.pushState(1, 1)
	r.main.err = &rpc.Error{Code: rpc.CodeRejected, Message: "x", Data: json.RawMessage(`{"remoteCode":"confirmation_pending"}`)}
	p, _ := r.pairAndConnect()
	hello(r, p)
	msg := `{"v":1,"type":"presentation.display","requestId":"r1","itemId":"song1","scheduleRevision":1}`
	r.say(p, msg)
	eventually(t, "mapped error", func() bool {
		for _, ty := range p.sentTypes() {
			if ty == "error:confirmation_pending" {
				return true
			}
		}
		return false
	})
	r.main.mu.Lock()
	r.main.err = nil
	r.main.result = ActionResult{StateRevision: 2, LiveItemID: "song1"}
	r.main.mu.Unlock()
	r.say(p, msg) // same requestId may be retried after a transient failure
	eventually(t, "second attempt executes", func() bool { return p.lastOf("ack") != nil })
}

func TestBusyWhileAnActionIsInFlight(t *testing.T) {
	r := newRig(t)
	r.pushState(1, 1)
	r.main.block = make(chan struct{})
	p, _ := r.pairAndConnect()
	hello(r, p)
	r.say(p, `{"v":1,"type":"schedule.select","requestId":"a","itemId":"song1","scheduleRevision":1}`)
	eventually(t, "first in flight", func() bool {
		r.main.mu.Lock()
		defer r.main.mu.Unlock()
		return len(r.main.selects) == 1
	})
	r.say(p, `{"v":1,"type":"schedule.select","requestId":"b","itemId":"vid1","scheduleRevision":1}`)
	eventually(t, "busy", func() bool {
		for _, ty := range p.sentTypes() {
			if ty == "error:busy" {
				return true
			}
		}
		return false
	})
	close(r.main.block)
}

func TestStateUpdatesBroadcastSnapshotOnlyOnScheduleChange(t *testing.T) {
	r := newRig(t)
	r.pushState(1, 1)
	p, _ := r.pairAndConnect()
	hello(r, p)
	base := len(p.sentTypes())
	r.pushState(1, 2) // selection moved on the desktop
	got := p.sentTypes()[base:]
	if strings.Join(got, ",") != "presentation.state" {
		t.Fatalf("state-only change sent %v", got)
	}
	r.pushState(2, 3) // schedule edited
	got = p.sentTypes()[base+1:]
	if strings.Join(got, ",") != "schedule.snapshot,presentation.state" {
		t.Fatalf("schedule change sent %v", got)
	}
	r.pushState(2, 3) // identical: nothing
	if len(p.sentTypes()) != base+3 {
		t.Fatal("identical state must not be re-sent")
	}
}

func TestInvalidStateFromMainIsRejected(t *testing.T) {
	r := newRig(t)
	err := r.svc.UpdateState(StateUpdate{Items: []protocol.Item{{ID: "../x", Kind: protocol.KindSong}}})
	if err == nil {
		t.Fatal("expected invalid item id to be rejected")
	}
}

func TestRevokeDisconnectsImmediatelyAndBlocksReconnect(t *testing.T) {
	r := newRig(t)
	r.pushState(1, 1)
	p, _ := r.pairAndConnect()
	hello(r, p)
	if err := r.svc.Revoke(context.Background(), "dev-1"); err != nil {
		t.Fatal(err)
	}
	if !p.isClosed() {
		t.Fatal("revoked device must be disconnected immediately")
	}
	eventually(t, "worker told", func() bool { return r.api.called("revoke:dev-1") })
	// Even if the Worker still claimed approval, local revocation wins.
	r.api.setStatus("dev-1", "approved")
	time.Sleep(50 * time.Millisecond)
	r.sig.offer("phone-1")
	time.Sleep(50 * time.Millisecond)
	if r.peer(1) != nil {
		t.Fatal("revoked peer reconnected")
	}
	if r.main.count("remote.deviceDisconnected") != 1 {
		t.Fatalf("disconnect notified %d times", r.main.count("remote.deviceDisconnected"))
	}
}

func TestRevokeRetriesAfterTimeout(t *testing.T) {
	r := newRig(t)
	p, _ := r.pairAndConnect()
	r.api.mu.Lock()
	r.api.revokeErr = context.DeadlineExceeded
	r.api.mu.Unlock()
	if err := r.svc.Revoke(context.Background(), "dev-1"); err != nil {
		t.Fatal(err)
	}
	eventually(t, "attempted server revoke", func() bool { return r.api.called("revoke:dev-1") })
	if !p.isClosed() || r.svc.Devices()[0].Status != "revoking" {
		t.Fatal("local block must hold while server revoke is pending")
	}
	if _, approved := r.svc.approvedPeer("phone-1"); approved {
		t.Fatal("blocked phone can reconnect")
	}
	r.api.mu.Lock()
	r.api.revokeErr = nil
	r.api.mu.Unlock()
	eventually(t, "server revocation confirmed", func() bool { return r.svc.Devices()[0].Status == "revoked" })
}

func TestReconnectCallbacksOverlappingRevoke(t *testing.T) {
	r := newRig(t)
	old, peerID := r.pairAndConnect()
	r.sig.offer(peerID)
	eventually(t, "previous connection replaced", old.isClosed)
	replacement := r.peer(1)
	start := make(chan struct{})
	var callbacks sync.WaitGroup
	for _, callback := range []func(){old.h.OnOpen, replacement.h.OnOpen, old.Close} {
		callbacks.Add(1)
		go func() {
			defer callbacks.Done()
			<-start
			callback()
		}()
	}
	close(start)
	if err := r.svc.Revoke(context.Background(), "dev-1"); err != nil {
		t.Fatal(err)
	}
	callbacks.Wait()
	r.main.mu.Lock()
	defer r.main.mu.Unlock()
	connected := false
	for _, event := range r.main.notes {
		switch event.method {
		case "remote.deviceConnected":
			connected = true
		case "remote.deviceDisconnected":
			connected = false
		}
	}
	if connected || !replacement.isClosed() {
		t.Fatal("connection events must leave the revoked replacement disconnected")
	}
}

func TestWorkerRevocationClosesLivePeer(t *testing.T) {
	r := newRig(t)
	p, _ := r.pairAndConnect()
	r.api.setStatus("dev-1", "revoked")
	eventually(t, "peer closed", p.isClosed)
}

func TestNewOfferReplacesPeerWithoutDoubleNotification(t *testing.T) {
	r := newRig(t)
	p, _ := r.pairAndConnect()
	r.sig.offer("phone-1")
	eventually(t, "replacement", func() bool { return r.peer(1) != nil })
	eventually(t, "old closed", p.isClosed)
	r.peer(1).h.OnOpen()
	time.Sleep(30 * time.Millisecond)
	if r.main.count("remote.deviceDisconnected") != 0 {
		t.Fatal("a replaced connection is not a disconnect")
	}
}

func TestFailedReplacementClearsConnectedDevice(t *testing.T) {
	r := newRig(t)
	old, peerID := r.pairAndConnect()
	r.sig.offer(peerID)
	eventually(t, "old connection closed", old.isClosed)
	r.peer(1).Close() // negotiation failed before OnOpen
	if r.main.count("remote.deviceDisconnected") != 1 {
		t.Fatal("main still shows the previous connection")
	}
}

func TestOfferFloodIsRateLimited(t *testing.T) {
	r := newRig(t)
	_, _ = r.pairAndConnect()
	for i := 0; i < 20; i++ {
		r.sig.offer("phone-1")
	}
	time.Sleep(150 * time.Millisecond)
	r.mu.Lock()
	n := len(r.peers)
	r.mu.Unlock()
	if n > 7 {
		t.Fatalf("created %d peers from an offer flood", n)
	}
}

func TestMessageFloodDisconnectsPeer(t *testing.T) {
	r := newRig(t)
	r.pushState(1, 1)
	p, _ := r.pairAndConnect()
	hello(r, p)
	for i := 0; i < 200; i++ {
		r.say(p, `{"v":1,"type":"ping"}`)
	}
	eventually(t, "flooding peer closed", p.isClosed)
}

func TestInvalidMessagesAreRejectedAndRepeatOffendersDropped(t *testing.T) {
	r := newRig(t)
	p, _ := r.pairAndConnect()
	for i := 0; i < 5; i++ {
		r.say(p, `{"v":1,"type":"shell","cmd":"rm -rf /"}`)
	}
	eventually(t, "bad peer closed", p.isClosed)
}

func TestSilentPeerIsDroppedWithoutHello(t *testing.T) {
	r := newRig(t)
	p, _ := r.pairAndConnect()
	eventually(t, "hello timeout closes peer", p.isClosed)
}

func TestStopReleasesEverything(t *testing.T) {
	r := newRig(t)
	p, _ := r.pairAndConnect()
	if err := r.svc.Stop(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !p.isClosed() {
		t.Fatal("peer must be closed")
	}
	select {
	case <-r.sig.done:
	default:
		t.Fatal("signaling must be closed")
	}
	if !r.api.closed {
		t.Fatal("worker session must be closed")
	}
	if !r.api.called("release") {
		t.Fatal("session HTTP connections were left idle")
	}
	if err := r.svc.Stop(context.Background()); err != nil {
		t.Fatal("stop must be idempotent")
	}
	if _, err := r.svc.CreatePairing(context.Background()); err == nil {
		t.Fatal("operations after stop must fail")
	}
}

func TestSessionEndedByServerStopsService(t *testing.T) {
	r := newRig(t)
	if _, err := r.svc.Start(context.Background(), "https://example.test"); err != nil {
		t.Fatal(err)
	}
	r.api.mu.Lock()
	r.api.statusErr = &pairing.APIError{Status: 404, Code: "not_found"}
	r.api.mu.Unlock()
	eventually(t, "service stopped", func() bool { return r.main.count("remote.statusChanged") >= 3 })
	if _, err := r.svc.CreatePairing(context.Background()); err == nil {
		t.Fatal("service should have stopped")
	}
}

func TestDoubleStartIsRejected(t *testing.T) {
	r := newRig(t)
	if _, err := r.svc.Start(context.Background(), "https://example.test"); err != nil {
		t.Fatal(err)
	}
	if _, err := r.svc.Start(context.Background(), "https://example.test"); err == nil {
		t.Fatal("second start must fail")
	}
}

func TestRejectAndUnknownDevices(t *testing.T) {
	r := newRig(t)
	if _, err := r.svc.Start(context.Background(), "https://example.test"); err != nil {
		t.Fatal(err)
	}
	if err := r.svc.Approve(context.Background(), "nope"); err == nil {
		t.Fatal("unknown device must be rejected")
	}
	r.api.addDevice(pairing.Device{DeviceID: "dev-9", PeerID: "p9", Name: "X", Status: "pending"})
	eventually(t, "pending known", func() bool { return len(r.svc.Devices()) == 1 })
	if err := r.svc.Reject(context.Background(), "dev-9"); err != nil || !r.api.called("reject:dev-9") {
		t.Fatalf("reject: %v", err)
	}
}

func TestSignalingReconnectsWhileDevicesRemainApproved(t *testing.T) {
	r := newRig(t)
	_, _ = r.pairAndConnect()
	r.sig.Close() // provider drops the session
	// Next dial hands back the same (closed) fake; just assert a redial happens.
	eventually(t, "redial", func() bool {
		r.mu.Lock()
		defer r.mu.Unlock()
		return r.dialed >= 2
	})
}

func TestStopOnlyStopsTheItemThatIsLive(t *testing.T) {
	r := newRig(t)
	r.pushState(3, 5)
	p, _ := r.pairAndConnect()
	hello(r, p)

	// Nothing is live yet: refuse, and never call main.
	r.say(p, `{"v":1,"type":"presentation.stop","requestId":"x1","itemId":"song1","scheduleRevision":3}`)
	eventually(t, "not_live", func() bool {
		for _, ty := range p.sentTypes() {
			if ty == "error:not_live" {
				return true
			}
		}
		return false
	})
	r.main.mu.Lock()
	n := len(r.main.stops)
	r.main.mu.Unlock()
	if n != 0 {
		t.Fatalf("main must not be asked to stop something that is not live: %d", n)
	}

	// Make song1 live through the real path, then stop it.
	r.main.mu.Lock()
	r.main.result = ActionResult{StateRevision: 6, SelectedItemID: "song1", LiveItemID: "song1"}
	r.main.mu.Unlock()
	r.say(p, `{"v":1,"type":"presentation.display","requestId":"d1","itemId":"song1","scheduleRevision":3}`)
	eventually(t, "display ack", func() bool { return p.lastOf("ack") != nil })
	r.main.mu.Lock()
	r.main.result = ActionResult{StateRevision: 7, SelectedItemID: "song1", LiveItemID: ""}
	r.main.mu.Unlock()
	r.say(p, `{"v":1,"type":"presentation.stop","requestId":"x2","itemId":"song1","scheduleRevision":3}`)
	eventually(t, "state cleared", func() bool {
		st := p.lastOf("presentation.state")
		return st != nil && st["liveItemId"] == "" && st["revision"].(float64) == 7
	})
	r.main.mu.Lock()
	defer r.main.mu.Unlock()
	if len(r.main.stops) != 1 || r.main.stops[0] != (ItemRequest{DeviceID: "dev-1", ItemID: "song1", ScheduleRevision: 3}) {
		t.Fatalf("stop calls: %+v", r.main.stops)
	}
}

func TestStopRefusesItemsThatCanNeverBeShown(t *testing.T) {
	r := newRig(t)
	r.pushState(1, 1)
	p, _ := r.pairAndConnect()
	hello(r, p)
	r.say(p, `{"v":1,"type":"presentation.stop","requestId":"x1","itemId":"vid1","scheduleRevision":1}`)
	eventually(t, "refused", func() bool {
		for _, ty := range p.sentTypes() {
			if ty == "error:not_displayable" {
				return true
			}
		}
		return false
	})
	r.main.mu.Lock()
	defer r.main.mu.Unlock()
	if len(r.main.stops) != 0 {
		t.Fatal("main must never be asked to stop a video or section")
	}
}

func TestDeviceRemovedFromPollClosesPeer(t *testing.T) {
	r := newRig(t)
	p, _ := r.pairAndConnect()
	r.api.mu.Lock()
	r.api.devices = nil
	r.api.mu.Unlock()
	eventually(t, "removed peer closed", p.isClosed)
	p.h.OnOpen()
	if r.main.count("remote.deviceConnected") != 1 {
		t.Fatal("late open from retired peer reported a connection")
	}
}

func TestHelloReusesOnlyMatchingSchedule(t *testing.T) {
	r := newRig(t)
	p, _ := r.pairAndConnect()
	r.pushState(3, 4)
	r.say(p, `{"v":1,"type":"hello"}`)
	token, ok := p.lastOf("schedule.snapshot")["snapshotToken"].(string)
	if !ok || token == "" {
		t.Fatal("full schedule missing token")
	}
	hello := `{"v":1,"type":"hello","snapshotToken":"` + token + `"}`
	r.pushState(3, 5)
	before := len(p.sentTypes())
	r.say(p, hello)
	if got := strings.Join(p.sentTypes()[before:], ","); got != "hello,schedule.current,presentation.state" {
		t.Fatal(got)
	}
	if p.lastOf("schedule.current")["snapshotToken"] != token || p.lastOf("presentation.state")["revision"] != float64(5) {
		t.Fatal("resume must confirm the offered schedule and send fresh live state")
	}
	// A restarted publisher can reuse a revision for different content.
	if err := r.svc.UpdateState(StateUpdate{ScheduleRevision: 3, StateRevision: 6}); err != nil {
		t.Fatal(err)
	}
	before = len(p.sentTypes())
	r.say(p, hello)
	if got := strings.Join(p.sentTypes()[before:], ","); got != "hello,schedule.snapshot,presentation.state" {
		t.Fatal(got)
	}
}

func TestPollDegradedRecoversToRunning(t *testing.T) {
	r := newRig(t)
	if _, err := r.svc.Start(context.Background(), "https://example.test"); err != nil {
		t.Fatal(err)
	}
	eventually(t, "initial running", func() bool {
		return strings.Join(r.main.statusStates(), ",") == "running"
	})

	r.api.mu.Lock()
	r.api.statusErr = errors.New("offline")
	r.api.mu.Unlock()
	eventually(t, "degraded notification", func() bool {
		return strings.Join(r.main.statusStates(), ",") == "running,degraded"
	})

	r.api.mu.Lock()
	r.api.statusErr = nil
	r.api.mu.Unlock()
	eventually(t, "recovered notification", func() bool {
		return strings.Join(r.main.statusStates(), ",") == "running,degraded,running"
	})
	time.Sleep(50 * time.Millisecond)
	if got := strings.Join(r.main.statusStates(), ","); got != "running,degraded,running" {
		t.Fatalf("unexpected duplicate status notifications: %s", got)
	}

	// A second outage must still degrade and recover again.
	r.api.mu.Lock()
	r.api.statusErr = errors.New("offline again")
	r.api.mu.Unlock()
	eventually(t, "second degraded notification", func() bool {
		return strings.Join(r.main.statusStates(), ",") == "running,degraded,running,degraded"
	})
	r.api.mu.Lock()
	r.api.statusErr = nil
	r.api.mu.Unlock()
	eventually(t, "second recovered notification", func() bool {
		return strings.Join(r.main.statusStates(), ",") == "running,degraded,running,degraded,running"
	})
}

func TestPollRetriesStatusNotificationsWhenQueueFull(t *testing.T) {
	r := newRig(t)
	if _, err := r.svc.Start(context.Background(), "https://example.test"); err != nil {
		t.Fatal(err)
	}
	eventually(t, "initial running", func() bool {
		return strings.Join(r.main.statusStates(), ",") == "running"
	})

	r.main.mu.Lock()
	r.main.notifyErr = rpc.ErrQueueFull
	r.main.mu.Unlock()
	r.api.mu.Lock()
	r.api.statusErr = errors.New("offline")
	r.api.mu.Unlock()
	time.Sleep(50 * time.Millisecond)

	r.main.mu.Lock()
	r.main.notifyErr = nil
	r.main.mu.Unlock()
	eventually(t, "retried degraded notification", func() bool {
		return strings.Join(r.main.statusStates(), ",") == "running,degraded"
	})

	r.main.mu.Lock()
	r.main.notifyErr = rpc.ErrQueueFull
	r.main.mu.Unlock()
	r.api.mu.Lock()
	r.api.statusErr = nil
	r.api.mu.Unlock()
	time.Sleep(50 * time.Millisecond)

	r.main.mu.Lock()
	r.main.notifyErr = nil
	r.main.mu.Unlock()
	eventually(t, "retried recovered notification", func() bool {
		return strings.Join(r.main.statusStates(), ",") == "running,degraded,running"
	})
}

func TestStopWaitsForPeerWorkAndDiscardsLateActionState(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newRig(t)
		r.pushState(1, 1)
		p, _ := r.pairAndConnect()
		hello(r, p)
		r.main.block = make(chan struct{})
		r.main.result = ActionResult{StateRevision: 2, SelectedItemID: "vid1"}
		r.say(p, `{"v":1,"type":"schedule.select","requestId":"a","itemId":"vid1","scheduleRevision":1}`)
		synctest.Wait()
		if len(r.main.selects) != 1 {
			t.Fatal("selection never started")
		}

		stopped := make(chan error, 1)
		go func() { stopped <- r.svc.Stop(context.Background()) }()
		synctest.Wait()
		if !p.isClosed() || len(stopped) != 0 {
			t.Error("stop should close the peer and wait for its outstanding action")
		}
		close(r.main.block)
		if err := <-stopped; err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		if r.svc.haveState || r.svc.state.StateRevision != 0 || r.svc.state.SelectedItemID != "" {
			t.Error("an old action changed the next session's initial state")
		}
	})
}

// Freeze a pending status response in transit while the operator approves.
type delayedStatusAPI struct {
	*fakeAPI
	polls   int
	release chan struct{}
}

func (a *delayedStatusAPI) Status(ctx context.Context, sess *pairing.HostSession) (pairing.SessionStatus, error) {
	st, err := a.fakeAPI.Status(ctx, sess)
	a.polls++
	if a.polls == 2 {
		select {
		case <-a.release:
		case <-ctx.Done():
			return pairing.SessionStatus{}, ctx.Err()
		}
	}
	return st, err
}

func TestApprovalOvertakesPendingPoll(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newRig(t)
		api := &delayedStatusAPI{fakeAPI: r.api, release: make(chan struct{})}
		r.svc.cfg.NewAPI = func(string) (PairingAPI, error) { return api, nil }
		r.api.addDevice(pairing.Device{DeviceID: "dev", PeerID: "phone", Status: "pending"})
		ctx := context.Background()
		if _, err := r.svc.Start(ctx, "https://example.test"); err != nil {
			t.Fatal(err)
		}
		defer r.svc.Stop(ctx)
		synctest.Wait()
		r.svc.pokePoll()
		synctest.Wait()
		if api.polls != 2 {
			t.Fatal("second poll did not start")
		}
		if err := r.svc.Approve(ctx, "dev"); err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		if r.dialed != 1 {
			t.Fatal("approval still waits for the status poll")
		}
		r.sig.offer("phone")
		synctest.Wait()
		p := r.peer(0)
		if p == nil {
			t.Fatal("immediate offer was lost")
		}
		p.h.OnOpen()
		hello(r, p)
		close(api.release)
		synctest.Wait()
		if api.polls != 3 || p.isClosed() || !r.svc.Devices()[0].Connected {
			t.Fatal("an older poll rolled back approval or skipped reconciliation")
		}
	})
}

type refreshAPI struct {
	*fakeAPI
	requests atomic.Int32
	hold     chan struct{}
	canceled bool
}

func (a *refreshAPI) HostCredentials(ctx context.Context, s *pairing.HostSession) (pairing.Credentials, error) {
	request := a.requests.Add(1)
	creds, err := a.fakeAPI.HostCredentials(ctx, s)
	if request == 2 {
		creds.Token = "fresh.host.token"
		if a.hold != nil {
			select {
			case <-a.hold:
			case <-ctx.Done():
				a.canceled = true
				return pairing.Credentials{}, ctx.Err()
			}
		}
	}
	return creds, err
}

func TestSignalingRefreshKeepsServingAndStopsWithSession(t *testing.T) {
	for _, stopEarly := range []bool{false, true} {
		synctest.Test(t, func(t *testing.T) {
			r := newRig(t)
			api := &refreshAPI{fakeAPI: r.api, hold: make(chan struct{})}
			r.svc.cfg.NewAPI = func(string) (PairingAPI, error) { return api, nil }
			r.svc.cfg.PollIdle = time.Hour
			r.svc.cfg.PollActive = time.Hour
			next := newFakeSignal()
			var tokens []string
			r.svc.cfg.Dial = func(_ context.Context, cfg signaling.Config) (SignalConn, error) {
				tokens = append(tokens, cfg.Token)
				if len(tokens) == 1 {
					return r.sig, nil
				}
				select {
				case <-r.sig.Done():
				default:
					t.Error("opened two sockets for the same identity")
				}
				return next, nil
			}
			ctx := context.Background()
			r.api.addDevice(pairing.Device{DeviceID: "dev", PeerID: "phone", Status: "approved"})
			if _, err := r.svc.Start(ctx, "https://example.test"); err != nil {
				t.Fatal(err)
			}
			defer r.svc.Stop(ctx)
			synctest.Wait()
			time.Sleep(294 * time.Second)
			if api.requests.Load() != 1 {
				t.Fatal("early or repeated credential request")
			}
			time.Sleep(2 * time.Second)
			synctest.Wait()
			if api.requests.Load() != 2 || len(tokens) != 1 {
				t.Fatal("expected one refresh before expiry")
			}
			r.sig.offer("phone")
			synctest.Wait()
			p := r.peer(0)
			if p == nil {
				t.Fatal("a credential request blocked the current socket")
			}
			p.h.OnOpen()
			hello(r, p)
			if stopEarly {
				if err := r.svc.Stop(ctx); err != nil {
					t.Fatal(err)
				}
				if !api.canceled || len(tokens) != 1 || !p.isClosed() {
					t.Fatal("stopped session left work behind")
				}
				return
			}
			close(api.hold)
			synctest.Wait()
			r.sig.Close()
			synctest.Wait()
			if len(tokens) != 2 || tokens[1] != "fresh.host.token" || api.requests.Load() != 2 || p.isClosed() {
				t.Fatal("signaling refresh dropped a peer or waited for another credential request")
			}
			if err := r.svc.Revoke(ctx, "dev"); err != nil {
				t.Fatal(err)
			}
			synctest.Wait()
			select {
			case <-next.Done():
			default:
				t.Fatal("signaling stayed open after last revoke")
			}
		})
	}
}

func TestPeerClosedDuringCreationIsNeverInstalled(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newRig(t)
		create := r.svc.cfg.NewPeer
		r.svc.cfg.NewPeer = func(cfg peer.Config, h peer.Handlers) (PeerConn, error) {
			pc, err := create(cfg, h)
			pc.Close()
			return pc, err
		}
		ctx := context.Background()
		r.api.addDevice(pairing.Device{DeviceID: "dev", PeerID: "phone", Status: "approved"})
		if _, err := r.svc.Start(ctx, "https://example.test"); err != nil {
			t.Fatal(err)
		}
		defer r.svc.Stop(ctx)
		synctest.Wait()
		r.sig.offer("phone")
		synctest.Wait()
		if r.peer(0) == nil || len(r.svc.peers) != 0 || len(r.peer(0).signals) != 0 {
			t.Fatal("closed peer retained or given an offer")
		}
	})
}

func TestOpenPeerDetachesFromSignaling(t *testing.T) {
	r := newRig(t)
	p, phone := r.pairAndConnect()
	if err := p.h.SendSignal(map[string]any{"kind": "ice"}); err != nil {
		t.Fatal(err)
	}
	r.svc.handleDirect(r.sig, signaling.Event{PeerID: phone, Data: json.RawMessage(`{"kind":"ice","candidate":null}`)})
	r.sig.mu.Lock()
	defer r.sig.mu.Unlock()
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(r.sig.sent) != 0 || len(p.signals) != 1 {
		t.Fatal("an open peer continued exchanging signaling traffic")
	}
}

type waitingRoster struct {
	*fakeAPI
	reads, waits int
	change       chan struct{}
}

func (a *waitingRoster) Status(ctx context.Context, sess *pairing.HostSession) (pairing.SessionStatus, error) {
	a.reads++
	st, err := a.fakeAPI.Status(ctx, sess)
	st.LongPoll = true
	st.Revision = 1 + len(st.Devices)
	return st, err
}

func (a *waitingRoster) WaitStatus(ctx context.Context, sess *pairing.HostSession, since int) (pairing.SessionStatus, error) {
	a.waits++
	select {
	case <-ctx.Done():
		return pairing.SessionStatus{}, ctx.Err()
	case <-a.change:
		return a.Status(ctx, sess)
	}
}

func TestLongPollWakesOnPairAndCanBeInterrupted(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newRig(t)
		api := &waitingRoster{fakeAPI: r.api, change: make(chan struct{}, 1)}
		r.svc.cfg.NewAPI = func(string) (PairingAPI, error) { return api, nil }
		ctx := context.Background()
		if _, err := r.svc.Start(ctx, "https://example.test"); err != nil {
			t.Fatal(err)
		}
		defer r.svc.Stop(ctx)
		synctest.Wait()
		if api.reads != 1 || api.waits != 1 || r.dialed != 0 {
			t.Fatal("expected initial read followed immediately by a wait")
		}
		api.addDevice(pairing.Device{DeviceID: "dev", PeerID: "phone", Status: "pending"})
		api.change <- struct{}{}
		synctest.Wait()
		if api.waits != 2 || r.dialed != 1 || r.main.count("remote.pairingRequested") != 1 {
			t.Fatal("pairing did not immediately warm signaling and rearm wait")
		}
		if err := r.svc.Revoke(ctx, "dev"); err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		if !r.api.called("revoke:dev") || api.waits != 3 {
			t.Fatal("local revocation waited for long poll timeout")
		}
	})
}

type delayedApproval struct {
	*fakeAPI
	release chan struct{}
	fail    bool
}

func (a *delayedApproval) Approve(ctx context.Context, sess *pairing.HostSession, id string) (pairing.Device, error) {
	<-a.release
	if a.fail {
		return pairing.Device{}, errors.New("approval failed")
	}
	return a.fakeAPI.Approve(ctx, sess, id)
}

func TestEarlyOfferWaitsForLocalApproval(t *testing.T) {
	for _, outcome := range []string{"success", "failure", "revoke", "disconnect"} {
		synctest.Test(t, func(t *testing.T) {
			r := newRig(t)
			api := &delayedApproval{fakeAPI: r.api, release: make(chan struct{}), fail: outcome == "failure"}
			r.svc.cfg.NewAPI = func(string) (PairingAPI, error) { return api, nil }
			api.addDevice(pairing.Device{DeviceID: "dev", PeerID: "phone", Status: "pending"})
			api.addDevice(pairing.Device{DeviceID: "other", PeerID: "other-phone", Status: "approved"})
			ctx := context.Background()
			if _, err := r.svc.Start(ctx, "https://example.test"); err != nil {
				t.Fatal(err)
			}
			defer r.svc.Stop(ctx)
			synctest.Wait()
			result := make(chan error, 1)
			go func() { result <- r.svc.Approve(ctx, "dev") }()
			synctest.Wait()
			r.sig.offer("phone")
			r.sig.events <- signaling.Event{Kind: signaling.EventDirect, PeerID: "phone", Data: json.RawMessage(`{"kind":"ice","candidate":null}`)}
			synctest.Wait()
			if r.peer(0) != nil {
				t.Fatal("negotiated before decision")
			}
			r.sig.offer("other-phone")
			synctest.Wait()
			other := r.peer(0)
			time.Sleep(1500 * time.Millisecond)
			switch outcome {
			case "revoke":
				if err := r.svc.Revoke(ctx, "dev"); err != nil {
					t.Error(err)
				}
			case "disconnect":
				r.sig.Close()
			}
			synctest.Wait()
			close(api.release)
			synctest.Wait()
			if err := <-result; (err != nil) != api.fail {
				t.Fatalf("wrong approval result: %v", err)
			}
			if other == nil || len(other.signals) != 1 {
				t.Fatal("one pending approval blocked an authorized phone")
			}
			p := r.peer(1)
			if outcome != "success" && p != nil {
				t.Fatalf("negotiated despite %s", outcome)
			}
			if outcome == "success" && (p == nil || len(p.signals) != 2 || !strings.Contains(p.signals[0], "offer")) {
				t.Fatal("offer or ICE lost while approval in progress")
			}
		})
	}
}

func TestWarmSocketExpiresWhenRosterUnavailable(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newRig(t)
		r.api.addDevice(pairing.Device{DeviceID: "dev", PeerID: "phone", Status: "pending", PendingExpiresAt: time.Now().Add(time.Second)})
		ctx := context.Background()
		if _, err := r.svc.Start(ctx, "https://example.test"); err != nil {
			t.Fatal(err)
		}
		defer r.svc.Stop(ctx)
		synctest.Wait()
		if r.dialed != 1 {
			t.Fatal("host socket did not warm up")
		}
		r.api.mu.Lock()
		r.api.statusErr = errors.New("offline")
		r.api.mu.Unlock()
		time.Sleep(2 * time.Second)
		synctest.Wait()
		select {
		case <-r.sig.Done():
		default:
			t.Fatal("pending phone kept signaling open past expiry")
		}
		if r.dialed != 1 {
			t.Fatal("redialed after pending phone expired")
		}
	})
}

func TestPurgeFencesPendingScriptureLookups(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newRig(t)
		r.pushRich(1, 1, "", "", nil)
		p, _ := r.pairAndConnect()
		hello(r, p)
		r.main.lookupGate = make(chan struct{})
		r.main.queryResult = BibleQueryResult{Op: "chapter", Data: json.RawMessage(`{"verses":[{"n":1,"text":"` + strings.Repeat("x", 104000) + `"}]}`)}
		r.main.slideResult = SlidesQueryResult{Op: "list", Data: json.RawMessage(`{"kind":"scripture","slides":[{"text":"removed"}]}`)}
		r.say(p, `{"v":1,"type":"bible","requestId":"old1","op":"chapter","version":"KJV","book":"John","chapter":3}`)
		r.say(p, `{"v":1,"type":"slides","requestId":"old2","op":"list","itemId":"verse1"}`)
		synctest.Wait()
		if len(r.main.queries) != 1 || len(r.main.slideReqs) != 1 {
			t.Error("lookups did not start")
		}
		update := r.svc.state
		update.PurgeBible = true
		if err := r.svc.UpdateState(update); err != nil {
			t.Error(err)
		}
		close(r.main.lookupGate)
		synctest.Wait()
		if got := strings.Join(p.sentTypes(), ","); !strings.HasSuffix(got, "bible.purge,schedule.snapshot,presentation.state") {
			t.Errorf("old queries sent after purge: %s", got)
		}
		r.say(p, `{"v":1,"type":"slides","requestId":"new","op":"list","itemId":"verse1"}`)
		synctest.Wait()
		if p.lastOf("slides.result")["requestId"] != "new" {
			t.Error("fresh lookup suppressed")
		}
	})
}

func TestStopForgetsPreviousScripture(t *testing.T) {
	r := newRig(t)
	r.pushRich(1, 1, "verse1", "verse1", &protocol.Scripture{Source: "schedule", ItemID: "verse1", Text: "removed", Credit: "publisher", Count: 1})
	r.pairAndConnect()
	session, err := r.svc.session()
	if err != nil {
		t.Fatal(err)
	}
	late := r.svc.state
	if err := r.svc.Stop(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := r.svc.updateStateForSession(late, session); err != errNotRunning {
		t.Fatal("accepted a delayed snapshot after shutdown")
	}
	if r.svc.state.Scripture != nil || r.svc.snapshot != nil || r.svc.haveState {
		t.Error("retained session state after stop")
	}
}
