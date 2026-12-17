package peer

import (
	"bytes"
	"encoding/json"
	"strings"
	"sync"
	"testing"
	"time"

	"emsmediasystem/remote-rpc/internal/protocol"

	"github.com/pion/webrtc/v4"
)

// offerer is a minimal browser stand-in: it always offers, like the phone.
type offerer struct {
	pc   *webrtc.PeerConnection
	dc   *webrtc.DataChannel
	open chan struct{}
	msgs chan webrtc.DataChannelMessage
}

func tuned(s *webrtc.SettingEngine) {
	s.SetICETimeouts(2*time.Second, 5*time.Second, 500*time.Millisecond)
}

func newOfferer(t *testing.T, label string, ordered bool, toHost func(any)) *offerer {
	t.Helper()
	se := webrtc.SettingEngine{}
	tuned(&se)
	api := webrtc.NewAPI(webrtc.WithSettingEngine(se))
	pc, err := api.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pc.Close() })
	o := &offerer{pc: pc, open: make(chan struct{}), msgs: make(chan webrtc.DataChannelMessage, 16)}
	opts := &webrtc.DataChannelInit{Ordered: &ordered}
	dc, err := pc.CreateDataChannel(label, opts)
	if err != nil {
		t.Fatal(err)
	}
	o.dc = dc
	dc.OnOpen(func() { close(o.open) })
	dc.OnMessage(func(m webrtc.DataChannelMessage) { o.msgs <- m })
	pc.OnICECandidate(func(c *webrtc.ICECandidate) {
		s := map[string]any{"kind": "ice", "candidate": nil}
		if c != nil {
			s["candidate"] = c.ToJSON()
		}
		toHost(s)
	})
	offer, err := pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := pc.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	toHost(map[string]any{"kind": "offer", "sdp": offer.SDP})
	return o
}

type harness struct {
	peer     *Peer
	o        *offerer
	opened   chan struct{}
	received chan string
	closed   chan error
}

func newHarness(t *testing.T, label string, ordered bool) *harness {
	t.Helper()
	return newHarnessWithOpenHandler(t, label, ordered, func() {})
}

func newHarnessWithOpenHandler(t *testing.T, label string, ordered bool, onOpen func()) *harness {
	t.Helper()
	var cleanup sync.WaitGroup
	t.Cleanup(cleanup.Wait)
	h := &harness{opened: make(chan struct{}, 1), received: make(chan string, 16), closed: make(chan error, 1)}
	var o *offerer
	ready := make(chan struct{})
	var qmu sync.Mutex
	var queued []webrtc.ICECandidateInit
	toOfferer := func(v any) error {
		qmu.Lock()
		defer qmu.Unlock()
		<-ready
		b, _ := json.Marshal(v)
		var s struct {
			Kind      string                   `json:"kind"`
			SDP       string                   `json:"sdp"`
			Candidate *webrtc.ICECandidateInit `json:"candidate"`
		}
		_ = json.Unmarshal(b, &s)
		switch s.Kind {
		case "answer":
			if err := o.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: s.SDP}); err != nil {
				return err
			}
			for _, c := range queued {
				_ = o.pc.AddICECandidate(c)
			}
			queued = nil
		case "ice":
			c := webrtc.ICECandidateInit{}
			if s.Candidate != nil {
				c = *s.Candidate
			}
			if o.pc.RemoteDescription() == nil {
				queued = append(queued, c)
				return nil
			}
			return o.pc.AddICECandidate(c)
		}
		return nil
	}
	p, err := New(Config{Tune: tuned, Cleanup: &cleanup}, Handlers{
		SendSignal: toOfferer,
		OnOpen:     func() { h.opened <- struct{}{}; onOpen() },
		OnMessage:  func(b []byte) { h.received <- string(b) },
		OnClosed:   func(err error) { h.closed <- err },
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(p.Close)
	h.peer = p
	errs := make(chan error, 8)
	o = newOfferer(t, label, ordered, func(v any) {
		b, _ := json.Marshal(v)
		go func() {
			if err := p.HandleSignal(b); err != nil {
				errs <- err
			}
		}()
	})
	close(ready)
	h.o = o
	return h
}

func TestHostAnswersPhoneAndExchangesText(t *testing.T) {
	h := newHarness(t, ChannelLabel, true)
	select {
	case <-h.opened:
	case <-time.After(10 * time.Second):
		t.Fatal("data channel did not open")
	}
	if err := h.peer.SendText([]byte(`{"v":1,"type":"hello"}`)); err != nil {
		t.Fatal(err)
	}
	select {
	case m := <-h.o.msgs:
		if !m.IsString || string(m.Data) != `{"v":1,"type":"hello"}` {
			t.Fatalf("phone got %q", m.Data)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("phone did not receive message")
	}
}

func TestImmediatePhoneMessageWaitsForOpenHandler(t *testing.T) {
	release := make(chan struct{})
	unblock := sync.OnceFunc(func() { close(release) })
	defer unblock()
	h := newHarnessWithOpenHandler(t, ChannelLabel, true, func() { <-release })
	select {
	case <-h.o.open:
	case <-time.After(10 * time.Second):
		t.Fatal("phone channel did not open")
	}
	if err := h.o.dc.SendText("hello"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-h.received:
		t.Fatal("hello delivered before host open handler finished")
	case <-time.After(100 * time.Millisecond):
	}
	unblock()
	select {
	case msg := <-h.received:
		if msg != "hello" {
			t.Fatalf("unexpected message %q", msg)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("hello was lost")
	}
}

func TestMaximumThumbnailFitsDataChannel(t *testing.T) {
	h := newHarness(t, ChannelLabel, true)
	select {
	case <-h.opened:
	case <-time.After(10 * time.Second):
		t.Fatal("data channel did not open")
	}
	// Exercise the full payload plus the maximum JSON header and delimiter.
	frame := bytes.Repeat([]byte{0xff}, protocol.MaxThumbBytes+257)
	if err := h.peer.SendBinary(frame); err != nil {
		t.Fatal(err)
	}
	select {
	case received := <-h.o.msgs:
		if received.IsString || !bytes.Equal(received.Data, frame) {
			t.Fatal("binary thumbnail was missing or incomplete")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("thumbnail was not delivered")
	}
}

func TestWrongChannelLabelIsRejected(t *testing.T) {
	h := newHarness(t, "something-else", true)
	select {
	case err := <-h.closed:
		if err == nil {
			t.Fatal("expected failure")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("peer accepted an unauthorized channel")
	}
}

func TestUnorderedChannelIsRejected(t *testing.T) {
	h := newHarness(t, ChannelLabel, false)
	select {
	case <-h.closed:
	case <-time.After(10 * time.Second):
		t.Fatal("peer accepted a non-reliable channel")
	}
}

func TestOversizedAndBinaryInboundMessagesClosePeer(t *testing.T) {
	for name, send := range map[string]func(*webrtc.DataChannel) error{
		"oversized": func(dc *webrtc.DataChannel) error { return dc.SendText(strings.Repeat("a", 4096)) },
		"binary":    func(dc *webrtc.DataChannel) error { return dc.Send([]byte{1, 2, 3}) },
	} {
		h := newHarness(t, ChannelLabel, true)
		select {
		case <-h.opened:
		case <-time.After(10 * time.Second):
			t.Fatalf("%s: channel did not open", name)
		}
		if err := send(h.o.dc); err != nil {
			t.Fatal(err)
		}
		select {
		case err := <-h.closed:
			if err == nil {
				t.Fatalf("%s: expected failure", name)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("%s: peer stayed open", name)
		}
	}
}

func TestInboundTextIsDelivered(t *testing.T) {
	h := newHarness(t, ChannelLabel, true)
	<-h.opened
	if err := h.o.dc.SendText(`{"v":1,"type":"hello"}`); err != nil {
		t.Fatal(err)
	}
	select {
	case m := <-h.received:
		if m != `{"v":1,"type":"hello"}` {
			t.Fatalf("got %q", m)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no message")
	}
}

func TestSignalValidation(t *testing.T) {
	p, err := New(Config{Tune: tuned}, Handlers{SendSignal: func(any) error { return nil }, OnMessage: func([]byte) {}})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	for name, raw := range map[string]string{
		"garbage":      `nope`,
		"unknown kind": `{"kind":"answer","sdp":"x"}`,
		"empty offer":  `{"kind":"offer","sdp":""}`,
		"bad sdp":      `{"kind":"offer","sdp":"not sdp"}`,
		"ice w/o body": `{"kind":"ice"}`,
	} {
		if err := p.HandleSignal(json.RawMessage(raw)); err == nil {
			t.Errorf("%s: expected rejection", name)
		}
	}
	// Candidates queue (bounded) until an offer arrives.
	for i := 0; i < maxPendingICE; i++ {
		if err := p.HandleSignal(json.RawMessage(`{"kind":"ice","candidate":null}`)); err != nil {
			t.Fatalf("queueing %d: %v", i, err)
		}
	}
	if err := p.HandleSignal(json.RawMessage(`{"kind":"ice","candidate":null}`)); err == nil {
		t.Fatal("pending candidate bound not enforced")
	}
}

func TestCloseIsIdempotentAndNotifiesOnce(t *testing.T) {
	calls := 0
	p, err := New(Config{Tune: tuned}, Handlers{SendSignal: func(any) error { return nil }, OnMessage: func([]byte) {},
		OnClosed: func(error) { calls++ }})
	if err != nil {
		t.Fatal(err)
	}
	p.Close()
	p.Close()
	if calls != 1 {
		t.Fatalf("OnClosed called %d times", calls)
	}
	if err := p.SendText([]byte("x")); err == nil {
		t.Fatal("send after close must fail")
	}
}

func TestCloseDuringNegotiationReleasesTimersAndCandidates(t *testing.T) {
	var cleanup sync.WaitGroup
	p, err := New(Config{Cleanup: &cleanup}, Handlers{
		SendSignal: func(any) error { return nil },
		OnMessage:  func([]byte) {},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	ice := json.RawMessage(`{"kind":"ice","candidate":null}`)
	if err := p.HandleSignal(ice); err != nil {
		t.Fatal(err)
	}
	p.onState(webrtc.PeerConnectionStateDisconnected)
	var callbacks sync.WaitGroup
	callbacks.Go(p.Close)
	callbacks.Go(func() { p.onState(webrtc.PeerConnectionStateConnected) })
	callbacks.Go(func() { _ = p.HandleSignal(ice) })
	callbacks.Wait()
	cleanup.Wait()
	p.onState(webrtc.PeerConnectionStateDisconnected)
	if p.discTmr != nil || len(p.pending) != 0 || p.pc.ConnectionState() != webrtc.PeerConnectionStateClosed {
		t.Fatal("late event retained a timer, candidate or transport")
	}
	if p.HandleSignal(ice) == nil {
		t.Fatal("closed peer accepted a late candidate")
	}
}
