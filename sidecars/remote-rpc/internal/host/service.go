// Package host orchestrates the desktop side of the mobile remote: the pairing
// session, device authorization, one WebRTC peer per approved phone, and the
// authoritative schedule/selection state received from the Electron main
// process. It never touches presentation state directly; every selection is a
// validated request that the main process executes and confirms.
package host

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"sync"
	"time"

	"emsmediasystem/remote-rpc/internal/pairing"
	"emsmediasystem/remote-rpc/internal/peer"
	"emsmediasystem/remote-rpc/internal/protocol"
	"emsmediasystem/remote-rpc/internal/rpc"
	"emsmediasystem/remote-rpc/internal/signaling"
)

// PairingAPI is the subset of the Worker client used by the host.
type PairingAPI interface {
	CreateSession(ctx context.Context) (*pairing.HostSession, error)
	Status(ctx context.Context, s *pairing.HostSession) (pairing.SessionStatus, error)
	WaitStatus(ctx context.Context, s *pairing.HostSession, since int) (pairing.SessionStatus, error)
	RotatePairing(ctx context.Context, s *pairing.HostSession) (pairing.PairingInfo, error)
	Approve(ctx context.Context, s *pairing.HostSession, deviceID string) (pairing.Device, error)
	Reject(ctx context.Context, s *pairing.HostSession, deviceID string) (pairing.Device, error)
	Revoke(ctx context.Context, s *pairing.HostSession, deviceID string) (pairing.Device, error)
	HostCredentials(ctx context.Context, s *pairing.HostSession) (pairing.Credentials, error)
	Close(ctx context.Context, s *pairing.HostSession) error
	CloseIdleConnections()
}

// SignalConn is the signaling session surface the host needs.
type SignalConn interface {
	TTL() time.Duration
	ICEServers() []signaling.ICEServer
	Events() <-chan signaling.Event
	Done() <-chan struct{}
	Err() error
	Send(to string, data any) error
	Close()
}

// PeerConn is one phone connection.
type PeerConn interface {
	HandleSignal(json.RawMessage) error
	SendText([]byte) error
	SendBinary([]byte) error
	Close()
}

// Main is the host's view of the Electron main process.
type Main interface {
	// Select asks main to move the schedule selection to an item.
	Select(ctx context.Context, req ItemRequest) (ActionResult, error)
	// Display asks main to put a song or scripture item on the audience output.
	Display(ctx context.Context, req ItemRequest) (ActionResult, error)
	// Stop asks main to stop presenting an item that is currently live.
	Stop(ctx context.Context, req ItemRequest) (ActionResult, error)
	// Thumbnail returns an approved image, poster or slide source.
	Thumbnail(ctx context.Context, req ThumbnailRequest) (ThumbnailResult, error)
	// BibleQuery answers a read-only Bible lookup (versions, books, chapter).
	BibleQuery(ctx context.Context, req BibleRequest) (BibleQueryResult, error)
	// BibleAct presents a passage, steps the live scripture, or stops a passage.
	BibleAct(ctx context.Context, req BibleRequest) (ActionResult, error)
	// SlidesQuery answers a read-only slide list lookup for an item.
	SlidesQuery(ctx context.Context, req SlidesRequest) (SlidesQueryResult, error)
	// SlidesAct steps forward/back or selects a specific slide.
	SlidesAct(ctx context.Context, req SlidesRequest) (ActionResult, error)
	// Notify enqueues a one-way event without blocking or calling back into Service.
	Notify(method string, params any) error
}

// ItemRequest is a validated phone action forwarded to main.
type ItemRequest struct {
	DeviceID         string `json:"deviceId"`
	ItemID           string `json:"itemId"`
	ScheduleRevision int64  `json:"scheduleRevision"`
}

// ThumbnailRequest asks main for the thumbnail of one item.
type ThumbnailRequest struct {
	Index    int    `json:"index,omitempty"`
	DeviceID string `json:"deviceId"`
	ItemID   string `json:"itemId"`
}

// ThumbnailResult contains the source approved by main. Only Go fills Data.
type ThumbnailResult struct {
	SlideSource bool   `json:"slideSource,omitempty"`
	SourcePath  string `json:"sourcePath,omitempty"`
	ImagePath   string `json:"imagePath,omitempty"`
	Version     string `json:"version,omitempty"`
	Thumb       string `json:"thumb"`
	Data        []byte `json:"-"`
}

// BibleRequest is a validated Bible tab request forwarded to main.
type BibleRequest struct {
	DeviceID  string `json:"deviceId"`
	Op        string `json:"op"`
	Version   string `json:"version,omitempty"`
	Book      string `json:"book,omitempty"`
	Chapter   int    `json:"chapter,omitempty"`
	Verses    []int  `json:"verses,omitempty"`
	Direction int    `json:"direction,omitempty"`
	ItemID    string `json:"itemId,omitempty"`
}

// BibleQueryResult is main's sanitized answer to a lookup.
type BibleQueryResult struct {
	Op   string          `json:"op"`
	Data json.RawMessage `json:"data"`
}

// SlidesRequest is a validated slides request forwarded to main.
type SlidesRequest struct {
	DeviceID         string `json:"deviceId"`
	Op               string `json:"op"`
	ItemID           string `json:"itemId,omitempty"`
	Direction        int    `json:"direction,omitempty"`
	Index            *int   `json:"index,omitempty"`
	ScheduleRevision *int64 `json:"scheduleRevision,omitempty"`
}

// SlidesQueryResult is main's sanitized answer to a slide list lookup.
type SlidesQueryResult struct {
	Op   string          `json:"op"`
	Data json.RawMessage `json:"data"`
}

// ActionResult carries main's confirmed state after executing an action.
type ActionResult struct {
	StateRevision  int64  `json:"stateRevision"`
	SelectedItemID string `json:"selectedItemId"`
	LiveItemID     string `json:"liveItemId"`
}

// Config wires the Service to its collaborators.
type Config struct {
	ResumeDirectory string
	// API is used directly when NewAPI is nil (tests); NewAPI builds a client for
	// the Worker base URL supplied by main at start.
	API     PairingAPI
	NewAPI  func(baseURL string) (PairingAPI, error)
	Dial    func(ctx context.Context, cfg signaling.Config) (SignalConn, error)
	NewPeer func(cfg peer.Config, h peer.Handlers) (PeerConn, error)
	Main    Main
	Now     func() time.Time
	// Logf receives short, secret-free diagnostics. Nil disables logging.
	Logf func(format string, args ...any)

	PollActive  time.Duration // default 1s while pairing or approvals are pending
	PollIdle    time.Duration // default 5s
	ActionLimit time.Duration // main call deadline, default 10s
	HelloWait   time.Duration // default 10s
	Backoff     time.Duration // initial signaling reconnect backoff, default 1s
	RelayOnly   bool
}

func (c *Config) defaults() {
	if c.Now == nil {
		c.Now = time.Now
	}
	if c.PollActive <= 0 {
		c.PollActive = time.Second
	}
	if c.PollIdle <= 0 {
		c.PollIdle = 5 * time.Second
	}
	if c.ActionLimit <= 0 {
		c.ActionLimit = 10 * time.Second
	}
	if c.HelloWait <= 0 {
		c.HelloWait = 10 * time.Second
	}
	if c.Backoff <= 0 {
		c.Backoff = time.Second
	}
}

// DeviceInfo is the operator-facing view of a device.
type DeviceInfo struct {
	DeviceID  string `json:"deviceId"`
	Name      string `json:"name"`
	Status    string `json:"status"`
	Connected bool   `json:"connected"`
	Ready     bool   `json:"ready"`
}

// StartResult describes the freshly created pairing session.
type StartResult struct {
	Resumed          bool         `json:"resumed"`
	Remembered       bool         `json:"remembered"`
	Devices          []DeviceInfo `json:"devices"`
	SessionID        string       `json:"sessionId"`
	PairURL          string       `json:"pairUrl"`
	PairingExpiresAt int64        `json:"pairingExpiresAt"`
	ExpiresAt        int64        `json:"expiresAt"`
}

// PairingResult is a rotated single-use pairing link.
type PairingResult struct {
	PairURL          string `json:"pairUrl"`
	PairingExpiresAt int64  `json:"pairingExpiresAt"`
}

// StateUpdate is main's authoritative schedule and selection state.
type StateUpdate struct {
	PurgeBible       bool                `json:"purgeBible,omitempty"`
	StateOnly        bool                `json:"stateOnly,omitempty"`
	ScheduleRevision int64               `json:"scheduleRevision"`
	StateRevision    int64               `json:"stateRevision"`
	Items            []protocol.Item     `json:"items"`
	SelectedItemID   string              `json:"selectedItemId"`
	LiveItemID       string              `json:"liveItemId"`
	Scripture        *protocol.Scripture `json:"scripture"`
	Slides           *protocol.Slides    `json:"slides"`
}

type livePeer struct {
	ctx                    context.Context
	cancel                 context.CancelFunc
	peerID, deviceID, name string
	conn                   PeerConn
	signaling              SignalConn    // protected by Service.mu, only during negotiation
	ready                  chan struct{} // closed once conn is assigned
	sentInitialState       bool          // protected by Service.mu

	mu           sync.Mutex
	open         bool
	helloed      bool
	inflight     bool
	violations   int
	thumbDenied  int
	limiter      *bucket
	thumbs       *bucket       // thumbnail requests come in bursts and are limited separately
	queries      chan struct{} // Bible and slide list lookups
	thumbQueries chan struct{} // a full grid must not block other lookups
	seen         map[string]cached
	seenOrder    []string
	helloTimer   *time.Timer
}

type cached struct{ reply []byte }

// Distinguish successive approval attempts, even for the same phone.
type approval struct {
	deviceID  string
	confirmed bool // guarded by Service.mu
}

// c returns the connection, waiting for acquisition to finish. Pion callbacks
// may in principle fire before the factory returns.
func (lp *livePeer) c() PeerConn {
	<-lp.ready
	return lp.conn
}

// Service is the host orchestrator. All exported methods are goroutine-safe.
type Service struct {
	thumbnails     *thumbnailCache
	thumbnailSlots chan struct{}
	renderer       thumbnailRenderer
	resumeStore    *pairing.ResumeStore
	cfg            Config

	lifecycle      sync.RWMutex // serializes session creation and teardown, including worker joins
	publication    sync.Mutex   // orders state capture and delivery across snapshots, updates and action results
	mu             sync.Mutex
	running        bool
	api            PairingAPI
	sess           *pairing.HostSession
	renewal        *pairingRenewal
	cancel         context.CancelFunc
	wg             sync.WaitGroup
	approvalEpoch  uint64                    // invalidates polls started before an approval completed
	approving      map[string]*approval      // peer ID to in-progress local approval
	cancelWait     context.CancelFunc        // interrupt a long poll for immediate reconciliation
	devices        map[string]pairing.Device // by device ID
	notified       map[string]bool           // pending devices already reported
	revoked        map[string]bool           // peer IDs revoked locally
	peers          map[string]*livePeer      // by peer ID
	offers         map[string]*bucket        // per-peer offer limiter
	sigConn        SignalConn
	kick           chan struct{}
	sigWake        chan struct{}
	snapshot       []byte
	snapshotToken  string
	state          StateUpdate
	lookupEpoch    uint64 // guarded by mu; invalidates in-flight lookups on purge and stop
	haveState      bool
	partialState   bool   // action result arrived ahead of the full renderer update
	storageWarning string // sticky degraded warning when secure storage becomes unavailable
}

// New constructs a stopped Service.
func New(cfg Config) *Service {
	cfg.defaults()
	return &Service{cfg: cfg, renderer: newSlidePipe(), thumbnailSlots: make(chan struct{}, thumbnailMaxConcurrent)}
}

var errNotRunning = rpc.NewError(rpc.CodeRejected, "remote access is not running")

// Start creates a pairing session and begins serving. It fails if running.
func (s *Service) Start(ctx context.Context, baseURL string) (StartResult, error) {
	return s.start(ctx, baseURL, "")
}

func (s *Service) start(ctx context.Context, baseURL, slot string) (StartResult, error) {
	s.lifecycle.Lock()
	defer s.lifecycle.Unlock()
	s.mu.Lock()
	if s.running {
		s.mu.Unlock()
		return StartResult{}, rpc.NewError(rpc.CodeRejected, "remote access is already running")
	}
	s.mu.Unlock()
	api := s.cfg.API
	if s.cfg.NewAPI != nil {
		var err error
		if api, err = s.cfg.NewAPI(baseURL); err != nil {
			return StartResult{}, rpc.NewError(rpc.CodeInvalidParams, "invalid remote service address")
		}
		defer func() {
			if !s.running { // startup failed before the session took ownership
				api.CloseIdleConnections()
			}
		}()
	}
	store := pairing.NewResumeStore(s.cfg.ResumeDirectory, baseURL, slot)
	sess, blocked := store.Load(s.cfg.Now())
	var initial pairing.SessionStatus
	var err error
	resumed := false
	if sess != nil {
		initial, err = api.Status(ctx, sess)
		if err != nil && !sessionGone(err) {
			return StartResult{}, rpc.NewError(rpc.CodeRejected, "could not verify the saved session: "+briefError(err))
		}
		if err == nil {
			sess.Pairing, err = api.RotatePairing(ctx, sess)
			if err != nil {
				return StartResult{}, rpc.NewError(rpc.CodeRejected, "could not refresh pairing: "+briefError(err))
			}
			sess.ExpiresAt = initial.ExpiresAt
			resumed = true
		}
	}
	if !resumed {
		sess, err = api.CreateSession(ctx)
		if err != nil {
			return StartResult{}, rpc.NewError(rpc.CodeRejected, "could not create a pairing session: "+briefError(err))
		}
		blocked = make(map[string]bool)
		if store != nil {
			store.Forget()
			if store.Save(sess, s.cfg.Now()) != nil {
				store = nil
			}
		}
	}
	runCtx, cancel := context.WithCancel(context.Background())
	s.mu.Lock()
	s.running = true
	s.thumbnails = newThumbnailCache()
	s.api = api
	s.sess = sess
	s.cancel = cancel
	renewal := &pairingRenewal{ctx: runCtx, api: api, session: sess, current: sess.Pairing, wake: make(chan struct{}, 1)}
	s.renewal = renewal
	s.devices = map[string]pairing.Device{}
	s.approving = map[string]*approval{}
	s.notified = map[string]bool{}
	s.revoked = blocked
	s.resumeStore = store
	for _, d := range initial.Devices {
		s.devices[d.DeviceID] = d
	}
	s.peers = map[string]*livePeer{}
	s.offers = map[string]*bucket{}
	s.kick = make(chan struct{}, 1)
	s.sigWake = make(chan struct{}, 1)
	s.storageWarning = ""
	initialDevices := s.devicesLocked()
	s.mu.Unlock()

	s.wg.Add(3)
	go func() { defer s.wg.Done(); s.renewPairingLoop(renewal) }()
	go func() { defer s.wg.Done(); s.pollLoop(runCtx) }()
	go func() { defer s.wg.Done(); s.signalLoop(runCtx) }()
	s.cfg.Main.Notify("remote.statusChanged", map[string]any{"state": "running"})
	return StartResult{
		Resumed: resumed, Remembered: store != nil, Devices: initialDevices,
		SessionID:        sess.SessionID,
		PairURL:          sess.Pairing.URL,
		PairingExpiresAt: sess.Pairing.ExpiresAt.UnixMilli(),
		ExpiresAt:        sess.ExpiresAt.UnixMilli(),
	}, nil
}

// Stop disconnects every device, ends the Worker session and releases all
// resources. It is idempotent.
func (s *Service) Stop(ctx context.Context) error {
	return s.stopSession(ctx, nil, false)
}

// Disable also forgets a saved session when startup failed before it became active.
func (s *Service) disable(ctx context.Context, baseURL, slot string) error {
	s.lifecycle.Lock()
	defer s.lifecycle.Unlock()
	if s.running {
		return s.stopSessionLocked(ctx, nil, false)
	}
	store := pairing.NewResumeStore(s.cfg.ResumeDirectory, baseURL, slot)
	sess, _ := store.Load(s.cfg.Now())
	store.Forget()
	if sess != nil && s.cfg.NewAPI != nil {
		api, err := s.cfg.NewAPI(baseURL)
		if err != nil {
			return err
		}
		defer api.CloseIdleConnections()
		closeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		if err := api.Close(closeCtx, sess); err != nil && !isNotFound(err) {
			return err
		}
	}
	return nil
}

// Shutdown keeps a resumable session alive when Electron exits.
func (s *Service) Shutdown(ctx context.Context) error { return s.stopSession(ctx, nil, true) }

func (s *Service) stopSession(ctx context.Context, expected *pairing.HostSession, keep bool) error {
	s.lifecycle.Lock()
	defer s.lifecycle.Unlock()
	return s.stopSessionLocked(ctx, expected, keep)
}

func (s *Service) stopSessionLocked(ctx context.Context, expected *pairing.HostSession, keep bool) error {
	s.mu.Lock()
	if !s.running || (expected != nil && s.sess != expected) {
		s.mu.Unlock()
		return nil
	}
	s.running = false
	s.lookupEpoch++
	s.state, s.haveState, s.partialState = StateUpdate{}, false, false
	s.snapshot, s.snapshotToken = nil, ""
	s.thumbnails = nil
	sess := s.sess
	api := s.api
	cancel := s.cancel
	peers := s.peers
	s.peers = map[string]*livePeer{}
	s.sigConn = nil
	s.sess = nil
	s.renewal = nil
	s.storageWarning = ""
	s.mu.Unlock()

	cancel()
	for _, lp := range peers {
		lp.cancelWork()
		lp.conn.Close()
		s.cfg.Main.Notify("remote.deviceDisconnected", map[string]any{"deviceId": lp.deviceID})
	}
	// The signaling loop owns and closes its socket on cancellation.
	s.wg.Wait()
	defer api.CloseIdleConnections()
	s.mu.Lock()
	s.api = nil
	s.cancel = nil
	s.mu.Unlock()
	if s.renderer != nil {
		s.renderer.close()
	}
	store := s.resumeStore
	s.resumeStore = nil
	var err error
	if sess != nil && (!keep || !store.Available()) {
		store.Forget()
		closeCtx, c := context.WithTimeout(ctx, 5*time.Second)
		defer c()
		if cerr := api.Close(closeCtx, sess); cerr != nil && !isNotFound(cerr) {
			err = cerr
		}
	}
	s.cfg.Main.Notify("remote.statusChanged", map[string]any{"state": "stopped"})
	return err
}

// Approve approves a pending device that main has shown to the operator.
func (s *Service) Approve(ctx context.Context, deviceID string) error {
	s.lifecycle.RLock()
	defer s.lifecycle.RUnlock()
	s.mu.Lock()
	sess, err := s.knownDeviceLocked(deviceID)
	if err != nil {
		s.mu.Unlock()
		return err
	}
	dev := s.devices[deviceID]
	if dev.Status != "pending" || s.revoked[dev.PeerID] || s.approving[dev.PeerID] != nil {
		s.mu.Unlock()
		return rpc.NewError(rpc.CodeRejected, "device is not awaiting approval")
	}
	attempt := &approval{deviceID: deviceID}
	s.approving[dev.PeerID] = attempt
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.approving, dev.PeerID)
		s.mu.Unlock()
		s.wakeSignal() // release or discard any early offer, including on failure
	}()
	approved, err := s.apiv().Approve(ctx, sess, deviceID)
	if err != nil {
		return rpc.NewError(rpc.CodeRejected, "approval failed: "+briefError(err))
	}
	// Apply the decision locally without waiting for the roster to catch up.
	s.mu.Lock()
	d, known := s.devices[deviceID]
	attempt.confirmed = known && (d.Status == "pending" || d.Status == "approved") && approved.Status == "approved" &&
		approved.DeviceID == deviceID && approved.PeerID != "" && approved.PeerID == dev.PeerID &&
		approved.PeerID == d.PeerID && !s.revoked[d.PeerID]
	if attempt.confirmed && d.Status == "pending" {
		s.approvalEpoch++
		s.devices[deviceID] = approved
		s.cfg.Main.Notify("remote.devicesChanged", map[string]any{"devices": s.devicesLocked()})
	}
	s.mu.Unlock()
	if !attempt.confirmed {
		s.pokePoll()
	}
	return nil
}

// Reject declines a pending device.
func (s *Service) Reject(ctx context.Context, deviceID string) error {
	s.lifecycle.RLock()
	defer s.lifecycle.RUnlock()
	sess, err := s.knownDevice(deviceID)
	if err != nil {
		return err
	}
	if _, err := s.apiv().Reject(ctx, sess, deviceID); err != nil {
		return rpc.NewError(rpc.CodeRejected, "reject failed: "+briefError(err))
	}
	s.pokePoll()
	return nil
}

// Revoke blocks the device immediately. The session poller reconciles the Worker.
func (s *Service) Revoke(ctx context.Context, deviceID string) error {
	s.lifecycle.RLock()
	defer s.lifecycle.RUnlock()
	s.mu.Lock()
	sess, err := s.knownDeviceLocked(deviceID)
	if err != nil {
		s.mu.Unlock()
		return err
	}
	dev := s.devices[deviceID]
	s.revoked[dev.PeerID] = true
	lp := s.peers[dev.PeerID]
	delete(s.peers, dev.PeerID)
	if lp != nil {
		s.cfg.Main.Notify("remote.deviceDisconnected", map[string]any{"deviceId": lp.deviceID})
	}
	s.cfg.Main.Notify("remote.devicesChanged", map[string]any{"devices": s.devicesLocked()})
	s.mu.Unlock()
	s.wakeSignal()
	if lp != nil {
		lp.cancelWork()
		lp.conn.Close()
	}
	wasResumable := s.resumeStore.Available()
	if err := s.resumeStore.Block(dev.PeerID); err != nil {
		// A confirmed server revoke also prevents access after a crash.
		if _, err = s.apiv().Revoke(ctx, sess, deviceID); err != nil && !isNotFound(err) {
			s.pokePoll()
			return rpc.NewError(rpc.CodeRejected, "blocked locally; could not persist or confirm revocation")
		}
	}
	if wasResumable && !s.resumeStore.Available() {
		const warning = "The phone is blocked. Secure storage is unavailable, so phones must pair again after restart."
		s.mu.Lock()
		if s.running && s.sess == sess {
			s.storageWarning = warning
		}
		s.mu.Unlock()
		_ = s.cfg.Main.Notify("remote.statusChanged", map[string]any{"state": "degraded", "message": warning})
	}
	s.pokePoll()
	return nil
}

// Devices lists known devices with live connection state.
func (s *Service) Devices() []DeviceInfo {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.devicesLocked()
}

func (s *Service) devicesLocked() []DeviceInfo {
	out := make([]DeviceInfo, 0, len(s.devices))
	for _, d := range s.devices {
		lp := s.peers[d.PeerID]
		connected := false
		if lp != nil {
			lp.mu.Lock()
			connected = lp.open
			lp.mu.Unlock()
		}
		if s.revoked[d.PeerID] && (d.Status == "pending" || d.Status == "approved") {
			d.Status = "revoking"
		}
		out = append(out, DeviceInfo{DeviceID: d.DeviceID, Name: protocol.SanitizeName(d.Name), Status: d.Status,
			Connected: connected, Ready: connected && lp.sentInitialState})
	}
	return sortedDevices(out)
}

// UpdateState also allows an initial snapshot to be loaded before Start.
func (s *Service) UpdateState(u StateUpdate) error {
	session, _ := s.session()
	return s.updateStateForSession(u, session)
}

// A notification can race shutdown while decoding or waiting to publish.
func (s *Service) updateStateForSession(u StateUpdate, session *pairing.HostSession) error {
	purge := u.PurgeBible
	u.PurgeBible = false
	if purge && u.StateOnly {
		return rpc.NewError(rpc.CodeInvalidParams, "purge requires a full snapshot")
	}
	if !u.StateOnly {
		items, err := protocol.ValidateItems(u.Items)
		if err != nil {
			return rpc.NewError(rpc.CodeInvalidParams, err.Error())
		}
		u.Items = items
	}
	scripture, err := protocol.ValidateScripture(u.Scripture)
	if err != nil {
		return rpc.NewError(rpc.CodeInvalidParams, err.Error())
	}
	u.Scripture = scripture
	slides, err := protocol.ValidateSlides(u.Slides)
	if err != nil {
		return rpc.NewError(rpc.CodeInvalidParams, err.Error())
	}
	u.Slides = slides
	if u.SelectedItemID != "" && !protocol.ValidID(u.SelectedItemID) || u.LiveItemID != "" && !protocol.ValidID(u.LiveItemID) {
		return rpc.NewError(rpc.CodeInvalidParams, "invalid item id")
	}
	s.publication.Lock()
	defer s.publication.Unlock()
	s.mu.Lock()
	if s.sess != session {
		s.mu.Unlock()
		return errNotRunning
	}
	prev, had, partial := s.state, s.haveState, s.partialState
	if u.StateOnly {
		if !had || prev.ScheduleRevision != u.ScheduleRevision {
			s.mu.Unlock()
			return rpc.NewError(rpc.CodeInvalidParams, "unknown schedule revision")
		}
		u.Items = prev.Items
	}
	if purge {
		s.lookupEpoch++
	}
	s.state, s.haveState, s.partialState = u, true, false
	scheduleChanged := !had || prev.ScheduleRevision != u.ScheduleRevision || (!u.StateOnly && !slices.Equal(prev.Items, u.Items))
	if scheduleChanged {
		s.snapshot, s.snapshotToken = protocol.Snapshot(u.ScheduleRevision, u.Items)
	}
	snapshot := s.snapshot
	targets := s.readyPeersLocked()
	s.mu.Unlock()
	stateChanged := !had || partial || prev.StateRevision != u.StateRevision
	if !scheduleChanged && !stateChanged && !purge {
		return nil
	}
	if len(targets) == 0 {
		return nil
	}

	state := protocol.State(u.StateRevision, u.ScheduleRevision, u.SelectedItemID, u.LiveItemID, u.Scripture, u.Slides)
	for _, lp := range targets {
		if purge {
			s.send(lp, []byte(`{"v":1,"type":"bible.purge"}`))
		}
		if scheduleChanged || purge {
			s.send(lp, snapshot)
		}
		s.send(lp, state)
	}
	return nil
}

func (s *Service) readyPeersLocked() []*livePeer {
	var out []*livePeer
	for _, lp := range s.peers {
		lp.mu.Lock()
		if lp.open && lp.helloed {
			out = append(out, lp)
		}
		lp.mu.Unlock()
	}
	return out
}

func (s *Service) apiv() PairingAPI {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.api
}

func (s *Service) session() (*pairing.HostSession, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.running || s.sess == nil {
		return nil, errNotRunning
	}
	return s.sess, nil
}

func (s *Service) knownDevice(deviceID string) (*pairing.HostSession, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.knownDeviceLocked(deviceID)
}

func (s *Service) knownDeviceLocked(deviceID string) (*pairing.HostSession, error) {
	if !s.running || s.sess == nil {
		return nil, errNotRunning
	}
	if _, ok := s.devices[deviceID]; !ok {
		return nil, rpc.NewError(rpc.CodeInvalidParams, "unknown device")
	}
	return s.sess, nil
}

func (s *Service) sigWakeChan() chan struct{} {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.sigWake
}

func (s *Service) pokePoll() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.cancelWait != nil {
		s.cancelWait()
		return
	}
	select {
	case s.kick <- struct{}{}:
	default:
	}
}

func (lp *livePeer) cancelWork() {
	lp.cancel()
	lp.mu.Lock()
	if lp.helloTimer != nil {
		lp.helloTimer.Stop()
	}
	lp.mu.Unlock()
}

func isNotFound(err error) bool {
	var api *pairing.APIError
	return errors.As(err, &api) && api.Status == 404
}

// briefError reduces an error to text safe to show an operator.
func briefError(err error) string {
	var api *pairing.APIError
	if errors.As(err, &api) {
		return api.Error()
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "timed out"
	}
	return "network error"
}
