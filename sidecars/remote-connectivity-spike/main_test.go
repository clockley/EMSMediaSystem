package main

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

func TestConfig(t *testing.T) {
	valid := map[string]string{"EMS_REMOTE_TOKEN": "header.payload.signature", "EMS_REMOTE_ROOM": "ems/spike-123", "EMS_REMOTE_SELF_ID": "desktop", "EMS_REMOTE_PEER_ID": "phone"}
	if _, err := loadConfig(func(k string) string { return valid[k] }); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ key, value string }{
		{"EMS_REMOTE_TOKEN", "sk_secret_do-not-log"}, {"EMS_REMOTE_TOKEN", ".."},
		{"EMS_REMOTE_TOKEN", strings.Repeat("x", 16385) + ".a.b"},
		{"EMS_REMOTE_PEER_ID", "desktop"}, {"EMS_REMOTE_PEER_ID", ""},
		{"EMS_REMOTE_SELF_ID", "has space"}, {"EMS_REMOTE_SELF_ID", "non-ascii-\u00e9"},
		{"EMS_REMOTE_ROOM", "ems/*"}, {"EMS_REMOTE_ROOM", "_system/room"},
		{"EMS_REMOTE_RELAY_ONLY", "true"},
	} {
		t.Run(tc.key+"/"+tc.value[:min(len(tc.value), 20)], func(t *testing.T) {
			_, err := loadConfig(func(k string) string {
				if k == tc.key {
					return tc.value
				}
				return valid[k]
			})
			if err == nil {
				t.Fatal("invalid configuration accepted")
			}
			if strings.Contains(err.Error(), "sk_secret_do-not-log") {
				t.Fatal("credential leaked")
			}
		})
	}
}

func TestEndOfCandidatesWireFormat(t *testing.T) {
	b, err := json.Marshal(signalData{Kind: "ice"})
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != `{"kind":"ice","candidate":null}` {
		t.Fatalf("unexpected end-of-candidates frame: %s", b)
	}
}

func newPeer(t *testing.T) *webrtc.PeerConnection {
	t.Helper()
	pc, err := newDataPeer(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pc.Close() })
	return pc
}

func TestNegotiationRejectsInvalidSignalsAndBoundsEarlyICE(t *testing.T) {
	a := answerer{pc: newPeer(t)}
	for _, kind := range []string{"answer", "presentation.select", ""} {
		if a.receive(signalData{Kind: kind}) == nil {
			t.Fatalf("accepted %q", kind)
		}
	}
	for range 128 {
		if err := a.receive(signalData{Kind: "ice"}); err != nil {
			t.Fatal(err)
		}
	}
	if a.receive(signalData{Kind: "ice"}) == nil {
		t.Fatal("accepted unbounded early ICE")
	}
	if a.receive(signalData{Kind: "offer"}) == nil {
		t.Fatal("accepted empty offer")
	}
}

func await[T any](t *testing.T, ch <-chan T) T {
	t.Helper()
	select {
	case result := <-ch:
		return result
	case <-time.After(10 * time.Second):
		t.Fatal("local WebRTC operation timed out")
	}
	var zero T
	return zero
}

// Real local Pion peers exercise SCTP/DTLS, not a mocked DataChannel. This
// deliberately does not use Metered, STUN, TURN, or any application resources.
func TestLocalDataChannelEcho(t *testing.T) {
	t.Setenv("PION_LOG_TRACE", "all")
	offerer, receiver := newPeer(t), newPeer(t)
	failures := make(chan error, 8)
	opened := make(chan struct{}, 1)
	wireEcho(receiver, false, func(err error) {
		select {
		case failures <- err:
		default:
		}
	}, opened)
	dc, err := offerer.CreateDataChannel(channelLabel, nil)
	if err != nil {
		t.Fatal(err)
	}
	senderOpen := make(chan struct{}, 1)
	replies := make(chan webrtc.DataChannelMessage, 4)
	dc.OnOpen(func() { senderOpen <- struct{}{} })
	dc.OnMessage(func(m webrtc.DataChannelMessage) { replies <- m })
	answerSent := make(chan signalData, 1)
	a := answerer{pc: receiver, send: func(s signalData) error { answerSent <- s; return nil }}
	if err := a.receive(signalData{Kind: "ice"}); err != nil {
		t.Fatal(err)
	}
	offer, err := offerer.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	gatherOffer := webrtc.GatheringCompletePromise(offerer)
	if err = offerer.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	await(t, gatherOffer)
	gatherAnswer := webrtc.GatheringCompletePromise(receiver)
	if err = a.receive(signalData{Kind: "offer", SDP: offerer.LocalDescription().SDP}); err != nil {
		t.Fatal(err)
	}
	if sent := await(t, answerSent); sent.Kind != "answer" || sent.SDP == "" {
		t.Fatal("answer not sent")
	}
	await(t, gatherAnswer)
	if err = offerer.SetRemoteDescription(*receiver.LocalDescription()); err != nil {
		t.Fatal(err)
	}
	await(t, opened)
	await(t, senderOpen)
	text := `{"kind":"ping","run":1}`
	if err = dc.SendText(text); err != nil {
		t.Fatal(err)
	}
	if reply := await(t, replies); !reply.IsString || string(reply.Data) != text {
		t.Fatal("text echo differs")
	}
	binary := make([]byte, maxPayload)
	if _, err = rand.Read(binary); err != nil {
		t.Fatal(err)
	}
	if err = dc.Send(binary); err != nil {
		t.Fatal(err)
	}
	if reply := await(t, replies); reply.IsString || !bytes.Equal(reply.Data, binary) {
		t.Fatal("binary echo differs")
	}
	if a.receive(signalData{Kind: "offer", SDP: offer.SDP}) == nil {
		t.Fatal("duplicate offer accepted")
	}
	if err = dc.Send(make([]byte, maxPayload+1)); err != nil {
		t.Fatal(err)
	}
	if err = await(t, failures); err.Error() != "data channel budget exceeded" {
		t.Fatalf("unexpected failure: %v", err)
	}
	select {
	case <-replies:
		t.Fatal("oversized payload echoed")
	default:
	}
}

func TestWelcomeICEFormats(t *testing.T) {
	for _, urls := range []string{`"stun:example.invalid:3478"`, `["stun:example.invalid:3478"]`} {
		servers, err := parseICEServers(json.RawMessage(`[{"urls":` + urls + `}]`))
		if err != nil || len(servers) != 1 || len(servers[0].URLs) != 1 || servers[0].URLs[0] != "stun:example.invalid:3478" {
			t.Fatalf("valid browser ICE format rejected: %v", err)
		}
	}
	for _, raw := range []string{`[{"urls":null}]`, `[{"urls":[]}]`, `[{"urls":42}]`, `[{"urls":"https://example.invalid"}]`, `[{"urls":[42]}]`} {
		if _, err := parseICEServers(json.RawMessage(raw)); err == nil {
			t.Fatalf("invalid ICE config accepted: %s", raw)
		}
	}
}

func TestEnvelopeDefersUntrustedPayloadDecoding(t *testing.T) {
	for _, raw := range []string{`"hello"`, `{"kind":1}`, `{"candidate":false}`} {
		var f frame
		if err := json.Unmarshal([]byte(`{"type":"direct","from":"unexpected","data":`+raw+`}`), &f); err != nil {
			t.Fatal("unexpected sender can break envelope decoding", err)
		}
		if f.From != "unexpected" {
			t.Fatal("sender routing lost")
		}
	}
	for _, raw := range []string{`{"kind":"ice"}`, `{"kind":"ice","candidate":false}`, `"hello"`} {
		if _, err := parseSignal(json.RawMessage(raw)); err == nil {
			t.Fatal("malformed expected-peer signal accepted")
		}
	}
	s, err := parseSignal(json.RawMessage(`{"kind":"ice","candidate":null}`))
	if err != nil || s.Candidate != nil || s.Kind != "ice" {
		t.Fatal("null end-of-candidates rejected")
	}
}

func TestMediaOfferRejectedBeforeApplyingSDP(t *testing.T) {
	for _, media := range []string{"audio", "video"} {
		a := answerer{pc: newPeer(t)}
		text := "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=" + media + " 9 RTP/AVP 0\r\n"
		if err := a.receive(signalData{Kind: "offer", SDP: text}); err == nil {
			t.Fatal("media offer accepted")
		}
		if a.pc.RemoteDescription() != nil || a.answered {
			t.Fatal("media offer modified negotiation")
		}
	}
}

func TestSignalingRedirectsAreNeverFollowed(t *testing.T) {
	var reached atomic.Bool
	destination := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { reached.Store(true) }))
	defer destination.Close()
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, destination.URL, http.StatusFound) }))
	defer origin.Close()
	response, err := signalingHTTPClient().Get(origin.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusFound || reached.Load() {
		t.Fatal("signaling HTTP client followed redirect")
	}
}
