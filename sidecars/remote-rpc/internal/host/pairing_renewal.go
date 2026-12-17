package host

import (
	"context"
	"time"

	"emsmediasystem/remote-rpc/internal/pairing"
	"emsmediasystem/remote-rpc/internal/rpc"
)

// One renewal schedule per running session. Service.mu protects its mutable fields.
type pairingRenewal struct {
	ctx           context.Context
	api           PairingAPI
	session       *pairing.HostSession
	current       pairing.PairingInfo
	retryAt       time.Time
	notifyPending bool
	wake          chan struct{}
	pending       *pairingRotation
}

type pairingRotation struct {
	done   chan struct{}
	result PairingResult
	err    error
}

func pairingResult(info pairing.PairingInfo) PairingResult {
	return PairingResult{PairURL: info.URL, PairingExpiresAt: info.ExpiresAt.UnixMilli()}
}

// Keep the previous expiry so a concurrent New link request can join this
// renewal. Stop exposing the QR immediately, even while rotation is offline.
func (s *Service) invalidatePairingLocked(r *pairingRenewal) {
	if r.current.URL == "" {
		return
	}
	r.current.URL, r.current.Token = "", ""
	r.notifyPending = s.cfg.Main.Notify("remote.pairingChanged", pairingResult(r.current)) != nil
	select {
	case r.wake <- struct{}{}:
	default:
	}
}

// CreatePairing requests a fresh link for the running session.
func (s *Service) CreatePairing(ctx context.Context) (PairingResult, error) {
	return s.createPairing(ctx, 0)
}

func (s *Service) createPairing(ctx context.Context, observedExpiry int64) (PairingResult, error) {
	s.mu.Lock()
	r := s.renewal
	if r == nil {
		s.mu.Unlock()
		return PairingResult{}, errNotRunning
	}
	// The timer may already have replaced the link shown when the operator clicked.
	if observedExpiry != 0 && r.current.ExpiresAt.UnixMilli() != observedExpiry && r.current.URL != "" && r.current.ExpiresAt.After(s.cfg.Now()) {
		result := pairingResult(r.current)
		s.mu.Unlock()
		return result, nil
	}
	call := s.rotatePairingLocked(r)
	s.mu.Unlock()
	select {
	case <-ctx.Done():
		return PairingResult{}, ctx.Err()
	case <-call.done:
		return call.result, call.err
	}
}

func (s *Service) rotatePairingLocked(r *pairingRenewal) *pairingRotation {
	if r.pending != nil {
		return r.pending
	}
	call := &pairingRotation{done: make(chan struct{})}
	r.pending = call
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		info, err := r.api.RotatePairing(r.ctx, r.session)
		s.mu.Lock()
		defer s.mu.Unlock()
		defer close(call.done)
		r.pending = nil
		now := s.cfg.Now()
		switch {
		case s.renewal != r:
			call.err = errNotRunning
			return
		case err != nil:
			call.err = rpc.NewError(rpc.CodeRejected, "could not create a pairing link: "+briefError(err))
		case info.URL == "" || !info.ExpiresAt.After(now):
			call.err = rpc.NewError(rpc.CodeRejected, "the remote service returned an expired pairing link")
		default:
			r.current = info
			call.result = pairingResult(info)
			r.notifyPending = s.cfg.Main.Notify("remote.pairingChanged", call.result) != nil
		}
		r.retryAt = time.Time{}
		if call.err != nil && (r.current.URL == "" || !r.current.ExpiresAt.After(now)) {
			r.retryAt = now.Add(10 * time.Second)
		}
		select {
		case r.wake <- struct{}{}:
		default:
		}
	}()
	return call
}

func (s *Service) renewPairingLoop(r *pairingRenewal) {
	for {
		s.mu.Lock()
		if s.renewal != r {
			s.mu.Unlock()
			return
		}
		now := s.cfg.Now()
		next := r.current.ExpiresAt
		if r.current.URL == "" || !next.After(now) {
			s.invalidatePairingLocked(r)
			next = r.retryAt
			if !next.After(now) {
				s.rotatePairingLocked(r)
				next = time.Time{} // rotation completion wakes the loop
			}
		}
		if r.notifyPending {
			r.notifyPending = s.cfg.Main.Notify("remote.pairingChanged", pairingResult(r.current)) != nil
			if retry := now.Add(time.Second); r.notifyPending && (next.IsZero() || retry.Before(next)) {
				next = retry
			}
		}
		s.mu.Unlock()

		var timer <-chan time.Time
		if !next.IsZero() {
			timer = time.After(next.Sub(s.cfg.Now()))
		}
		select {
		case <-r.ctx.Done():
			return
		case <-r.wake:
		case <-timer:
		}
	}
}
