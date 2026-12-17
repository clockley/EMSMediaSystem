package host

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"emsmediasystem/remote-rpc/internal/pairing"
)

type renewalAPI struct {
	*fakeAPI
	attempts atomic.Int32
	reply    chan error
}

func (a *renewalAPI) RotatePairing(ctx context.Context, sess *pairing.HostSession) (pairing.PairingInfo, error) {
	a.attempts.Add(1)
	select {
	case <-ctx.Done():
		return pairing.PairingInfo{}, ctx.Err()
	case err := <-a.reply:
		if err != nil {
			return pairing.PairingInfo{}, err
		}
		return a.fakeAPI.RotatePairing(ctx, sess)
	}
}

func TestPairingRenewal(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newRig(t)
		api := &renewalAPI{fakeAPI: r.api, reply: make(chan error)}
		r.svc.cfg.NewAPI = func(string) (PairingAPI, error) { return api, nil }
		r.svc.cfg.PollIdle = time.Hour
		r.svc.cfg.PollActive = time.Hour
		initial, err := r.svc.Start(t.Context(), "")
		if err != nil {
			t.Fatal(err)
		}

		type response struct {
			result PairingResult
			err    error
		}
		manual := func(expiry int64) <-chan response {
			done := make(chan response, 1)
			go func() {
				result, err := r.svc.createPairing(t.Context(), expiry)
				done <- response{result, err}
			}()
			synctest.Wait()
			return done
		}
		time.Sleep(4 * time.Minute)
		first := manual(initial.PairingExpiresAt)
		time.Sleep(time.Minute)
		synctest.Wait()
		if api.attempts.Load() != 1 || r.main.count("remote.pairingChanged") != 1 {
			t.Fatal("expiry should clear the link and share the pending manual rotation")
		}
		api.reply <- errors.New("offline")
		if (<-first).err == nil {
			t.Fatal("manual caller should receive the failed rotation")
		}
		time.Sleep(9 * time.Second)
		synctest.Wait()
		if api.attempts.Load() != 1 {
			t.Fatal("retried before the backoff elapsed")
		}
		time.Sleep(time.Second)
		second := manual(initial.PairingExpiresAt)
		if api.attempts.Load() != 2 {
			t.Fatal("expected manual caller to join the scheduled retry")
		}
		api.reply <- nil
		refreshed := <-second
		if refreshed.err != nil || refreshed.result.PairURL == "" || r.main.count("remote.pairingChanged") != 2 {
			t.Fatal("retry should return and publish the fresh link")
		}
		late, err := r.svc.createPairing(t.Context(), initial.PairingExpiresAt)
		if err != nil || late != refreshed.result || api.attempts.Load() != 2 {
			t.Fatal("an RPC for the old link must receive the completed renewal")
		}

		time.Sleep(time.Until(time.UnixMilli(late.PairingExpiresAt)))
		pending := manual(late.PairingExpiresAt)
		if api.attempts.Load() != 3 {
			t.Fatal("renewal should use the updated expiry")
		}
		if err := r.svc.Stop(t.Context()); err != nil {
			t.Fatal(err)
		}
		if (<-pending).err == nil {
			t.Fatal("stop must cancel the rotation")
		}
		time.Sleep(6 * time.Minute)
		if api.attempts.Load() != 3 || r.main.count("remote.pairingChanged") != 3 {
			t.Fatal("renewal continued after stop")
		}
	})
}

func TestConsumedLinkClearsBeforeExpiryAndIgnoresOlderPoll(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newRig(t)
		api := &renewalAPI{fakeAPI: r.api, reply: make(chan error)}
		r.svc.cfg.NewAPI = func(string) (PairingAPI, error) { return api, nil }
		r.svc.cfg.PollIdle, r.svc.cfg.PollActive = time.Hour, time.Hour
		initial, err := r.svc.Start(t.Context(), "")
		if err != nil {
			t.Fatal(err)
		}
		defer r.svc.Stop(t.Context())
		synctest.Wait()
		// An already used QR and an unchanged roster are independent.
		api.mu.Lock()
		api.pairing = false
		api.mu.Unlock()
		r.svc.pokePoll()
		synctest.Wait()
		if api.attempts.Load() != 1 || r.main.count("remote.pairingChanged") != 1 ||
			r.svc.renewal.current.URL != "" {
			t.Fatal("inactive link stayed visible until the original deadline")
		}
		api.reply <- errors.New("offline")
		synctest.Wait()
		r.svc.pokePoll()
		time.Sleep(9 * time.Second)
		synctest.Wait()
		if api.attempts.Load() != 1 {
			t.Fatal("poll bypassed the rotation retry delay")
		}
		time.Sleep(time.Second)
		synctest.Wait()
		if api.attempts.Load() != 2 {
			t.Fatal("missing retry for an invalidated link with time remaining")
		}
		api.reply <- nil
		synctest.Wait()
		// A response captured before the timer or operator replaced the code
		// cannot immediately revoke the new link.
		r.svc.applyStatus(pairing.SessionStatus{PairingActive: false}, 0, initial.PairURL)
		synctest.Wait()
		if url := r.svc.renewal.current.URL; url == "" || url == initial.PairURL ||
			api.attempts.Load() != 2 || r.main.count("remote.pairingChanged") != 2 {
			t.Fatal("old poll overwrote the new QR")
		}
	})
}

func TestPairingExpiryDuringSleepClearsBeforeNetworkRecovers(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newRig(t)
		api := &renewalAPI{fakeAPI: r.api, reply: make(chan error)}
		r.svc.cfg.NewAPI = func(string) (PairingAPI, error) { return api, nil }
		var offset atomic.Int64
		r.svc.cfg.Now = func() time.Time { return time.Now().Add(time.Duration(offset.Load())) }
		if _, err := r.svc.Start(t.Context(), ""); err != nil {
			t.Fatal(err)
		}
		defer r.svc.Stop(t.Context())
		synctest.Wait()
		api.mu.Lock()
		api.statusErr = errors.New("offline")
		api.mu.Unlock()
		// Wall time passed during sleep while the monotonic timer stood still.
		offset.Store(int64(6 * time.Minute))
		r.svc.pokePoll()
		synctest.Wait()
		if api.attempts.Load() != 1 || r.main.count("remote.pairingChanged") != 1 || r.svc.renewal.current.URL != "" {
			t.Fatal("expired code survived wake while status was unavailable")
		}
	})
}
