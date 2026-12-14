package host

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"emsmediasystem/remote-rpc/internal/pairing"
	"github.com/zalando/go-keyring"
)

// Use the real pairing client to create a session with a private host credential.
type resumeAPI struct {
	*fakeAPI
	client *pairing.Client
}

func (a resumeAPI) CreateSession(ctx context.Context) (*pairing.HostSession, error) {
	return a.client.CreateSession(ctx)
}

func TestResumeValidatesServerAndRestoresBlocksBeforeSignaling(t *testing.T) {
	keyring.MockInit()
	t.Cleanup(keyring.MockRestore)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"sessionId":"test","hostPeerId":"host","hostSecret":"test-only","room":"room","pairUrl":"https://example.test/#pair=start"}`)
	}))
	defer server.Close()
	client, err := pairing.New(server.URL, server.Client())
	if err != nil {
		t.Fatal(err)
	}
	r := newRig(t)
	r.svc.cfg.ResumeDirectory = t.TempDir()
	r.svc.cfg.NewAPI = func(string) (PairingAPI, error) { return resumeAPI{r.api, client}, nil }
	r.api.addDevice(pairing.Device{DeviceID: "dev", PeerID: "phone", Status: "approved"})
	ctx := context.Background()
	start := func() StartResult {
		t.Helper()
		result, err := r.svc.start(ctx, server.URL, "profile-slot")
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	if result := start(); result.Resumed || !result.Remembered {
		t.Fatal("fresh session must be remembered")
	}
	eventually(t, "device polled", func() bool { return len(r.svc.Devices()) == 1 })
	r.api.mu.Lock()
	r.api.revokeErr = errors.New("offline")
	r.api.mu.Unlock()
	if err := r.svc.Revoke(ctx, "dev"); err != nil {
		t.Fatal(err)
	}
	if err := r.svc.Shutdown(ctx); err != nil {
		t.Fatal(err)
	}
	r.api.mu.Lock()
	r.api.statusErr = errors.New("offline")
	r.api.mu.Unlock()
	if _, err := r.svc.start(ctx, server.URL, "profile-slot"); err == nil {
		t.Fatal("restored without checking server status")
	}
	r.api.mu.Lock()
	r.api.statusErr = nil
	r.api.mu.Unlock()
	if result := start(); !result.Resumed || len(result.Devices) != 1 || result.Devices[0].Status != "revoking" {
		t.Fatal("unconfirmed block was not restored")
	}
	if _, ok := r.svc.approvedPeer("phone"); ok {
		t.Fatal("blocked device approved after restart")
	}
	if err := r.svc.Stop(ctx); err != nil {
		t.Fatal(err)
	}
	if result := start(); result.Resumed {
		t.Fatal("explicit stop allowed resume")
	}
}
