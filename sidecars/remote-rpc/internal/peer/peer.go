// Package peer wraps one Pion WebRTC answerer that accepts a single reliable,
// ordered data channel from an approved phone. It never carries media.
package peer

import (
	"encoding/json"
	"errors"
	"io"
	"sync"
	"time"

	"github.com/pion/logging"
	"github.com/pion/sdp/v3"
	"github.com/pion/webrtc/v4"

	"emsmediasystem/remote-rpc/internal/protocol"
	"emsmediasystem/remote-rpc/internal/signaling"
)

// ChannelLabel is the only data channel the host accepts.
const ChannelLabel = "ems-remote"

const (
	maxSDPBytes       = 32 * 1024
	maxPendingICE     = 128
	maxBufferedSend   = 512 * 1024
	setupDeadline     = 45 * time.Second
	disconnectedGrace = 15 * time.Second
)

// ErrBackpressure means the phone is not draining its channel.
var ErrBackpressure = errors.New("data channel send buffer full")

// Config parameterizes a Peer.
type Config struct {
	ICEServers []signaling.ICEServer
	// Cleanup lets the host wait for Pion workers at session shutdown while
	// keeping Close nonblocking inside Pion callbacks.
	Cleanup *sync.WaitGroup
	// RelayOnly forces TURN relay candidates (diagnostics and restricted networks).
	RelayOnly bool
	// Tune lets tests adjust the Pion settings engine. Production leaves it nil.
	Tune func(*webrtc.SettingEngine)
	// Logf receives short diagnostics (candidate types and ICE states only; never
	// addresses, SDP or credentials). Nil disables logging.
	Logf func(format string, args ...any)
}

// Handlers receive peer events. They must not block.
type Handlers struct {
	// SendSignal forwards an SDP/ICE payload to the phone via signaling.
	SendSignal func(any) error
	// OnOpen fires once the authorized data channel is open.
	OnOpen func()
	// OnMessage receives one validated-size text message.
	OnMessage func([]byte)
	// OnClosed fires once when the peer ends for any reason.
	OnClosed func(error)
}

type signalData struct {
	Kind      string                   `json:"kind"`
	SDP       string                   `json:"sdp,omitempty"`
	Candidate *webrtc.ICECandidateInit `json:"candidate"`
}

// Peer is one phone connection. Methods are safe for concurrent use.
type Peer struct {
	pc *webrtc.PeerConnection
	h  Handlers

	mu       sync.Mutex // serializes negotiation
	pending  []webrtc.ICECandidateInit
	answered bool

	sendMu sync.Mutex // serialize the buffered amount check with enqueue
	dcMu   sync.Mutex
	dc     *webrtc.DataChannel
	seen   bool
	closed bool

	logf    func(string, ...any)
	mu2     sync.Mutex // guards candidate counters used only for diagnostics
	setup   *time.Timer
	discTmr *time.Timer
	once    sync.Once
	cleanup *sync.WaitGroup
}

// New creates a Peer in the waiting-for-offer state.
func New(cfg Config, h Handlers) (*Peer, error) {
	if h.SendSignal == nil || h.OnMessage == nil {
		return nil, errors.New("peer handlers incomplete")
	}
	settings := webrtc.SettingEngine{LoggerFactory: &logging.DefaultLoggerFactory{
		Writer: io.Discard, DefaultLogLevel: logging.LogLevelDisabled}}
	if cfg.Tune != nil {
		cfg.Tune(&settings)
	}
	api := webrtc.NewAPI(webrtc.WithSettingEngine(settings), webrtc.WithMediaEngine(&webrtc.MediaEngine{}))
	policy := webrtc.ICETransportPolicyAll
	if cfg.RelayOnly {
		policy = webrtc.ICETransportPolicyRelay
	}
	servers := make([]webrtc.ICEServer, 0, len(cfg.ICEServers))
	for _, s := range cfg.ICEServers {
		server := webrtc.ICEServer{URLs: s.URLs, Username: s.Username}
		if s.Credential != "" {
			server.Credential = s.Credential
		}
		servers = append(servers, server)
	}
	pc, err := api.NewPeerConnection(webrtc.Configuration{ICEServers: servers, ICETransportPolicy: policy})
	if err != nil {
		return nil, errors.New("invalid ICE configuration")
	}
	p := &Peer{pc: pc, h: h, logf: cfg.Logf, cleanup: cfg.Cleanup}
	if p.cleanup != nil {
		p.cleanup.Add(1)
	}
	if p.logf == nil {
		p.logf = func(string, ...any) {}
	}
	p.dcMu.Lock()
	p.setup = time.AfterFunc(setupDeadline, func() {
		p.dcMu.Lock()
		expired := !p.closed && p.dc == nil
		p.dcMu.Unlock()
		if expired {
			p.finish(errors.New("connection setup timed out"))
		}
	})
	p.dcMu.Unlock()
	gathered := map[string]int{}
	pc.OnICECandidate(func(c *webrtc.ICECandidate) {
		s := signalData{Kind: "ice"}
		if c != nil {
			v := c.ToJSON()
			s.Candidate = &v
			p.mu2.Lock()
			gathered[c.Typ.String()]++
			p.mu2.Unlock()
		} else {
			p.mu2.Lock()
			p.logf("peer: gathered host=%d srflx=%d relay=%d", gathered["host"], gathered["srflx"], gathered["relay"])
			p.mu2.Unlock()
		}
		if err := h.SendSignal(s); err != nil {
			p.finish(errors.New("ICE signaling failed"))
		}
	})
	pc.OnICEConnectionStateChange(func(s webrtc.ICEConnectionState) {
		p.logf("peer: ice %s", s)
		if s == webrtc.ICEConnectionStateConnected {
			p.logSelectedPair()
		}
	})
	pc.OnConnectionStateChange(p.onState)
	pc.OnDataChannel(p.onDataChannel)
	return p, nil
}

// logSelectedPair reports only the candidate types and transport of the path in use.
func (p *Peer) logSelectedPair() {
	sctp := p.pc.SCTP()
	if sctp == nil || sctp.Transport() == nil {
		return
	}
	pair, err := sctp.Transport().ICETransport().GetSelectedCandidatePair()
	if err != nil || pair == nil || pair.Local == nil || pair.Remote == nil {
		return
	}
	p.logf("peer: connected local=%s/%s remote=%s/%s", pair.Local.Typ, pair.Local.Protocol, pair.Remote.Typ, pair.Remote.Protocol)
}

func (p *Peer) onState(state webrtc.PeerConnectionState) {
	switch state {
	case webrtc.PeerConnectionStateFailed, webrtc.PeerConnectionStateClosed:
		p.finish(errors.New("peer connection lost"))
	case webrtc.PeerConnectionStateDisconnected:
		p.dcMu.Lock()
		if !p.closed && p.discTmr == nil {
			var timer *time.Timer
			timer = time.AfterFunc(disconnectedGrace, func() {
				// Stop cannot recall an already-running callback. Only the
				// timer for the current interruption may close this peer.
				p.dcMu.Lock()
				expired := p.discTmr == timer && p.pc.ConnectionState() == webrtc.PeerConnectionStateDisconnected
				p.dcMu.Unlock()
				if expired {
					p.finish(errors.New("peer connection lost"))
				}
			})
			p.discTmr = timer
		}
		p.dcMu.Unlock()
	case webrtc.PeerConnectionStateConnected:
		p.dcMu.Lock()
		if p.discTmr != nil {
			p.discTmr.Stop()
			p.discTmr = nil
		}
		p.dcMu.Unlock()
	}
}

func (p *Peer) onDataChannel(dc *webrtc.DataChannel) {
	p.dcMu.Lock()
	dup := p.seen
	p.seen = true
	p.dcMu.Unlock()
	if dup || dc.Label() != ChannelLabel || !dc.Ordered() || dc.MaxRetransmits() != nil || dc.MaxPacketLifeTime() != nil {
		p.finish(errors.New("unexpected data channel"))
		return
	}
	// Pion schedules OnOpen independently of its read loop. A phone can
	// send hello immediately, so finish publishing the channel before dispatch.
	opened := sync.OnceFunc(func() {
		p.dcMu.Lock()
		if p.closed {
			p.dcMu.Unlock()
			return
		}
		p.dc = dc
		p.dcMu.Unlock()
		p.setup.Stop()
		if p.h.OnOpen != nil {
			p.h.OnOpen()
		}
	})
	dc.OnOpen(opened)
	dc.OnMessage(func(m webrtc.DataChannelMessage) {
		if !m.IsString || len(m.Data) == 0 || len(m.Data) > protocol.MaxInboundBytes {
			p.finish(errors.New("data channel message rejected"))
			return
		}
		opened()
		p.h.OnMessage(append([]byte(nil), m.Data...))
	})
	dc.OnError(func(error) { p.finish(errors.New("data channel failed")) })
	dc.OnClose(func() { p.finish(errors.New("data channel closed")) })
}

// HandleSignal processes one SDP/ICE payload from the approved phone.
func (p *Peer) HandleSignal(raw json.RawMessage) error {
	var wire struct {
		Kind      string          `json:"kind"`
		SDP       string          `json:"sdp"`
		Candidate json.RawMessage `json:"candidate"`
	}
	if err := json.Unmarshal(raw, &wire); err != nil {
		return errors.New("invalid signal")
	}
	s := signalData{Kind: wire.Kind, SDP: wire.SDP}
	if wire.Kind == "ice" {
		if len(wire.Candidate) == 0 || json.Unmarshal(wire.Candidate, &s.Candidate) != nil {
			return errors.New("invalid candidate")
		}
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.dcMu.Lock()
	closed := p.closed
	p.dcMu.Unlock()
	if closed {
		return errors.New("peer closed")
	}
	switch s.Kind {
	case "ice":
		candidate := webrtc.ICECandidateInit{}
		if s.Candidate != nil {
			candidate = *s.Candidate
		}
		if p.pc.RemoteDescription() == nil {
			if len(p.pending) >= maxPendingICE {
				return errors.New("candidate limit exceeded")
			}
			p.pending = append(p.pending, candidate)
			return nil
		}
		return p.pc.AddICECandidate(candidate)
	case "offer":
		if p.answered || s.SDP == "" || len(s.SDP) > maxSDPBytes {
			return errors.New("invalid or duplicate offer")
		}
		if err := dataOnlyOffer(s.SDP); err != nil {
			return err
		}
		p.answered = true
		if err := p.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: s.SDP}); err != nil {
			return err
		}
		for _, c := range p.pending {
			if err := p.pc.AddICECandidate(c); err != nil {
				return err
			}
		}
		p.pending = nil
		answer, err := p.pc.CreateAnswer(nil)
		if err != nil {
			return err
		}
		if err := p.pc.SetLocalDescription(answer); err != nil {
			return err
		}
		return p.h.SendSignal(signalData{Kind: "answer", SDP: answer.SDP})
	default:
		return errors.New("unsupported signal")
	}
}

func dataOnlyOffer(text string) error {
	var d sdp.SessionDescription
	if err := d.Unmarshal([]byte(text)); err != nil {
		return errors.New("invalid SDP")
	}
	if len(d.MediaDescriptions) != 1 || d.MediaDescriptions[0].MediaName.Media != "application" {
		return errors.New("only one data-only SDP section is allowed")
	}
	return nil
}

// SendText writes one message on the authorized channel without blocking.
func (p *Peer) SendText(b []byte) error {
	return p.send(b, true)
}

// SendBinary applies the same channel and backpressure checks to thumbnail frames.
func (p *Peer) SendBinary(b []byte) error {
	return p.send(b, false)
}

func (p *Peer) send(b []byte, text bool) error {
	p.sendMu.Lock()
	defer p.sendMu.Unlock()
	p.dcMu.Lock()
	dc := p.dc
	closed := p.closed
	p.dcMu.Unlock()
	if closed || dc == nil {
		return errors.New("data channel not open")
	}
	if dc.BufferedAmount()+uint64(len(b)) > maxBufferedSend {
		return ErrBackpressure
	}
	if text {
		return dc.SendText(string(b))
	}
	return dc.Send(b)
}

// Close ends the connection and releases every resource. It is idempotent.
func (p *Peer) Close() { p.finish(nil) }

func (p *Peer) finish(err error) {
	p.once.Do(func() {
		if err != nil {
			p.logf("peer: closed: %v", err)
		}
		p.dcMu.Lock()
		p.closed = true
		p.setup.Stop()
		if p.discTmr != nil {
			p.discTmr.Stop()
			p.discTmr = nil
		}
		p.dcMu.Unlock()
		// GracefulClose waits for callbacks, so it must run outside them.
		go func() {
			if p.cleanup != nil {
				defer p.cleanup.Done()
			}
			p.mu.Lock()
			p.pending = nil
			p.mu.Unlock()
			_ = p.pc.GracefulClose()
		}()
		if p.h.OnClosed != nil {
			p.h.OnClosed(err)
		}
	})
}
