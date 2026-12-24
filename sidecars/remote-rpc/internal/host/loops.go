package host

import (
	"context"
	"encoding/json"
	"errors"
	"sort"
	"time"

	"emsmediasystem/remote-rpc/internal/pairing"
	"emsmediasystem/remote-rpc/internal/peer"
	"emsmediasystem/remote-rpc/internal/protocol"
	"emsmediasystem/remote-rpc/internal/rpc"
	"emsmediasystem/remote-rpc/internal/signaling"
)

type bucket struct {
	tokens, max, perSecond float64
	last                   time.Time
}

func newBucket(max, perSecond float64, now time.Time) *bucket {
	return &bucket{tokens: max, max: max, perSecond: perSecond, last: now}
}

func (b *bucket) allow(now time.Time) bool {
	if elapsed := now.Sub(b.last).Seconds(); elapsed > 0 {
		b.tokens = min(b.max, b.tokens+elapsed*b.perSecond)
		b.last = now
	}
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}

// pollLoop reconciles the Worker's device list with confirmed approvals
// and local revocations.
func (s *Service) pollLoop(ctx context.Context) {
	timer := time.NewTimer(0)
	defer timer.Stop()
	failures := 0
	degraded := false
	since := 0
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		case <-s.kickChan():
			since = 0
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
		}
		s.mu.Lock()
		if !s.running {
			s.mu.Unlock()
			return
		}
		sess, api, epoch := s.sess, s.api, s.approvalEpoch
		r := s.renewal
		// A sleeping computer can miss the wall-clock expiry even though
		// the timer still has time left. Check before any network wait.
		if !r.current.ExpiresAt.After(s.cfg.Now()) {
			s.invalidatePairingLocked(r)
		}
		observedLink := r.current.URL
		var st pairing.SessionStatus
		var err error
		// A manual refresh can race a timer firing above.
		select {
		case <-s.kick:
			since = 0
		default:
		}
		if since > 0 {
			waitCtx, cancel := context.WithCancel(ctx)
			s.cancelWait = cancel
			s.mu.Unlock()
			st, err = api.WaitStatus(waitCtx, sess, since)
			s.mu.Lock()
			s.cancelWait = nil
			s.mu.Unlock()
			interrupted := waitCtx.Err() != nil
			cancel()
			if interrupted {
				since = 0
				timer.Reset(0)
				continue
			}
		} else {
			s.mu.Unlock()
			st, err = api.Status(ctx, sess)
		}
		since = 0
		interval := s.cfg.PollIdle
		switch {
		case err == nil:
			failures = 0
			if degraded {
				s.mu.Lock()
				warning := s.storageWarning
				s.mu.Unlock()
				params := map[string]any{"state": "running"}
				if warning != "" {
					params = map[string]any{"state": "degraded", "message": warning}
				}
				if s.cfg.Main.Notify("remote.statusChanged", params) == nil {
					degraded = false
				}
			}
			if st.LongPoll && st.Revision > 0 {
				since, interval = st.Revision, 0
			} else if observedLink != "" || st.PairingActive || hasPending(st) {
				interval = s.cfg.PollActive
			}
			s.resumeStore.Contact(s.cfg.Now())
			if !s.applyStatus(st, epoch, observedLink) {
				since = 0
				timer.Reset(0) // an approval overtook this poll
				continue
			}
			for _, d := range st.Devices {
				s.mu.Lock()
				blocked := s.revoked[d.PeerID]
				s.mu.Unlock()
				if blocked && (d.Status == "approved" || d.Status == "pending") {
					if _, err := api.Revoke(ctx, sess, d.DeviceID); err != nil && ctx.Err() == nil {
						s.logf("host: revocation awaiting confirmation: %s", briefError(err))
					}
				}
			}
		case ctx.Err() != nil:
			return
		case sessionGone(err):
			s.cfg.Main.Notify("remote.statusChanged", map[string]any{"state": "error", "message": "The remote session ended. Turn remote access on again."})
			go func() {
				c, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				defer cancel()
				_ = s.stopSession(c, sess, false)
			}()
			return
		default:
			failures++
			if failures >= 3 && !degraded {
				if s.cfg.Main.Notify("remote.statusChanged", map[string]any{"state": "degraded", "message": "Cannot reach the remote service. Retrying."}) == nil {
					degraded = true
				}
			}
			interval = min(30*time.Second, s.cfg.PollIdle*time.Duration(min(failures, 6)))
		}
		timer.Reset(interval)
	}
}

func (s *Service) kickChan() <-chan struct{} {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.kick
}

func hasPending(st pairing.SessionStatus) bool {
	for _, d := range st.Devices {
		if d.Status == "pending" {
			return true
		}
	}
	return false
}

func sessionGone(err error) bool {
	var api *pairing.APIError
	return errors.As(err, &api) && (api.Status == 401 || api.Status == 403 || api.Status == 404 || api.Status == 410)
}

func (s *Service) applyStatus(st pairing.SessionStatus, epoch uint64, observedLink string) bool {
	type pendingNote struct {
		id, name string
		expires  int64
	}
	var notes []pendingNote
	var closing []*livePeer

	s.mu.Lock()
	if !s.running || epoch != s.approvalEpoch {
		s.mu.Unlock()
		return false
	}
	// The Worker can consume a single-use link or expire it before our
	// local clock. A poll begun before a rotation cannot invalidate its result.
	r := s.renewal
	if observedLink != "" && observedLink == r.current.URL &&
		(!st.PairingActive || (!st.PairingExpiresAt.IsZero() && !st.PairingExpiresAt.Equal(r.current.ExpiresAt))) {
		s.invalidatePairingLocked(r)
	}
	next := make(map[string]pairing.Device, len(st.Devices))
	for _, d := range st.Devices {
		next[d.DeviceID] = d
		if d.Status == "pending" && !s.revoked[d.PeerID] && !s.notified[d.DeviceID] {
			s.notified[d.DeviceID] = true
			notes = append(notes, pendingNote{d.DeviceID, protocol.SanitizeName(d.Name), d.PendingExpiresAt.UnixMilli()})
		}
	}
	for id := range s.notified {
		if next[id].Status != "pending" {
			delete(s.notified, id)
		}
	}
	for peerID, lp := range s.peers {
		d, present := next[lp.deviceID]
		if !present || d.Status != "approved" || d.PeerID != peerID || s.revoked[peerID] {
			delete(s.peers, peerID)
			closing = append(closing, lp)
		}
	}
	changed := !sameDevices(s.devices, next)
	s.devices = next
	// Queue notifications in mutation order. Transport cleanup can call back
	// into the service and must happen after unlocking.
	for _, lp := range closing {
		s.cfg.Main.Notify("remote.deviceDisconnected", map[string]any{"deviceId": lp.deviceID})
	}
	for _, n := range notes {
		s.cfg.Main.Notify("remote.pairingRequested", map[string]any{"deviceId": n.id, "name": n.name, "expiresAt": n.expires})
	}
	if changed || len(closing) > 0 {
		var pairingExpires int64 // zero when no pairing link is active
		if st.PairingActive && !st.PairingExpiresAt.IsZero() {
			pairingExpires = st.PairingExpiresAt.UnixMilli()
		}
		s.cfg.Main.Notify("remote.devicesChanged", map[string]any{
			"devices":          s.devicesLocked(),
			"pairingActive":    st.PairingActive,
			"pairingExpiresAt": pairingExpires,
		})
	}
	s.mu.Unlock()
	for _, lp := range closing {
		lp.cancelWork()
		lp.conn.Close()
	}
	s.wakeSignal()
	return true
}

func sameDevices(a, b map[string]pairing.Device) bool {
	if len(a) != len(b) {
		return false
	}
	for id, d := range a {
		o, ok := b[id]
		if !ok || o.Status != d.Status || o.Name != d.Name || o.PeerID != d.PeerID {
			return false
		}
	}
	return true
}

func (s *Service) wakeSignal() {
	select {
	case s.sigWakeChan() <- struct{}{}:
	default:
	}
}

func (s *Service) needsSignaling() bool {
	needed, _ := s.signalingWindow()
	return needed
}

// Bound warm-up even when the Worker becomes unreachable after pairing.
// Approved phones keep signaling open independently of pending deadlines.
func (s *Service) signalingWindow() (bool, time.Duration) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var until time.Time
	for _, d := range s.devices {
		if s.revoked[d.PeerID] {
			continue
		}
		if d.Status == "approved" || (d.Status == "pending" && d.PendingExpiresAt.IsZero()) {
			return true, 0
		}
		if d.Status == "pending" && d.PendingExpiresAt.After(until) {
			until = d.PendingExpiresAt
		}
	}
	remaining := until.Sub(s.cfg.Now())
	return remaining > 0, remaining
}

// approvedPeer returns the device bound to peerID if it is currently authorized.
func (s *Service) approvedPeer(peerID string) (pairing.Device, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.running || s.revoked[peerID] {
		return pairing.Device{}, false
	}
	for _, d := range s.devices {
		if d.PeerID == peerID && d.Status == "approved" {
			return d, true
		}
	}
	return pairing.Device{}, false
}

// Warm the host socket during approval. Only approved peers can negotiate.
// Established peer connections survive signaling reconnects.
func (s *Service) signalLoop(ctx context.Context) {
	backoff := s.cfg.Backoff
	var prepared *pairing.Credentials
	for ctx.Err() == nil {
		if !s.needsSignaling() {
			prepared = nil
			select {
			case <-ctx.Done():
				return
			case <-s.sigWakeChan():
				continue
			}
		}
		uptime, next := s.runSignaling(ctx, prepared)
		prepared = next
		if ctx.Err() != nil {
			return
		}
		if uptime > 10*time.Second || !s.needsSignaling() {
			backoff = s.cfg.Backoff
			continue // promptly replace a previously healthy signaling session
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
			backoff = min(backoff*2, 30*time.Second)
		}
	}
}

func (s *Service) runSignaling(ctx context.Context, creds *pairing.Credentials) (time.Duration, *pairing.Credentials) {
	sess, err := s.session()
	if err != nil {
		return 0, nil
	}
	api := s.apiv()
	if creds == nil {
		fresh, err := api.HostCredentials(ctx, sess)
		if err != nil || ctx.Err() != nil || !s.needsSignaling() {
			return 0, nil
		}
		creds = &fresh
	}
	conn, err := s.cfg.Dial(ctx, signaling.Config{Token: creds.Token, Room: creds.Room, SelfID: creds.SelfID})
	if err != nil {
		return 0, nil
	}
	connectedAt := s.cfg.Now()
	s.mu.Lock()
	if !s.running || ctx.Err() != nil {
		s.mu.Unlock()
		conn.Close()
		return 0, nil
	}
	s.sigConn = conn
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		if s.sigConn == conn {
			s.sigConn = nil
		}
		s.mu.Unlock()
		conn.Close()
	}()
	// Fetch the next short-lived token while this socket can still answer
	// offers. Never open two signaling sockets with the same host identity.
	const lead = 5 * time.Second
	var refresh <-chan time.Time
	if ttl := conn.TTL(); ttl > 30*time.Second {
		refresh = time.After(ttl - lead)
	}
	var ready <-chan pairing.Credentials
	var started time.Time
	// Only this socket's event loop owns these frames. Disconnect drops them.
	held := make(earlyOffers)
	var expiry <-chan time.Time
	checkWindow := func() bool {
		needed, remaining := s.signalingWindow()
		expiry = nil
		if remaining > 0 {
			expiry = time.After(remaining)
		}
		return needed
	}
	if !checkWindow() {
		return 0, nil
	}
serve:
	for {
		select {
		case <-ctx.Done():
			return 0, nil
		case <-conn.Done():
			break serve
		case <-refresh:
			refresh = nil
			started = s.cfg.Now()
			request, cancel := context.WithTimeout(ctx, lead)
			defer cancel()
			result := make(chan pairing.Credentials, 1)
			ready = result
			s.wg.Go(func() {
				defer cancel()
				fresh, err := api.HostCredentials(request, sess)
				if err == nil && request.Err() == nil {
					result <- fresh
				}
			})
		case <-expiry:
			if !checkWindow() {
				return 0, nil
			}
		case <-s.sigWakeChan():
			if !checkWindow() {
				return 0, nil
			}
			for id := range held {
				s.routeDirect(conn, held, signaling.Event{PeerID: id})
			}
		case ev, ok := <-conn.Events():
			if !ok {
				break serve
			}
			if ev.Kind == signaling.EventDirect {
				s.routeDirect(conn, held, ev)
			}
		}
	}
	now := s.cfg.Now()
	// A stalled refresh must never hold up reconnect. Discard a token
	// left over from an unexpectedly long suspension.
	select {
	case fresh := <-ready:
		if now.Sub(started) <= 2*lead && fresh.Token != "" && fresh.SelfID == creds.SelfID && fresh.Room == creds.Room {
			return now.Sub(connectedAt), &fresh
		}
	default:
	}
	return now.Sub(connectedAt), nil
}

type earlyOffer struct {
	attempt *approval
	frames  []signaling.Event
	size    int
}

type earlyOffers map[string]*earlyOffer

func (held earlyOffers) buffer(attempt *approval, ev signaling.Event) {
	if ev.Data == nil {
		return
	}
	var head struct {
		Kind string `json:"kind"`
	}
	if json.Unmarshal(ev.Data, &head) != nil {
		return
	}
	q := held[ev.PeerID]
	if head.Kind == "offer" {
		q = &earlyOffer{attempt: attempt}
		held[ev.PeerID] = q
	} else if head.Kind != "ice" || q == nil {
		return
	}
	// One offer plus at most 128 candidates, with a separate byte limit.
	if len(q.frames) < 129 && q.size+len(ev.Data) <= 128*1024 {
		q.frames = append(q.frames, ev)
		q.size += len(ev.Data)
	}
}

// The phone may get its credentials before the approval POST returns here.
// Hold one offer and its ICE without stalling other phones. A wake passes
// just a peer ID. Always drain older frames before a newly arrived one.
func (s *Service) routeDirect(conn SignalConn, held earlyOffers, ev signaling.Event) {
	id := ev.PeerID
	q := held[id]
	s.mu.Lock()
	attempt := s.approving[id]
	if q != nil && (q.attempt.confirmed || q.attempt == attempt) {
		attempt = q.attempt
	} else if q != nil {
		delete(held, id)
		q = nil
	}
	if attempt != nil {
		d := s.devices[attempt.deviceID]
		if !s.running || s.revoked[id] || d.PeerID != id || (d.Status != "pending" && d.Status != "approved") {
			s.mu.Unlock()
			delete(held, id)
			return
		}
		if d.Status == "pending" {
			s.mu.Unlock()
			held.buffer(attempt, ev)
			return
		}
	}
	s.mu.Unlock()
	if q != nil {
		delete(held, id)
		for _, frame := range q.frames {
			s.handleDirect(conn, frame)
		}
	}
	if ev.Data != nil {
		s.handleDirect(conn, ev)
	}
}

func (s *Service) handleDirect(conn SignalConn, ev signaling.Event) {
	select {
	case <-conn.Done():
		return
	default:
	}
	dev, ok := s.approvedPeer(ev.PeerID)
	if !ok {
		return // unknown, pending, revoked or expired peers are ignored silently
	}
	var head struct {
		Kind string `json:"kind"`
	}
	if json.Unmarshal(ev.Data, &head) != nil {
		return
	}
	if head.Kind == "offer" {
		s.acceptOffer(conn, ev, dev)
		return
	}
	s.mu.Lock()
	lp := s.peers[ev.PeerID]
	negotiating := lp != nil && lp.signaling == conn
	s.mu.Unlock()
	if !negotiating {
		return
	}
	if err := lp.conn.HandleSignal(ev.Data); err != nil {
		lp.conn.Close()
	}
}

func (s *Service) acceptOffer(conn SignalConn, ev signaling.Event, dev pairing.Device) {
	now := s.cfg.Now()
	s.mu.Lock()
	b := s.offers[ev.PeerID]
	if b == nil {
		b = newBucket(6, 0.1, now)
		s.offers[ev.PeerID] = b
	}
	allowed := b.allow(now)
	s.mu.Unlock()
	if !allowed {
		return
	}
	peerCtx, cancel := context.WithCancel(context.Background())
	lp := &livePeer{ctx: peerCtx, cancel: cancel, signaling: conn, peerID: ev.PeerID, deviceID: dev.DeviceID, name: protocol.SanitizeName(dev.Name),
		limiter: newBucket(20, 8, now), thumbs: newBucket(60, 30, now), queries: make(chan struct{}, 3),
		thumbQueries: make(chan struct{}, thumbnailMaxConcurrent),
		seen:         map[string]cached{}, ready: make(chan struct{})}
	s.logf("host: offer from device %s (%d ICE servers)", shortID(dev.DeviceID), len(conn.ICEServers()))
	pc, err := s.cfg.NewPeer(peer.Config{ICEServers: conn.ICEServers(), RelayOnly: s.cfg.RelayOnly, Logf: s.cfg.Logf, Cleanup: &s.wg}, peer.Handlers{
		SendSignal: func(data any) error {
			s.mu.Lock()
			socket := lp.signaling
			current := socket != nil && s.sigConn == socket && s.peers[lp.peerID] == lp
			s.mu.Unlock()
			if current {
				_ = socket.Send(lp.peerID, data) // best effort: trickle ICE may outlive signaling
			}
			return nil
		},
		OnOpen:    func() { s.onOpen(lp) },
		OnMessage: func(b []byte) { s.onMessage(lp, b) },
		OnClosed:  func(error) { s.peerClosed(lp) },
	})
	if err != nil {
		cancel()
		return
	}
	lp.conn = pc
	close(lp.ready)
	s.mu.Lock()
	old := s.peers[ev.PeerID]
	current := s.devices[dev.DeviceID]
	if !s.running || s.sigConn != conn || lp.ctx.Err() != nil || current.Status != "approved" || current.PeerID != ev.PeerID || s.revoked[ev.PeerID] {
		s.mu.Unlock()
		cancel()
		pc.Close()
		return
	}
	s.peers[ev.PeerID] = lp
	s.mu.Unlock()
	if old != nil {
		old.cancelWork()
		old.conn.Close() // its OnClosed sees it is no longer current
	}
	if err := pc.HandleSignal(ev.Data); err != nil {
		pc.Close()
	}
}

func (s *Service) logf(format string, args ...any) {
	if s.cfg.Logf != nil {
		s.cfg.Logf(format, args...)
	}
}

func shortID(id string) string {
	if len(id) > 6 {
		return id[:6]
	}
	return id
}

func (s *Service) onOpen(lp *livePeer) {
	s.logf("host: data channel open for device %s", shortID(lp.deviceID))
	s.mu.Lock()
	if s.peers[lp.peerID] != lp || lp.ctx.Err() != nil {
		s.mu.Unlock()
		return
	}
	// A long-running presentation can outlive many signaling sockets.
	// Drop the socket reference and ignore any remaining trickle ICE.
	lp.signaling = nil
	lp.mu.Lock()
	if lp.open {
		lp.mu.Unlock()
		s.mu.Unlock()
		return
	}
	lp.open = true
	lp.helloTimer = time.AfterFunc(s.cfg.HelloWait, func() {
		lp.mu.Lock()
		done := lp.helloed
		lp.mu.Unlock()
		if !done {
			lp.c().Close()
		}
	})
	lp.mu.Unlock()
	s.cfg.Main.Notify("remote.deviceConnected", map[string]any{"deviceId": lp.deviceID, "name": lp.name, "ready": lp.sentInitialState})
	s.mu.Unlock()
}

func (s *Service) peerClosed(lp *livePeer) {
	lp.cancelWork()
	s.mu.Lock()
	current := s.peers[lp.peerID] == lp
	if current {
		delete(s.peers, lp.peerID)
	}
	lp.mu.Lock()
	lp.open = false
	lp.mu.Unlock()
	// A replacement can fail before opening while main still shows the old connection.
	if current {
		s.cfg.Main.Notify("remote.deviceDisconnected", map[string]any{"deviceId": lp.deviceID})
	}
	s.mu.Unlock()
}

func (s *Service) send(lp *livePeer, b []byte) bool {
	if lp.ctx.Err() != nil {
		return false
	}
	if err := lp.c().SendText(b); err != nil {
		lp.c().Close()
		return false
	}
	return true
}

func (s *Service) onMessage(lp *livePeer, raw []byte) {
	s.mu.Lock()
	current := s.peers[lp.peerID] == lp
	s.mu.Unlock()
	if !current {
		return
	}
	now := s.cfg.Now()
	msg, parseErr := protocol.ParseClient(raw)
	// Thumbnail requests arrive in bursts as a phone scrolls, so they have their
	// own limiter. Being told to slow down is not a violation, but a phone that
	// ignores it for long enough is dropped.
	thumb := parseErr == nil && msg.Type == protocol.TypeThumbnailGet
	lp.mu.Lock()
	var allowed, tooMany bool
	if thumb {
		allowed = lp.thumbs.allow(now)
		if allowed {
			lp.thumbDenied = 0
		} else {
			lp.thumbDenied++
		}
		tooMany = lp.thumbDenied >= 100
	} else {
		allowed = lp.limiter.allow(now)
		if !allowed {
			lp.violations++
		}
		tooMany = lp.violations >= 5
	}
	lp.mu.Unlock()
	if tooMany {
		lp.c().Close()
		return
	}
	if !allowed {
		s.send(lp, protocol.Error(msg.RequestID, protocol.CodeRateLimited, "Too many requests. Slow down."))
		return
	}
	if parseErr != nil {
		lp.mu.Lock()
		lp.violations++
		lp.mu.Unlock()
		s.send(lp, protocol.Error("", protocol.CodeBadRequest, "Invalid message."))
		return
	}
	switch msg.Type {
	case protocol.TypePing:
		s.send(lp, protocol.Pong(msg.RequestID))
	case protocol.TypeHello:
		s.publication.Lock()
		defer s.publication.Unlock()
		lp.mu.Lock()
		lp.helloed = true
		if lp.helloTimer != nil {
			lp.helloTimer.Stop()
		}
		lp.mu.Unlock()
		if !s.send(lp, protocol.Hello(msg.RequestID)) || !s.sendCurrentLocked(lp, msg.SnapshotToken) {
			return
		}
		// Opening the transport alone does not deliver any live Scripture.
		// Publish readiness once, in order with disconnects and replacements.
		s.mu.Lock()
		if s.running && s.peers[lp.peerID] == lp && lp.ctx.Err() == nil && !lp.sentInitialState {
			lp.sentInitialState = true
			s.cfg.Main.Notify("remote.devicesChanged", map[string]any{"devices": s.devicesLocked()})
		}
		s.mu.Unlock()
	case protocol.TypeSelect, protocol.TypeDisplay, protocol.TypeStop, protocol.TypeThumbnailGet, protocol.TypeBible, protocol.TypeSlides:
		lp.mu.Lock()
		ready := lp.helloed
		lp.mu.Unlock()
		if !ready {
			s.send(lp, protocol.Error(msg.RequestID, protocol.CodeBadRequest, "Say hello first."))
			return
		}
		// Capture the purge epoch at admission, before the worker can be delayed.
		// Stop removes peers under this lock before waiting on the group.
		s.mu.Lock()
		if s.running && s.peers[lp.peerID] == lp && lp.ctx.Err() == nil {
			epoch := s.lookupEpoch
			s.wg.Go(func() {
				switch {
				case msg.Type == protocol.TypeThumbnailGet:
					s.runThumbnail(lp, msg)
				case msg.Type == protocol.TypeBible && protocol.IsBibleQuery(msg.Op),
					msg.Type == protocol.TypeSlides && protocol.IsSlidesQuery(msg.Op):
					s.runLookup(lp, msg, epoch)
				default:
					s.runAction(lp, msg)
				}
			})
		}
		s.mu.Unlock()
	}
}

// Caller holds publication through both messages.
func (s *Service) sendCurrentLocked(lp *livePeer, cachedToken string) bool {
	s.mu.Lock()
	st := s.state
	snapshot, token := s.snapshot, s.snapshotToken
	s.mu.Unlock()
	if cachedToken != "" && cachedToken == token {
		snapshot = protocol.SnapshotCurrent(token)
	} else if snapshot == nil {
		snapshot, _ = protocol.Snapshot(st.ScheduleRevision, st.Items)
	}
	return s.send(lp, snapshot) &&
		s.send(lp, protocol.State(st.StateRevision, st.ScheduleRevision, st.SelectedItemID, st.LiveItemID, st.Scripture, st.Slides))
}

// Keep slow renderer work outside publication. A purge either follows the
// entire answer on the ordered channel or invalidates it before the first part.
func (s *Service) runLookup(lp *livePeer, msg protocol.Client, epoch uint64) {
	if !s.acquireQuery(lp) {
		s.send(lp, protocol.Error(msg.RequestID, protocol.CodeBusy, "Busy. Try again."))
		return
	}
	defer s.releaseQuery(lp)
	ctx, cancel := context.WithTimeout(lp.ctx, s.cfg.ActionLimit)
	defer cancel()
	frames := s.lookupFrames(ctx, lp, msg)
	s.publication.Lock()
	defer s.publication.Unlock()
	s.mu.Lock()
	current := s.running && s.peers[lp.peerID] == lp && epoch == s.lookupEpoch
	s.mu.Unlock()
	if !current {
		return
	}
	for _, frame := range frames {
		s.send(lp, frame)
	}
}

func (s *Service) lookupFrames(ctx context.Context, lp *livePeer, msg protocol.Client) [][]byte {
	fail := func(code, text string) [][]byte {
		return [][]byte{protocol.Error(msg.RequestID, code, text)}
	}
	var resultType, op string
	var data json.RawMessage
	var err error
	if msg.Type == protocol.TypeBible {
		var res BibleQueryResult
		res, err = s.cfg.Main.BibleQuery(ctx, bibleRequest(lp, msg))
		resultType, op, data = protocol.TypeBibleResult, res.Op, res.Data
	} else {
		if msg.ItemID != "" {
			s.mu.Lock()
			found := false
			for _, item := range s.state.Items {
				if item.ID == msg.ItemID {
					found = true
					break
				}
			}
			s.mu.Unlock()
			if !found {
				return fail(protocol.CodeNotFound, "That item is no longer in the schedule.")
			}
		}
		var res SlidesQueryResult
		res, err = s.cfg.Main.SlidesQuery(ctx, SlidesRequest{DeviceID: lp.deviceID, Op: msg.Op, ItemID: msg.ItemID})
		resultType, op, data = protocol.TypeSlidesResult, res.Op, res.Data
	}
	if err != nil {
		return fail(mapActionError(err))
	}
	if msg.Op == op {
		if frames := protocol.LookupFrames(msg.RequestID, resultType, op, data); frames != nil {
			return frames
		}
	}
	return fail(protocol.CodeUnavailable, "EMS could not look that up.")
}

func (s *Service) acquireQuery(lp *livePeer) bool {
	select {
	case lp.queries <- struct{}{}:
		return true
	default:
		return false
	}
}

func (s *Service) releaseQuery(lp *livePeer) { <-lp.queries }

func bibleRequest(lp *livePeer, msg protocol.Client) BibleRequest {
	return BibleRequest{
		DeviceID: lp.deviceID, Op: msg.Op, Version: msg.Version, Book: msg.Book, Chapter: msg.Chapter,
		Verses: msg.Verses, Direction: msg.Direction, ItemID: msg.ItemID,
	}
}

func (s *Service) runAction(lp *livePeer, msg protocol.Client) {
	lp.mu.Lock()
	if c, ok := lp.seen[msg.RequestID]; ok {
		lp.mu.Unlock()
		s.send(lp, c.reply) // retried command: replay the answer, never re-execute
		return
	}
	if lp.inflight {
		lp.mu.Unlock()
		s.send(lp, protocol.Error(msg.RequestID, protocol.CodeBusy, "Another request is still running."))
		return
	}
	lp.inflight = true
	lp.mu.Unlock()
	reply, resync, cacheable := s.executeAction(lp, msg)
	lp.mu.Lock()
	lp.inflight = false
	if cacheable {
		lp.seen[msg.RequestID] = cached{reply}
		lp.seenOrder = append(lp.seenOrder, msg.RequestID)
		if len(lp.seenOrder) > 32 {
			delete(lp.seen, lp.seenOrder[0])
			lp.seenOrder = lp.seenOrder[1:]
		}
	}
	lp.mu.Unlock()
	s.send(lp, reply)
	if resync {
		s.publication.Lock()
		defer s.publication.Unlock()
		s.sendCurrentLocked(lp, "")
	}
}

// executeAction reports the reply, whether the phone needs a fresh snapshot, and
// whether the reply is deterministic enough to replay for a retried requestId.
func (s *Service) executeAction(lp *livePeer, msg protocol.Client) (reply []byte, resync, cacheable bool) {
	s.mu.Lock()
	st, have, running := s.state, s.haveState, s.running
	s.mu.Unlock()
	fail := func(code, text string) []byte { return protocol.Error(msg.RequestID, code, text) }
	if !running || !have {
		return fail(protocol.CodeUnavailable, "EMS is not ready yet."), false, false
	}
	if msg.Type == protocol.TypeBible {
		return s.executeBibleAction(lp, msg, st)
	}
	if msg.Type == protocol.TypeSlides {
		return s.executeSlidesAction(lp, msg, st)
	}
	if msg.ScheduleRevision != st.ScheduleRevision {
		return fail(protocol.CodeStaleSchedule, "The schedule changed. Review it and try again."), true, true
	}
	var item *protocol.Item
	for i := range st.Items {
		if st.Items[i].ID == msg.ItemID {
			item = &st.Items[i]
			break
		}
	}
	if item == nil {
		return fail(protocol.CodeNotFound, "That item is no longer in the schedule."), true, true
	}
	if (msg.Type == protocol.TypeDisplay || msg.Type == protocol.TypeStop) && !item.Displayable {
		return fail(protocol.CodeNotDisplay, "That item cannot be shown from the remote."), false, true
	}
	if msg.Type == protocol.TypeStop && st.LiveItemID != msg.ItemID {
		// Never stop whatever happens to be live now on the strength of an old view.
		return fail(protocol.CodeNotLive, "That item is not being shown."), false, false
	}
	ctx, cancel := context.WithTimeout(lp.ctx, s.cfg.ActionLimit)
	defer cancel()
	req := ItemRequest{DeviceID: lp.deviceID, ItemID: msg.ItemID, ScheduleRevision: msg.ScheduleRevision}
	var res ActionResult
	var err error
	switch msg.Type {
	case protocol.TypeDisplay:
		res, err = s.cfg.Main.Display(ctx, req)
	case protocol.TypeStop:
		res, err = s.cfg.Main.Stop(ctx, req)
	default:
		res, err = s.cfg.Main.Select(ctx, req)
	}
	if err != nil {
		code, text := mapActionError(err)
		deterministic := code == protocol.CodeStaleSchedule || code == protocol.CodeNotFound || code == protocol.CodeNotDisplay
		return fail(code, text), deterministic, deterministic
	}
	s.adoptResult(res)
	return protocol.Ack(msg.RequestID), false, true
}

// executeBibleAction runs one passage change: present, step or stop. Stepping and
// stopping name what the phone believes is on screen, and are refused when the
// screen has moved on.
func (s *Service) executeBibleAction(lp *livePeer, msg protocol.Client, st StateUpdate) (reply []byte, resync, cacheable bool) {
	fail := func(code, text string) []byte { return protocol.Error(msg.RequestID, code, text) }
	live := st.Scripture
	switch msg.Op {
	case protocol.BibleStep, protocol.BibleStop:
		if live == nil {
			return fail(protocol.CodeNotLive, "No scripture is being shown."), false, false
		}
		if msg.Op == protocol.BibleStop && live.Source != "bible" {
			return fail(protocol.CodeNotLive, "That scripture is part of the schedule."), false, false
		}
		if msg.Op == protocol.BibleStep && live.ItemID != msg.ItemID {
			return fail(protocol.CodeNotLive, "That is not the scripture being shown."), false, false
		}
	}
	ctx, cancel := context.WithTimeout(lp.ctx, s.cfg.ActionLimit)
	defer cancel()
	res, err := s.cfg.Main.BibleAct(ctx, bibleRequest(lp, msg))
	if err != nil {
		code, text := mapActionError(err)
		return fail(code, text), false, code == protocol.CodeNoMore
	}
	s.adoptResult(res)
	return protocol.Ack(msg.RequestID), false, true
}

// executeSlidesAction runs slide stepping or direct slide selection.
func (s *Service) executeSlidesAction(lp *livePeer, msg protocol.Client, st StateUpdate) (reply []byte, resync, cacheable bool) {
	fail := func(code, text string) []byte { return protocol.Error(msg.RequestID, code, text) }
	live := st.Slides
	req := SlidesRequest{DeviceID: lp.deviceID, Op: msg.Op, ItemID: msg.ItemID}
	switch msg.Op {
	case protocol.SlidesStep:
		if live == nil || live.ItemID != msg.ItemID {
			return fail(protocol.CodeNotLive, "That presentation is not being shown."), false, false
		}
		if !(msg.Direction > 0 && live.CanNext || msg.Direction < 0 && live.CanPrev) {
			return fail(protocol.CodeNoMore, "There is no slide in that direction."), false, true
		}
		req.Direction = msg.Direction
	case protocol.SlidesSelect:
		idx := msg.Index
		req.Index = &idx
		isLive := live != nil && live.ItemID == msg.ItemID
		if isLive {
			if msg.Index >= live.Count {
				return fail(protocol.CodeNoMore, "That slide does not exist."), false, true
			}
		} else {
			if msg.ItemID == "" {
				return fail(protocol.CodeNotLive, "That presentation is not being shown."), false, false
			}
			if !msg.HasScheduleRevision {
				return fail(protocol.CodeBadRequest, "That request was not understood."), false, true
			}
			if msg.ScheduleRevision != st.ScheduleRevision {
				return fail(protocol.CodeStaleSchedule, "The schedule changed. Review it and try again."), true, true
			}
			var item *protocol.Item
			for i := range st.Items {
				if st.Items[i].ID == msg.ItemID {
					item = &st.Items[i]
					break
				}
			}
			if item == nil {
				return fail(protocol.CodeNotFound, "That item is no longer in the schedule."), true, true
			}
			if !item.Displayable {
				return fail(protocol.CodeNotDisplay, "That item cannot be shown from the remote."), false, true
			}
			rev := msg.ScheduleRevision
			req.ScheduleRevision = &rev
		}
	}
	ctx, cancel := context.WithTimeout(lp.ctx, s.cfg.ActionLimit)
	defer cancel()
	res, err := s.cfg.Main.SlidesAct(ctx, req)
	if err != nil {
		code, text := mapActionError(err)
		deterministic := code == protocol.CodeNoMore || code == protocol.CodeStaleSchedule || code == protocol.CodeNotFound || code == protocol.CodeNotDisplay
		return fail(code, text), code == protocol.CodeStaleSchedule || code == protocol.CodeNotFound, deterministic
	}
	s.adoptResult(res)
	return protocol.Ack(msg.RequestID), false, true
}

// adoptResult applies state confirmed by main and fans it out to every phone.
func (s *Service) adoptResult(res ActionResult) {
	s.publication.Lock()
	defer s.publication.Unlock()
	s.mu.Lock()
	if !s.running || res.StateRevision <= s.state.StateRevision {
		s.mu.Unlock()
		return
	}
	s.partialState = true
	s.state.StateRevision = res.StateRevision
	s.state.SelectedItemID = res.SelectedItemID
	s.state.LiveItemID = res.LiveItemID
	st := s.state
	targets := s.readyPeersLocked()
	s.mu.Unlock()
	for _, lp := range targets {
		s.send(lp, protocol.State(st.StateRevision, st.ScheduleRevision, st.SelectedItemID, st.LiveItemID, st.Scripture, st.Slides))
	}
}

func mapActionError(err error) (code, text string) {
	var re *rpc.Error
	if errors.As(err, &re) && len(re.Data) > 0 {
		var d struct {
			RemoteCode string `json:"remoteCode"`
		}
		if json.Unmarshal(re.Data, &d) == nil {
			switch d.RemoteCode {
			case protocol.CodeStaleSchedule:
				return d.RemoteCode, "The schedule changed. Review it and try again."
			case protocol.CodeNotFound:
				return d.RemoteCode, "That item is no longer in the schedule."
			case protocol.CodeScriptureUnavailable:
				return d.RemoteCode, "EMS could not send the complete Scripture text and credit."
			case protocol.CodeNotDisplay:
				return d.RemoteCode, "That item cannot be shown from the remote."
			case protocol.CodeNoMore:
				return d.RemoteCode, "There is no slide in that direction."
			case protocol.CodeNotLive:
				return d.RemoteCode, "That item is not being shown."
			case protocol.CodeConfirmation:
				return d.RemoteCode, "Waiting for the operator at the computer to confirm."
			case protocol.CodeUnauthorized:
				return d.RemoteCode, "This device is no longer authorized."
			case protocol.CodeBusy:
				return d.RemoteCode, "EMS is busy. Try again."
			}
		}
	}
	return protocol.CodeUnavailable, "EMS could not complete that. Try again."
}

func sortedDevices(d []DeviceInfo) []DeviceInfo {
	sort.Slice(d, func(i, j int) bool { return d[i].DeviceID < d[j].DeviceID })
	return d
}
