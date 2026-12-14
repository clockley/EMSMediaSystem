package pairing

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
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
	if err != nil || !st.PairingActive || len(st.Devices) != 1 || st.Revision != 2 {
		t.Fatalf("Status: %+v, err=%v", st, err)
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
	if len(seen) != 8 {
		t.Fatalf("expected 8 calls, got %d: %v", len(seen), seen)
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
	var calls int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if calls == 1 {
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
