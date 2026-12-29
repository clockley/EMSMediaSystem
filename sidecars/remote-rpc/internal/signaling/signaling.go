// Package signaling is a bounded Metered Realtime client for the desktop host.
// It carries only SDP and ICE envelopes. Application data never crosses it.
package signaling

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

// DefaultEndpoint is Metered's documented signaling endpoint.
const DefaultEndpoint = "wss://rms.metered.ca/v1"

const (
	maxFrame      = 65536
	maxICEServers = 16
	eventBuffer   = 64
	sendQueue     = 64
	maxTTL        = 10 * time.Minute
)

var (
	jwtPattern = regexp.MustCompile(`^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$`)
	// ErrGoingAway is reported when the provider announces a restart.
	ErrGoingAway = errors.New("signaling provider restarting")
)

// Config identifies one authenticated signaling session. Token is a short-lived
// JWT minted by the pairing Worker; provider secrets never reach the sidecar.
type Config struct {
	Endpoint string
	Token    string
	Room     string
	SelfID   string
}

// ICEServer mirrors the provider-supplied ICE configuration.
type ICEServer struct {
	URLs       []string
	Username   string
	Credential string
}

// EventKind classifies Event.
type EventKind int

const (
	// EventDirect carries a peer's signaling payload. From is server-stamped.
	EventDirect EventKind = iota
	// EventJoined and EventLeft report room presence.
	EventJoined
	EventLeft
)

// Event is one inbound signaling occurrence.
type Event struct {
	Kind   EventKind
	PeerID string
	Data   json.RawMessage
}

type frame struct {
	Type           string `json:"type"`
	Code           string `json:"code"`
	RequestID      string `json:"requestId"`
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

// Conn is a live signaling session. Create one with Dial.
type Conn struct {
	cfg      Config
	ws       *websocket.Conn
	limit    int
	ttl      time.Duration
	ice      []ICEServer
	events   chan Event
	queue    chan []byte
	activity chan struct{}

	ctx       context.Context
	cancel    context.CancelFunc
	wg        sync.WaitGroup
	closeOnce sync.Once

	mu  sync.Mutex
	err error
}

func validID(s string) bool {
	if s == "" || len(s) > 128 {
		return false
	}
	for _, c := range s {
		if c < 33 || c > 126 {
			return false
		}
	}
	return true
}

func validateConfig(c *Config) error {
	if c.Endpoint == "" {
		c.Endpoint = DefaultEndpoint
	}
	u, err := url.Parse(c.Endpoint)
	if err != nil || u.Host == "" || u.User != nil {
		return errors.New("invalid signaling endpoint")
	}
	host := strings.ToLower(u.Hostname())
	loopback := host == "127.0.0.1" || host == "localhost" || host == "::1"
	if u.Scheme != "wss" && !(u.Scheme == "ws" && loopback) {
		return errors.New("signaling endpoint must use wss (ws only for loopback)")
	}
	if !validID(c.SelfID) {
		return errors.New("invalid self id")
	}
	if !validID(c.Room) || strings.ContainsAny(c.Room, "*?#") || strings.HasPrefix(c.Room, "_") {
		return errors.New("invalid room")
	}
	if len(c.Token) > 16384 || !jwtPattern.MatchString(c.Token) {
		return errors.New("token must be a short-lived JWT")
	}
	return nil
}

// Dial connects, verifies the welcome identity and expiry, and subscribes.
func Dial(parent context.Context, cfg Config) (*Conn, error) {
	if err := validateConfig(&cfg); err != nil {
		return nil, err
	}
	dialCtx, stop := context.WithTimeout(parent, 15*time.Second)
	defer stop()
	// Metered requires the token as a query parameter on this one URL only.
	endpoint := cfg.Endpoint + "?token=" + url.QueryEscape(cfg.Token)
	ws, _, err := websocket.Dial(dialCtx, endpoint, &websocket.DialOptions{
		HTTPClient: &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }},
	})
	if err != nil {
		return nil, errors.New("signaling connection failed")
	}
	ws.SetReadLimit(maxFrame)
	typ, raw, err := ws.Read(dialCtx)
	if err != nil || typ != websocket.MessageText {
		_ = ws.CloseNow()
		return nil, errors.New("signaling welcome missing")
	}
	var w frame
	if json.Unmarshal(raw, &w) != nil || w.Type != "welcome" || w.PeerID != cfg.SelfID ||
		w.ServerTime <= 0 || w.ExpiresAt <= w.ServerTime {
		_ = ws.CloseNow()
		return nil, errors.New("signaling welcome identity or expiry invalid")
	}
	limit := w.MaxMessageSize
	if limit <= 0 || limit > maxFrame {
		_ = ws.CloseNow()
		return nil, errors.New("invalid signaling message limit")
	}
	// Provider-relative expiry avoids trusting the desktop wall clock.
	diff := w.ExpiresAt - w.ServerTime
	maxSeconds := int64(maxTTL / time.Second)
	if diff > maxSeconds {
		diff = maxSeconds
	}
	ttl := time.Duration(diff) * time.Second
	ice, err := parseICEServers(w.Metadata.ICEServers)
	if err != nil {
		_ = ws.CloseNow()
		return nil, errors.New("invalid signaling ICE servers")
	}

	ctx, cancel := context.WithCancel(context.Background())
	c := &Conn{cfg: cfg, ws: ws, limit: limit, ttl: ttl, ice: ice,
		events: make(chan Event, eventBuffer), queue: make(chan []byte, sendQueue), activity: make(chan struct{}, 1),
		ctx: ctx, cancel: cancel}
	c.wg.Go(func() { idleHeartbeat(ctx, c.activity, c.checkHeartbeat) })
	c.wg.Go(c.writeLoop)
	c.wg.Go(c.readLoop)
	if err := c.send(map[string]string{"type": "subscribe", "channel": cfg.Room, "requestId": "subscribe-1"}); err != nil {
		c.Close()
		return nil, err
	}
	// Tie the session to the caller's lifetime and to the JWT lifetime.
	c.wg.Go(func() {
		timer := time.NewTimer(ttl)
		defer timer.Stop()
		select {
		case <-parent.Done():
			c.fail(parent.Err())
		case <-timer.C:
			c.fail(errors.New("signaling credentials expired"))
		case <-ctx.Done():
		}
	})
	return c, nil
}

// TTL is the remaining lifetime of the credentials at connect time.
func (c *Conn) TTL() time.Duration { return c.ttl }

// ICEServers returns the provider-supplied ICE configuration.
func (c *Conn) ICEServers() []ICEServer { return c.ice }

// Events delivers inbound events. It is closed when the session ends.
func (c *Conn) Events() <-chan Event { return c.events }

// Done is closed when the session ends.
func (c *Conn) Done() <-chan struct{} { return c.ctx.Done() }

// Err reports why the session ended, if it did.
func (c *Conn) Err() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.err
}

// Close ends the session and waits for its goroutines.
func (c *Conn) Close() {
	c.fail(nil)
	c.wg.Wait()
}

func (c *Conn) fail(err error) {
	c.closeOnce.Do(func() {
		c.mu.Lock()
		c.err = err
		c.mu.Unlock()
		c.cancel()
		_ = c.ws.CloseNow()
	})
}

// Send transmits a signaling payload to one peer. It never blocks.
func (c *Conn) Send(to string, data any) error {
	if !validID(to) {
		return errors.New("invalid peer id")
	}
	return c.send(struct {
		Type string `json:"type"`
		To   string `json:"to"`
		Data any    `json:"data"`
	}{"send", to, data})
}

func (c *Conn) send(v any) error {
	b, err := json.Marshal(v)
	if err != nil || len(b) > c.limit {
		return errors.New("outgoing signal exceeds limit")
	}
	if c.ctx.Err() != nil {
		return errors.New("signaling closed")
	}
	select {
	case c.queue <- b:
		return nil
	default:
		return errors.New("signaling queue full")
	}
}

// Only inbound signaling traffic proves this socket is alive. Presentation
// commands arrive on a separate WebRTC channel and cannot extend this timer.
func idleHeartbeat(ctx context.Context, activity <-chan struct{}, check func(time.Duration) bool) {
	const idle = 5 * time.Second
	timer := time.NewTimer(idle)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-activity:
		case <-timer.C:
			if !check(3 * time.Second) {
				return
			}
		}
		timer.Reset(idle)
	}
}

func (c *Conn) writeLoop() {
	for {
		select {
		case <-c.ctx.Done():
			return
		case b := <-c.queue:
			wctx, done := context.WithTimeout(c.ctx, 5*time.Second)
			err := c.ws.Write(wctx, websocket.MessageText, b)
			done()
			if err != nil {
				c.fail(errors.New("signaling write failed"))
				return
			}
		}
	}
}

// The read loop processes the pong. A half-open TCP connection otherwise looks
// healthy until the signaling credentials expire.
func (c *Conn) checkHeartbeat(timeout time.Duration) bool {
	ctx, cancel := context.WithTimeout(c.ctx, timeout)
	defer cancel()
	if err := c.ws.Ping(ctx); err != nil {
		c.fail(errors.New("signaling heartbeat timed out"))
		return false
	}
	return true
}

func (c *Conn) emit(e Event) bool {
	select {
	case c.events <- e:
		return true
	default:
		c.fail(errors.New("signaling event queue overflow"))
		return false
	}
}

func (c *Conn) readLoop() {
	defer close(c.events)
	for {
		typ, raw, err := c.ws.Read(c.ctx)
		if err != nil {
			c.fail(errors.New("signaling disconnected"))
			return
		}
		var f frame
		if typ != websocket.MessageText || json.Unmarshal(raw, &f) != nil {
			c.fail(errors.New("invalid signaling frame"))
			return
		}
		select {
		case c.activity <- struct{}{}:
		default:
		}
		switch f.Type {
		case "presence":
			if f.Channel != c.cfg.Room {
				continue
			}
			for _, p := range f.Left {
				if !c.emit(Event{Kind: EventLeft, PeerID: p.PeerID}) {
					return
				}
			}
			for _, p := range f.Joined {
				if !c.emit(Event{Kind: EventJoined, PeerID: p.PeerID}) {
					return
				}
			}
		case "direct":
			if !validID(f.From) || f.From == c.cfg.SelfID {
				continue
			}
			if !c.emit(Event{Kind: EventDirect, PeerID: f.From, Data: f.Data}) {
				return
			}
		case "error":
			// A phone can leave signaling while its last ICE candidates
			// are in transit. Only the subscription uses a request ID.
			if f.Code == "peer_not_found" && f.RequestID == "" {
				continue
			}
			c.fail(errors.New("signaling provider rejected a request"))
			return
		case "going_away":
			c.fail(ErrGoingAway)
			return
		}
	}
}

func parseICEServers(raw json.RawMessage) ([]ICEServer, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	var entries []struct {
		URLs       json.RawMessage `json:"urls"`
		Username   string          `json:"username"`
		Credential string          `json:"credential"`
	}
	if err := json.Unmarshal(raw, &entries); err != nil || len(entries) > maxICEServers {
		return nil, errors.New("invalid ICE servers")
	}
	out := make([]ICEServer, 0, len(entries))
	for _, e := range entries {
		var urls []string
		var single string
		if json.Unmarshal(e.URLs, &single) == nil && single != "" {
			urls = []string{single}
		} else if json.Unmarshal(e.URLs, &urls) != nil {
			return nil, errors.New("invalid ICE URLs")
		}
		if len(urls) == 0 || len(urls) > 16 || len(e.Username) > 1024 || len(e.Credential) > 1024 {
			return nil, errors.New("ICE configuration exceeds bounds")
		}
		for _, u := range urls {
			p, err := url.Parse(u)
			if err != nil || len(u) > 2048 {
				return nil, errors.New("invalid ICE URL")
			}
			switch p.Scheme {
			case "stun", "stuns", "turn", "turns":
			default:
				return nil, errors.New("invalid ICE scheme")
			}
		}
		out = append(out, ICEServer{URLs: urls, Username: e.Username, Credential: e.Credential})
	}
	return out, nil
}
