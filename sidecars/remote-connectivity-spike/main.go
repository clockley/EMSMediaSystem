package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"regexp"
	"strings"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/pion/logging"
	"github.com/pion/sdp/v3"
	"github.com/pion/webrtc/v4"
)

const (
	maxFrame     = 65536
	maxPayload   = 16384
	channelLabel = "ems-spike"
)

var jwtPattern = regexp.MustCompile(`^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$`)

type config struct {
	token, room, self, peer string
	relay                   bool
}

func validID(s string) bool {
	if len(s) == 0 || len(s) > 128 {
		return false
	}
	for _, c := range s {
		if c < 33 || c > 126 {
			return false
		}
	}
	return true
}

func loadConfig(getenv func(string) string) (config, error) {
	c := config{token: getenv("EMS_REMOTE_TOKEN"), room: getenv("EMS_REMOTE_ROOM"), self: getenv("EMS_REMOTE_SELF_ID"), peer: getenv("EMS_REMOTE_PEER_ID")}
	if !validID(c.self) || !validID(c.peer) || c.self == c.peer {
		return c, errors.New("set distinct EMS_REMOTE_SELF_ID and EMS_REMOTE_PEER_ID (1-128 printable non-space ASCII characters)")
	}
	if !validID(c.room) || strings.ContainsAny(c.room, "*?#") || strings.HasPrefix(c.room, "_") {
		return c, errors.New("EMS_REMOTE_ROOM must be an exact non-reserved room name")
	}
	if len(c.token) > 16384 || !jwtPattern.MatchString(c.token) {
		return c, errors.New("EMS_REMOTE_TOKEN must be a short-lived JWT, not a provider key")
	}
	switch getenv("EMS_REMOTE_RELAY_ONLY") {
	case "", "0":
	case "1":
		c.relay = true
	default:
		return c, errors.New("EMS_REMOTE_RELAY_ONLY must be 0 or 1")
	}
	return c, nil
}

type signalData struct {
	Kind      string                   `json:"kind"`
	SDP       string                   `json:"sdp,omitempty"`
	Candidate *webrtc.ICECandidateInit `json:"candidate"`
}

type frame struct {
	Type           string `json:"type"`
	PeerID         string `json:"peerId"`
	ExpiresAt      int64  `json:"expiresAt"`
	ServerTime     int64  `json:"serverTime"`
	MaxMessageSize int    `json:"maxMessageSize"`
	Channel        string `json:"channel"`
	From           string `json:"from"`
	Joined         []struct {
		PeerID string `json:"peerId"`
	} `json:"joined"`
	Left []struct {
		PeerID string `json:"peerId"`
	} `json:"left"`
	Data     json.RawMessage `json:"data"`
	Metadata struct {
		ICEServers json.RawMessage `json:"iceServers"`
	} `json:"metadata"`
}

func parseICEServers(raw json.RawMessage) ([]webrtc.ICEServer, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	var entries []struct {
		URLs       json.RawMessage `json:"urls"`
		Username   string          `json:"username"`
		Credential string          `json:"credential"`
	}
	if err := json.Unmarshal(raw, &entries); err != nil || len(entries) > 16 {
		return nil, errors.New("invalid ICE servers")
	}
	servers := make([]webrtc.ICEServer, 0, len(entries))
	for _, entry := range entries {
		var urls []string
		var single string
		if json.Unmarshal(entry.URLs, &single) == nil && single != "" {
			urls = []string{single}
		} else if json.Unmarshal(entry.URLs, &urls) != nil {
			return nil, errors.New("invalid ICE URLs")
		}
		if len(urls) == 0 || len(urls) > 16 || len(entry.Username) > 1024 || len(entry.Credential) > 1024 {
			return nil, errors.New("ICE configuration exceeds bounds")
		}
		for _, u := range urls {
			parsed, err := url.Parse(u)
			if err != nil || len(u) > 2048 {
				return nil, errors.New("invalid ICE URL")
			}
			switch parsed.Scheme {
			case "stun", "stuns", "turn", "turns":
			default:
				return nil, errors.New("invalid ICE scheme")
			}
		}
		servers = append(servers, webrtc.ICEServer{URLs: urls, Username: entry.Username, Credential: entry.Credential})
	}
	return servers, nil
}

func parseSignal(raw json.RawMessage) (signalData, error) {
	var wire struct {
		Kind      string          `json:"kind"`
		SDP       string          `json:"sdp"`
		Candidate json.RawMessage `json:"candidate"`
	}
	if err := json.Unmarshal(raw, &wire); err != nil {
		return signalData{}, errors.New("invalid signal")
	}
	s := signalData{Kind: wire.Kind, SDP: wire.SDP}
	if wire.Kind == "ice" {
		if len(wire.Candidate) == 0 || json.Unmarshal(wire.Candidate, &s.Candidate) != nil {
			return s, errors.New("invalid candidate")
		}
	}
	return s, nil
}

func dataOnlyOffer(text string) error {
	var description sdp.SessionDescription
	if err := description.Unmarshal([]byte(text)); err != nil {
		return errors.New("invalid SDP")
	}
	if len(description.MediaDescriptions) != 1 || description.MediaDescriptions[0].MediaName.Media != "application" {
		return errors.New("only one data-only SDP section is allowed")
	}
	return nil
}

func newDataPeer(configuration webrtc.Configuration) (*webrtc.PeerConnection, error) {
	// Dependency diagnostics can contain SDP and addresses, including when an
	// inherited PION_LOG_TRACE variable is set. Only our allowlisted metrics log.
	settings := webrtc.SettingEngine{LoggerFactory: &logging.DefaultLoggerFactory{Writer: io.Discard, DefaultLogLevel: logging.LogLevelDisabled}}
	api := webrtc.NewAPI(webrtc.WithSettingEngine(settings), webrtc.WithMediaEngine(&webrtc.MediaEngine{}))
	return api.NewPeerConnection(configuration)
}

func signalingHTTPClient() *http.Client {
	return &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

// Only the signaling read loop mutates negotiation state.
type answerer struct {
	pc       *webrtc.PeerConnection
	pending  []webrtc.ICECandidateInit
	answered bool
	send     func(signalData) error
}

func (a *answerer) receive(s signalData) error {
	switch s.Kind {
	case "ice":
		candidate := webrtc.ICECandidateInit{}
		if s.Candidate != nil {
			candidate = *s.Candidate
		}
		if a.pc.RemoteDescription() == nil {
			if len(a.pending) >= 128 {
				return errors.New("candidate limit exceeded")
			}
			a.pending = append(a.pending, candidate)
			return nil
		}
		return a.pc.AddICECandidate(candidate)
	case "offer":
		if a.answered || s.SDP == "" || len(s.SDP) > maxFrame/2 {
			return errors.New("invalid or duplicate offer")
		}
		if err := dataOnlyOffer(s.SDP); err != nil {
			return err
		}
		a.answered = true
		if err := a.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: s.SDP}); err != nil {
			return err
		}
		for _, candidate := range a.pending {
			if err := a.pc.AddICECandidate(candidate); err != nil {
				return err
			}
		}
		a.pending = nil
		answer, err := a.pc.CreateAnswer(nil)
		if err != nil {
			return err
		}
		if err = a.pc.SetLocalDescription(answer); err != nil {
			return err
		}
		return a.send(signalData{Kind: "answer", SDP: answer.SDP})
	default:
		return errors.New("unsupported signal")
	}
}

func wireEcho(pc *webrtc.PeerConnection, relay bool, fail func(error), opened chan<- struct{}) {
	var seen atomic.Bool
	var messages atomic.Uint32
	pc.OnDataChannel(func(dc *webrtc.DataChannel) {
		if seen.Swap(true) || dc.Label() != channelLabel || !dc.Ordered() || dc.MaxRetransmits() != nil || dc.MaxPacketLifeTime() != nil {
			fail(errors.New("unexpected data channel"))
			return
		}
		dc.OnOpen(func() {
			pair, err := pc.SCTP().Transport().ICETransport().GetSelectedCandidatePair()
			if err != nil || pair == nil {
				fail(errors.New("selected ICE pair unavailable"))
				return
			}
			if relay && pair.Local.Typ != webrtc.ICECandidateTypeRelay {
				fail(errors.New("relay-only verification failed"))
				return
			}
			log.Printf("datachannel=open local_candidate=%s remote_candidate=%s protocol=%s", pair.Local.Typ, pair.Remote.Typ, pair.Local.Protocol)
			select {
			case opened <- struct{}{}:
			default:
			}
		})
		dc.OnMessage(func(m webrtc.DataChannelMessage) {
			if len(m.Data) > maxPayload || messages.Add(1) > 64 || dc.BufferedAmount()+uint64(len(m.Data)) > maxFrame {
				fail(errors.New("data channel budget exceeded"))
				return
			}
			var err error
			if m.IsString {
				err = dc.SendText(string(m.Data))
			} else {
				err = dc.Send(m.Data)
			}
			if err != nil {
				fail(errors.New("data channel send failed"))
			}
		})
		dc.OnError(func(error) { fail(errors.New("data channel failed")) })
		dc.OnClose(func() { fail(errors.New("data channel closed; start a fresh run")) })
	})
}

func run(parent context.Context, c config) error {
	started := time.Now()
	ctx, cancel := context.WithTimeout(parent, 10*time.Minute)
	defer cancel()
	failures := make(chan error, 1)
	fail := func(err error) {
		select {
		case failures <- err:
		default:
		}
		cancel()
	}
	setup := time.AfterFunc(45*time.Second, func() { fail(errors.New("connection setup timed out")) })
	defer setup.Stop()
	dialCtx, dialStop := context.WithTimeout(ctx, 15*time.Second)
	conn, _, err := websocket.Dial(dialCtx, "wss://rms.metered.ca/v1?token="+url.QueryEscape(c.token), &websocket.DialOptions{HTTPClient: signalingHTTPClient()})
	dialStop()
	if err != nil {
		return errors.New("Metered connection failed (check credentials, quota, and network)")
	}
	defer conn.CloseNow()
	conn.SetReadLimit(maxFrame)
	readCtx, stop := context.WithTimeout(ctx, 15*time.Second)
	messageType, raw, err := conn.Read(readCtx)
	stop()
	if err != nil || messageType != websocket.MessageText {
		return errors.New("Metered welcome missing")
	}
	var welcome frame
	if json.Unmarshal(raw, &welcome) != nil || welcome.Type != "welcome" || welcome.PeerID != c.self || welcome.ServerTime <= 0 || welcome.ExpiresAt <= welcome.ServerTime {
		return errors.New("Metered welcome identity or expiry invalid")
	}
	// Use provider-relative expiry to avoid relying on the desktop wall clock.
	seconds := welcome.ExpiresAt - welcome.ServerTime
	if seconds > 600 {
		seconds = 600
	}
	ttl := time.Duration(seconds) * time.Second
	expiry := time.AfterFunc(ttl, cancel)
	defer expiry.Stop()
	limit := welcome.MaxMessageSize
	if limit <= 0 || limit > maxFrame {
		return errors.New("invalid signaling message limit")
	}
	policy := webrtc.ICETransportPolicyAll
	if c.relay {
		policy = webrtc.ICETransportPolicyRelay
	}
	servers, err := parseICEServers(welcome.Metadata.ICEServers)
	if err != nil {
		return errors.New("invalid welcome ICE servers")
	}
	pc, err := newDataPeer(webrtc.Configuration{ICEServers: servers, ICETransportPolicy: policy})
	if err != nil {
		return errors.New("invalid ICE configuration")
	}
	defer pc.Close()
	queue := make(chan []byte, 64)
	writerDone := make(chan struct{})
	go func() {
		defer close(writerDone)
		for {
			select {
			case <-ctx.Done():
				return
			case b := <-queue:
				writeCtx, done := context.WithTimeout(ctx, 5*time.Second)
				err := conn.Write(writeCtx, websocket.MessageText, b)
				done()
				if err != nil {
					fail(errors.New("signaling write failed"))
					return
				}
			}
		}
	}()
	defer func() { cancel(); <-writerDone }()
	send := func(value any) error {
		b, err := json.Marshal(value)
		if err != nil || len(b) > limit {
			return errors.New("outgoing signal exceeds limit")
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case queue <- b:
			return nil
		default:
			return errors.New("signaling queue full")
		}
	}
	sendSignal := func(s signalData) error {
		return send(struct {
			Type string     `json:"type"`
			To   string     `json:"to"`
			Data signalData `json:"data"`
		}{"send", c.peer, s})
	}
	pc.OnICECandidate(func(candidate *webrtc.ICECandidate) {
		s := signalData{Kind: "ice"}
		if candidate != nil {
			value := candidate.ToJSON()
			s.Candidate = &value
		}
		if err := sendSignal(s); err != nil {
			fail(errors.New("ICE signaling failed"))
		}
	})
	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		if state == webrtc.PeerConnectionStateFailed || state == webrtc.PeerConnectionStateDisconnected {
			fail(errors.New("peer connection lost; start a fresh run"))
		}
	})
	opened := make(chan struct{}, 1)
	wireEcho(pc, c.relay, fail, opened)
	go func() {
		select {
		case <-opened:
			setup.Stop()
			log.Printf("connection_ms=%d", time.Since(started).Milliseconds())
		case <-ctx.Done():
		}
	}()
	if err := send(map[string]string{"type": "subscribe", "channel": c.room, "requestId": "subscribe-1"}); err != nil {
		return err
	}
	log.Print("signaling authenticated; waiting for expected browser peer within setup deadline")
	a := answerer{pc: pc, send: sendSignal}
	peerPresent := false
	signalCount := 0
	for {
		kind, b, err := conn.Read(ctx)
		if err != nil {
			select {
			case failure := <-failures:
				return failure
			default:
			}
			if parent.Err() != nil {
				return nil
			}
			return errors.New("session ended, expired, or signaling disconnected; start a fresh run")
		}
		var f frame
		if kind != websocket.MessageText || json.Unmarshal(b, &f) != nil {
			return errors.New("invalid signaling frame")
		}
		switch f.Type {
		case "presence":
			if f.Channel != c.room {
				continue
			}
			for _, peer := range f.Left {
				if peer.PeerID == c.peer {
					return errors.New("expected peer left")
				}
			}
			for _, peer := range f.Joined {
				if peer.PeerID == c.peer {
					peerPresent = true
				}
			}
		case "direct":
			if f.From != c.peer || !peerPresent {
				continue
			}
			signalCount++
			if signalCount > 256 {
				return errors.New("incoming signal budget exceeded")
			}
			s, err := parseSignal(f.Data)
			if err != nil {
				return errors.New("invalid expected-peer signal")
			}
			if err := a.receive(s); err != nil {
				return errors.New("peer negotiation rejected (invalid SDP, ICE, or sequence)")
			}
		case "error":
			return errors.New("Metered rejected signaling (check permissions and quota)")
		case "going_away":
			return errors.New("Metered restarting; start a fresh run")
		}
	}
}

func main() {
	log.SetFlags(0)
	c, err := loadConfig(os.Getenv)
	if err == nil {
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
		defer stop()
		err = run(ctx, c)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
