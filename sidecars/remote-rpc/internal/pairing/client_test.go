package pairing

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

func TestNewURLValidation(t *testing.T) {
	bad := []string{
		"",
		"http://remote-api.ems.church",
		"ftp://remote-api.ems.church",
		"https://user:pass@remote-api.ems.church",
		"not-a-url",
	}
	for _, raw := range bad {
		if _, err := New(raw, nil); err == nil {
			t.Fatalf("expected New(%q) to fail", raw)
		}
	}

	good := []string{
		"https://remote-api.ems.church",
		"http://127.0.0.1:8787",
		"http://localhost:8787",
		"http://[::1]:8787",
	}
	for _, raw := range good {
		if _, err := New(raw, nil); err != nil {
			t.Fatalf("expected New(%q) to succeed: %v", raw, err)
		}
	}
}

func TestClientLifecycleAndRedaction(t *testing.T) {
	const (
		sid        = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
		hostSecret = "super-secret-host-bearer-value"
		pairToken1 = "pair-token-one-secret"
		pairToken2 = "pair-token-two-secret"
		meteredJWT = "header.payload.signature-secret-jwt"
		deviceID   = "device_id_123456789012"
	)

	var seen []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r.Method+" "+r.URL.Path)
		w.Header().Set("Content-Type", "application/json")

		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/sessions":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"sessionId":        sid,
				"hostSecret":       hostSecret,
				"hostPeerId":       "h-host1",
				"room":             "ems/" + sid,
				"pairingToken":     pairToken1,
				"pairingExpiresAt": 1700000300000,
				"expiresAt":        1700001800000,
				"pairUrl":          "https://remote.ems.church/#pair=" + sid + "." + pairToken1,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/sessions/"+sid:
			requireBearer(t, r, hostSecret)
			if (len(seen) == 2 && r.URL.RawQuery != "") || (len(seen) == 3 && r.URL.RawQuery != "since=2") {
				t.Errorf("unexpected status query %q", r.URL.RawQuery)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"expiresAt": 1700001800000,
				"pairing":   map[string]any{"active": true, "expiresAt": 1700000300000},
				"devices": []map[string]any{{
					"deviceId":         deviceID,
					"peerId":           "d-" + deviceID,
					"name":             "Pastor Phone",
					"status":           "pending",
					"createdAt":        1700000001000,
					"pendingExpiresAt": 1700000121000,
				}},
				"revision": 2,
				"longPoll": true,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/sessions/"+sid+"/pairing-token":
			requireBearer(t, r, hostSecret)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"pairingToken":     pairToken2,
				"pairingExpiresAt": 1700000600000,
				"pairUrl":          "https://remote.ems.church/#pair=" + sid + "." + pairToken2,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/sessions/"+sid+"/devices/"+deviceID+"/approve":
			requireBearer(t, r, hostSecret)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"device": map[string]any{"deviceId": deviceID, "peerId": "d-" + deviceID, "name": "Pastor Phone", "status": "approved", "createdAt": 1700000001000, "pendingExpiresAt": 1700000121000},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/sessions/"+sid+"/devices/"+deviceID+"/reject":
			requireBearer(t, r, hostSecret)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"device": map[string]any{"deviceId": deviceID, "peerId": "d-" + deviceID, "name": "Pastor Phone", "status": "rejected", "createdAt": 1700000001000, "pendingExpiresAt": 1700000121000},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/sessions/"+sid+"/devices/"+deviceID+"/revoke":
			requireBearer(t, r, hostSecret)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"device": map[string]any{"deviceId": deviceID, "peerId": "d-" + deviceID, "name": "Pastor Phone", "status": "revoked", "createdAt": 1700000001000, "pendingExpiresAt": 1700000121000},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/sessions/"+sid+"/credentials":
			requireBearer(t, r, hostSecret)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"token":         meteredJWT,
				"expiresAt":     1700000300000,
				"room":          "ems/" + sid,
				"selfId":        "h-host1",
				"hostPeerId":    "h-host1",
				"role":          "host",
				"approvedPeers": []string{"d-" + deviceID},
			})
		case r.Method == http.MethodDelete && r.URL.Path == "/v1/sessions/"+sid:
			requireBearer(t, r, hostSecret)
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Fatalf("unexpected request %s %s", r.Method, r.URL.Path)
		}
	}))
	defer srv.Close()

	client, err := New(srv.URL, nil)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	ctx := context.Background()

	sess, err := client.CreateSession(ctx)
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	assertRedacted(t, fmt.Sprintf("%v %+v %#v", sess, sess, sess), hostSecret, pairToken1)
	assertRedacted(t, fmt.Sprintf("%v %+v %#v", *sess, *sess, *sess), hostSecret, pairToken1)
	assertRedacted(t, fmt.Sprintf("%v %+v %#v", sess.Pairing, sess.Pairing, sess.Pairing), pairToken1)

	st, err := client.Status(ctx, sess)
	if err != nil || !st.PairingActive || len(st.Devices) != 1 || st.Revision != 2 || !st.LongPoll {
		t.Fatalf("Status: %+v, err=%v", st, err)
	}
	if _, err := client.WaitStatus(ctx, sess, st.Revision); err != nil {
		t.Fatal(err)
	}

	rot, err := client.RotatePairing(ctx, sess)
	if err != nil || rot.Token != pairToken2 {
		t.Fatalf("RotatePairing: %+v, err=%v", rot, err)
	}
	assertRedacted(t, fmt.Sprintf("%v %+v %#v", rot, rot, rot), pairToken2)

	if d, err := client.Approve(ctx, sess, deviceID); err != nil || d.Status != "approved" {
		t.Fatalf("Approve: %+v, err=%v", d, err)
	}
	if d, err := client.Reject(ctx, sess, deviceID); err != nil || d.Status != "rejected" {
		t.Fatalf("Reject: %+v, err=%v", d, err)
	}
	if d, err := client.Revoke(ctx, sess, deviceID); err != nil || d.Status != "revoked" {
		t.Fatalf("Revoke: %+v, err=%v", d, err)
	}

	creds, err := client.HostCredentials(ctx, sess)
	if err != nil || creds.Token != meteredJWT || len(creds.ApprovedPeers) != 1 {
		t.Fatalf("HostCredentials: %+v, err=%v", creds, err)
	}
	assertRedacted(t, fmt.Sprintf("%v %+v %#v", creds, creds, creds), meteredJWT)

	if err := client.Close(ctx, sess); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if len(seen) != 9 {
		t.Fatalf("expected 9 calls, got %d: %v", len(seen), seen)
	}
}

func TestClientErrorMappingOversizeAndRedirect(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/rate/v1/sessions":
			w.Header().Set("Retry-After", "60")
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(`{"error":"rate_limited"}`))
		case "/huge/v1/sessions":
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(strings.Repeat("a", maxResponseBytes+10)))
		case "/redir/v1/sessions":
			http.Redirect(w, r, "/other", http.StatusFound)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	ctx := context.Background()

	rateClient, _ := New(srv.URL+"/rate", nil)
	_, err := rateClient.CreateSession(ctx)
	var apiErr *APIError
	if !errors.As(err, &apiErr) || apiErr.Status != 429 || apiErr.Code != "rate_limited" || apiErr.RetryAfter != 60*time.Second {
		t.Fatalf("expected 429 APIError with RetryAfter, got %v", err)
	}

	hugeClient, _ := New(srv.URL+"/huge", nil)
	if _, err := hugeClient.CreateSession(ctx); err == nil {
		t.Fatalf("expected oversize body error")
	}

	redirClient, _ := New(srv.URL+"/redir", nil)
	if _, err := redirClient.CreateSession(ctx); err == nil {
		t.Fatalf("expected redirect rejection error")
	}
}

func requireBearer(t *testing.T, r *http.Request, expected string) {
	t.Helper()
	if got := r.Header.Get("Authorization"); got != "Bearer "+expected {
		t.Fatalf("expected Bearer auth, got %q", got)
	}
}

func assertRedacted(t *testing.T, formatted string, secrets ...string) {
	t.Helper()
	for _, s := range secrets {
		if strings.Contains(formatted, s) {
			t.Fatalf("formatted output leaked secret: %s", formatted)
		}
	}
}

func TestHungFirstAttemptIsRetriedOnAFreshConnection(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			<-r.Context().Done() // a dead pooled connection never answers
			return
		}
		_, _ = w.Write([]byte(`{"pairingToken":"t","pairingExpiresAt":1,"pairUrl":"https://x/#pair=a.b"}`))
	}))
	defer srv.Close()
	c, err := New(srv.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	c.attemptTimeout = 100 * time.Millisecond
	start := time.Now()
	info, err := c.RotatePairing(context.Background(), &HostSession{SessionID: "s", secret: "h"})
	if err != nil || info.URL == "" {
		t.Fatalf("rotate: %+v %v", info, err)
	}
	if time.Since(start) > 3*time.Second {
		t.Fatalf("retry took too long: %v", time.Since(start))
	}
}

type stalledTransport struct{ calls int }

func (tr *stalledTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	tr.calls++
	<-r.Context().Done()
	return nil, r.Context().Err()
}

func TestCredentialRetryAlsoHasADeadline(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		tr := &stalledTransport{}
		c, err := New("https://example.test", &http.Client{Transport: tr, Timeout: defaultTimeout})
		if err != nil {
			t.Fatal(err)
		}
		start := time.Now()
		_, err = c.HostCredentials(t.Context(), &HostSession{SessionID: "s", secret: "test"})
		if !errors.Is(err, context.DeadlineExceeded) || tr.calls != 2 || time.Since(start) != 2*c.attemptTimeout {
			t.Fatalf("stalled request: %d attempts in %v, error %v", tr.calls, time.Since(start), err)
		}
	})
}

func TestSessionCreationIsNotRetried(t *testing.T) {
	var calls int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		time.Sleep(200 * time.Millisecond)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer srv.Close()
	c, _ := New(srv.URL, nil)
	c.attemptTimeout = 50 * time.Millisecond
	if _, err := c.CreateSession(context.Background()); err == nil {
		t.Fatal("expected an error")
	}
	if calls != 1 {
		t.Fatalf("creating a session must not be repeated: %d calls", calls)
	}
}

func TestConcurrentRotationsReturnIndependentResults(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"pairingToken":"rotated"}`))
	}))
	defer srv.Close()
	client, err := New(srv.URL, srv.Client())
	if err != nil {
		t.Fatal(err)
	}
	sess := &HostSession{SessionID: "session", secret: "test-host-secret", Pairing: PairingInfo{Token: "initial"}}
	errs := make(chan error, 12)
	for i := 0; i < cap(errs); i++ {
		go func() {
			result, err := client.RotatePairing(context.Background(), sess)
			if err == nil && result.Token != "rotated" {
				err = fmt.Errorf("missing rotated token")
			}
			errs <- err
		}()
	}
	for i := 0; i < cap(errs); i++ {
		if err := <-errs; err != nil {
			t.Fatal(err)
		}
	}
	if sess.Pairing.Token != "initial" {
		t.Fatal("rotation mutated shared session")
	}
}

func TestTransportConfiguresHTTP2HealthChecks(t *testing.T) {
	tr := newTransport()
	if !tr.ForceAttemptHTTP2 || tr.HTTP2 == nil {
		t.Fatalf("expected HTTP2 config on transport: %+v", tr.HTTP2)
	}
	if tr.HTTP2.SendPingTimeout <= 0 || tr.HTTP2.PingTimeout <= 0 || tr.HTTP2.WriteByteTimeout <= 0 {
		t.Fatalf("expected positive HTTP/2 health-check timeouts, got %+v", tr.HTTP2)
	}
}

func TestDeadHTTP2ConnectionWithInflightStreamRecovers(t *testing.T) {
	inflightStarted := make(chan struct{})
	stopTest := make(chan struct{})
	var startedOnce sync.Once
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/sessions/s":
			_, _ = w.Write([]byte(`{"expiresAt":1700001800000,"pairing":{"active":false},"devices":[],"revision":1}`))
		case "/v1/sessions/s/credentials":
			startedOnce.Do(func() { close(inflightStarted) })
			select {
			case <-r.Context().Done():
			case <-stopTest:
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	srv.EnableHTTP2 = true
	srv.StartTLS()
	defer srv.Close()

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}

	var blackhole atomic.Bool
	var accepted atomic.Int32
	var connsMu sync.Mutex
	var openConns []net.Conn
	track := func(c net.Conn) {
		connsMu.Lock()
		openConns = append(openConns, c)
		connsMu.Unlock()
	}

	targetAddr := srv.Listener.Addr().String()
	var proxyWG sync.WaitGroup
	defer proxyWG.Wait()
	defer func() {
		close(stopTest)
		_ = ln.Close()
		connsMu.Lock()
		for _, c := range openConns {
			_ = c.Close()
		}
		connsMu.Unlock()
	}()
	proxyWG.Add(1)
	go func() {
		defer proxyWG.Done()
		for {
			clientConn, err := ln.Accept()
			if err != nil {
				return
			}
			accepted.Add(1)
			track(clientConn)
			serverConn, err := net.Dial("tcp", targetAddr)
			if err != nil {
				_ = clientConn.Close()
				continue
			}
			track(serverConn)
			forward := func(dst, src net.Conn) {
				buf := make([]byte, 32*1024)
				for {
					n, err := src.Read(buf)
					if n > 0 && !blackhole.Load() {
						if _, werr := dst.Write(buf[:n]); werr != nil {
							return
						}
					}
					if err != nil {
						return
					}
				}
			}
			proxyWG.Add(1)
			go func() {
				defer proxyWG.Done()
				defer clientConn.Close()
				defer serverConn.Close()
				var wg sync.WaitGroup
				wg.Add(2)
				go func() { defer wg.Done(); forward(serverConn, clientConn) }()
				go func() { defer wg.Done(); forward(clientConn, serverConn) }()
				wg.Wait()
			}()
		}
	}()

	tr := srv.Client().Transport.(*http.Transport).Clone()
	tr.ForceAttemptHTTP2 = true
	tr.HTTP2 = &http.HTTP2Config{
		SendPingTimeout:  60 * time.Millisecond,
		PingTimeout:      60 * time.Millisecond,
		WriteByteTimeout: 150 * time.Millisecond,
	}
	c, err := New("https://"+ln.Addr().String(), &http.Client{Transport: tr, Timeout: 5 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	c.attemptTimeout = 100 * time.Millisecond
	sess := &HostSession{SessionID: "s", secret: "h"}

	if _, err := c.Status(context.Background(), sess); err != nil {
		t.Fatalf("initial status failed: %v", err)
	}

	credDone := make(chan error, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, err := c.HostCredentials(ctx, sess)
		credDone <- err
	}()
	<-inflightStarted

	// Drop all HTTP/2 frames silently while the credentials stream is active.
	// With HTTP/2 ping health checks, the dead connection must abort well before
	// the 5s request timeout and be evicted from the pool.
	start := time.Now()
	blackhole.Store(true)
	if err := <-credDone; err == nil {
		t.Fatal("expected stalled credentials call to fail")
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("dead HTTP/2 connection took too long to abort: %v", elapsed)
	}

	// Restore the network: the dead HTTP/2 ClientConn must have been closed so
	// Status dials a fresh connection instead of reusing the blackholed socket.
	blackhole.Store(false)
	if _, err := c.Status(context.Background(), sess); err != nil {
		t.Fatalf("expected Status to recover on a fresh HTTP/2 connection, got %v", err)
	}
	if accepted.Load() < 2 {
		t.Fatalf("expected a new TCP connection after HTTP/2 health check failure, got %d", accepted.Load())
	}
}
