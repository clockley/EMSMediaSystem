package signaling

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/coder/websocket"
)

const testJWT = "aaa.bbb.ccc"

type fakeServer struct {
	srv      *httptest.Server
	received chan map[string]any
	push     chan string
}

func newFakeServer(t *testing.T, welcome string) *fakeServer {
	t.Helper()
	return newFakeServerWithOptions(t, welcome, nil)
}

func newFakeServerWithOptions(t *testing.T, welcome string, options *websocket.AcceptOptions) *fakeServer {
	t.Helper()
	f := &fakeServer{received: make(chan map[string]any, 16), push: make(chan string, 16)}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("token") != testJWT {
			http.Error(w, "no", http.StatusUnauthorized)
			return
		}
		c, err := websocket.Accept(w, r, options)
		if err != nil {
			return
		}
		defer c.CloseNow()
		ctx, cancel := context.WithCancel(r.Context())
		defer cancel()
		_ = c.Write(ctx, websocket.MessageText, []byte(welcome))
		go func() {
			defer cancel()
			for {
				_, b, err := c.Read(ctx)
				if err != nil {
					return
				}
				var m map[string]any
				_ = json.Unmarshal(b, &m)
				select {
				case f.received <- m:
				case <-ctx.Done():
					return
				}
			}
		}()
		for {
			select {
			case <-ctx.Done():
				return
			case s := <-f.push:
				if s == "CLOSE" {
					return
				}
				if c.Write(ctx, websocket.MessageText, []byte(s)) != nil {
					return
				}
			}
		}
	}))
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fakeServer) endpoint() string { return "ws" + strings.TrimPrefix(f.srv.URL, "http") }

const goodWelcome = `{"type":"welcome","peerId":"host-1","serverTime":1000,"expiresAt":1300,"maxMessageSize":65536,` +
	`"metadata":{"iceServers":[{"urls":["stun:stun.example:3478"]},{"urls":"turn:turn.example:3478","username":"u","credential":"c"}]}}`

func TestDialSubscribesAndRelays(t *testing.T) {
	f := newFakeServer(t, goodWelcome)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	c, err := Dial(ctx, Config{Endpoint: f.endpoint(), Token: testJWT, Room: "room-1", SelfID: "host-1"})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if c.TTL() != 300*time.Second || len(c.ICEServers()) != 2 || c.ICEServers()[1].Username != "u" {
		t.Fatalf("ttl/ice: %v %+v", c.TTL(), c.ICEServers())
	}
	m := <-f.received
	if m["type"] != "subscribe" || m["channel"] != "room-1" {
		t.Fatalf("subscribe: %v", m)
	}
	f.push <- `{"type":"presence","channel":"room-1","joined":[{"peerId":"phone-1"}]}`
	f.push <- `{"type":"presence","channel":"other","joined":[{"peerId":"intruder"}]}`
	f.push <- `{"type":"direct","from":"phone-1","data":{"kind":"offer","sdp":"x"}}`
	f.push <- `{"type":"direct","from":"host-1","data":{"kind":"offer"}}`
	var got []Event
	for len(got) < 2 {
		select {
		case e := <-c.Events():
			got = append(got, e)
		case <-time.After(2 * time.Second):
			t.Fatalf("timeout; got %+v", got)
		}
	}
	if got[0].Kind != EventJoined || got[0].PeerID != "phone-1" || got[1].Kind != EventDirect || got[1].PeerID != "phone-1" {
		t.Fatalf("events: %+v", got)
	}
	if err := c.Send("phone-1", map[string]string{"kind": "answer"}); err != nil {
		t.Fatal(err)
	}
	m = <-f.received
	if m["type"] != "send" || m["to"] != "phone-1" {
		t.Fatalf("send: %v", m)
	}
}

func TestDialRejectsBadWelcome(t *testing.T) {
	cases := map[string]string{
		"wrong identity": `{"type":"welcome","peerId":"someone","serverTime":1,"expiresAt":100,"maxMessageSize":1000}`,
		"expired":        `{"type":"welcome","peerId":"host-1","serverTime":100,"expiresAt":100,"maxMessageSize":1000}`,
		"not welcome":    `{"type":"presence"}`,
		"bad limit":      `{"type":"welcome","peerId":"host-1","serverTime":1,"expiresAt":100,"maxMessageSize":999999}`,
		"bad ice scheme": `{"type":"welcome","peerId":"host-1","serverTime":1,"expiresAt":100,"maxMessageSize":1000,"metadata":{"iceServers":[{"urls":["file:///etc/passwd"]}]}}`,
	}
	for name, welcome := range cases {
		f := newFakeServer(t, welcome)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		c, err := Dial(ctx, Config{Endpoint: f.endpoint(), Token: testJWT, Room: "r", SelfID: "host-1"})
		cancel()
		if err == nil {
			c.Close()
			t.Errorf("%s: expected failure", name)
		}
	}
}

func TestConfigValidation(t *testing.T) {
	good := Config{Token: testJWT, Room: "r", SelfID: "h"}
	if err := validateConfig(&good); err != nil || good.Endpoint != DefaultEndpoint {
		t.Fatalf("default config: %v", err)
	}
	for name, c := range map[string]Config{
		"plain ws remote": {Endpoint: "ws://example.com/v1", Token: testJWT, Room: "r", SelfID: "h"},
		"http":            {Endpoint: "https://example.com", Token: testJWT, Room: "r", SelfID: "h"},
		"not a jwt":       {Token: "secret-provider-key", Room: "r", SelfID: "h"},
		"wildcard room":   {Token: testJWT, Room: "r*", SelfID: "h"},
		"reserved room":   {Token: testJWT, Room: "_sys", SelfID: "h"},
		"space id":        {Token: testJWT, Room: "r", SelfID: "a b"},
	} {
		c := c
		if err := validateConfig(&c); err == nil {
			t.Errorf("%s: expected rejection", name)
		}
	}
}

func TestSessionEndsWhenServerCloses(t *testing.T) {
	f := newFakeServer(t, goodWelcome)
	c, err := Dial(context.Background(), Config{Endpoint: f.endpoint(), Token: testJWT, Room: "r", SelfID: "host-1"})
	if err != nil {
		t.Fatal(err)
	}
	f.push <- "CLOSE"
	select {
	case <-c.Done():
	case <-time.After(3 * time.Second):
		t.Fatal("session did not end")
	}
	c.Close()
	if c.Err() == nil {
		t.Fatal("expected error")
	}
	if err := c.Send("p", map[string]string{}); err == nil {
		t.Fatal("send after close must fail")
	}
}

func TestSilentSocketFailsHeartbeat(t *testing.T) {
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer ws.CloseNow()
		_ = ws.Write(r.Context(), websocket.MessageText, []byte(goodWelcome))
		<-release // no reads or pong, but the TCP connection stays open
	}))
	defer server.Close()
	defer close(release)
	conn, err := Dial(context.Background(), Config{Endpoint: "ws" + strings.TrimPrefix(server.URL, "http"), Token: testJWT, Room: "room-1", SelfID: "host-1"})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if conn.checkHeartbeat(50 * time.Millisecond) {
		t.Fatal("silent socket passed heartbeat")
	}
	select {
	case <-conn.Done():
	default:
		t.Fatal("signaling reconnect loop was not notified")
	}
}

func TestIdleHeartbeatResetsOnInboundTraffic(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		activity := make(chan struct{}, 1)
		var probes atomic.Int32
		go idleHeartbeat(t.Context(), activity, func(timeout time.Duration) bool {
			if timeout != 3*time.Second {
				t.Error("wrong response deadline")
			}
			return probes.Add(1) < 2
		})
		for range 5 {
			time.Sleep(4 * time.Second)
			activity <- struct{}{}
		}
		time.Sleep(4999 * time.Millisecond)
		if probes.Load() != 0 {
			t.Fatal("ping sent on an active socket")
		}
		time.Sleep(time.Millisecond)
		synctest.Wait()
		if probes.Load() != 1 {
			t.Fatal("missing idle ping")
		}
		time.Sleep(10 * time.Second)
		if probes.Load() != 2 {
			t.Fatal("failed heartbeat did not stop the loop")
		}
	})
}

func TestLateCandidateErrorDoesNotDisconnectOtherPhones(t *testing.T) {
	f := newFakeServer(t, goodWelcome)
	c, err := Dial(t.Context(), Config{Endpoint: f.endpoint(), Token: testJWT, Room: "room-1", SelfID: "host-1"})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	<-f.received
	if err := c.Send("phone-1", map[string]any{"kind": "ice", "candidate": nil}); err != nil {
		t.Fatal(err)
	}
	<-f.received
	f.push <- `{"type":"error","code":"peer_not_found"}`
	f.push <- `{"type":"direct","from":"phone-2","data":{"kind":"offer","sdp":"x"}}`
	select {
	case e := <-c.Events():
		if e.Kind != EventDirect || e.PeerID != "phone-2" {
			t.Fatal("second phone's offer was dropped")
		}
	case <-time.After(time.Second):
		t.Fatal("second phone did not reach the host")
	}
	f.push <- `{"type":"error","requestId":"subscribe-1","code":"channel_not_authorized"}`
	select {
	case <-c.Done():
		if c.Err() == nil {
			t.Fatal("subscription rejection must fail")
		}
	case <-time.After(time.Second):
		t.Fatal("subscription rejection ignored")
	}
}

func TestConcurrentShutdownJoinsSocketWorkers(t *testing.T) {
	f := newFakeServer(t, goodWelcome)
	for range 10 {
		ctx, cancel := context.WithCancel(t.Context())
		c, err := Dial(ctx, Config{Endpoint: f.endpoint(), Token: testJWT, Room: "room-1", SelfID: "host-1"})
		if err != nil {
			cancel()
			t.Fatal(err)
		}
		<-f.received
		var wg sync.WaitGroup
		wg.Go(cancel)
		wg.Go(c.Close)
		wg.Go(c.Close)
		wg.Wait()
		select {
		case _, ok := <-c.Events():
			if ok {
				t.Fatal("unexpected event after close")
			}
		default:
			t.Fatal("read loop outlived Close")
		}
	}
}

func TestReconnectAnswerSentWhileHeartbeatOutstanding(t *testing.T) {
	ping := make(chan struct{}, 1)
	f := newFakeServerWithOptions(t, goodWelcome, &websocket.AcceptOptions{
		OnPingReceived: func(context.Context, []byte) bool {
			ping <- struct{}{}
			return false
		},
	})
	conn, err := Dial(context.Background(), Config{Endpoint: f.endpoint(), Token: testJWT, Room: "room-1", SelfID: "host-1"})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	select {
	case <-ping:
	case <-time.After(8 * time.Second):
		t.Fatal("no heartbeat")
	}
	if err := conn.Send("phone-1", map[string]string{"kind": "answer"}); err != nil {
		t.Fatal(err)
	}
	timeout := time.After(time.Second)
	for {
		select {
		case frame := <-f.received:
			if frame["type"] == "send" {
				return
			}
		case <-timeout:
			t.Fatal("answer blocked behind outstanding heartbeat")
		}
	}
}

func TestDialClampsHugeExpiresAtWithoutOverflow(t *testing.T) {
	huge := `{"type":"welcome","peerId":"host-1","serverTime":1000,"expiresAt":9223372036854770000,"maxMessageSize":65536,` +
		`"metadata":{"iceServers":[{"urls":["stun:stun.example:3478"]}]}}`
	f := newFakeServer(t, huge)
	c, err := Dial(context.Background(), Config{Endpoint: f.endpoint(), Token: testJWT, Room: "room-1", SelfID: "host-1"})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if c.TTL() != maxTTL {
		t.Fatalf("TTL = %v, want %v", c.TTL(), maxTTL)
	}
}
