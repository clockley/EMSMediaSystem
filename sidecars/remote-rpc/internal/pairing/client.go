package pairing

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const (
	defaultTimeout   = 15 * time.Second
	maxResponseBytes = 64 * 1024
)

// APIError describes a non-2xx JSON error response from the pairing Worker.
type APIError struct {
	Status     int
	Code       string
	RetryAfter time.Duration
}

func (e *APIError) Error() string {
	if e.RetryAfter > 0 {
		return fmt.Sprintf("pairing api error %d (%s, retry after %s)", e.Status, e.Code, e.RetryAfter)
	}
	if e.Code != "" {
		return fmt.Sprintf("pairing api error %d (%s)", e.Status, e.Code)
	}
	return fmt.Sprintf("pairing api error %d", e.Status)
}

// PairingInfo holds a single-use pairing token and QR URL.
// Its String and GoString methods redact sensitive fields.
type PairingInfo struct {
	Token     string
	URL       string
	ExpiresAt time.Time
}

func (p PairingInfo) String() string {
	return fmt.Sprintf("PairingInfo{Token:[REDACTED], URL:[REDACTED], ExpiresAt:%s}", p.ExpiresAt.UTC().Format(time.RFC3339))
}

func (p PairingInfo) GoString() string {
	return p.String()
}

// HostSession represents an active desktop pairing session.
// Its String and GoString methods redact the host secret and pairing token/URL.
type HostSession struct {
	SessionID  string
	HostPeerID string
	Room       string
	ExpiresAt  time.Time
	Pairing    PairingInfo
	secret     string
}

func (s HostSession) String() string {
	return fmt.Sprintf(
		"HostSession{SessionID:%q, HostPeerID:%q, Room:%q, ExpiresAt:%s, Pairing:%s, secret:[REDACTED]}",
		s.SessionID, s.HostPeerID, s.Room, s.ExpiresAt.UTC().Format(time.RFC3339), s.Pairing.String(),
	)
}

func (s HostSession) GoString() string {
	return s.String()
}

// Device describes a paired or pending mobile remote.
type Device struct {
	DeviceID         string
	PeerID           string
	Name             string
	Status           string
	CreatedAt        time.Time
	PendingExpiresAt time.Time
}

// SessionStatus is the host's view of session state and connected devices.
type SessionStatus struct {
	ExpiresAt        time.Time
	PairingActive    bool
	PairingExpiresAt time.Time
	Devices          []Device
	Revision         int
	LongPoll         bool
}

// Credentials holds a short-lived Metered Realtime JWT and peer metadata.
// Its String and GoString methods redact the token.
type Credentials struct {
	Token         string
	ExpiresAt     time.Time
	Room          string
	SelfID        string
	HostPeerID    string
	ApprovedPeers []string
}

func (c Credentials) String() string {
	return fmt.Sprintf(
		"Credentials{Token:[REDACTED], ExpiresAt:%s, Room:%q, SelfID:%q, HostPeerID:%q, ApprovedPeers:%d}",
		c.ExpiresAt.UTC().Format(time.RFC3339), c.Room, c.SelfID, c.HostPeerID, len(c.ApprovedPeers),
	)
}

func (c Credentials) GoString() string {
	return c.String()
}

// Client calls the EMS remote pairing Worker API.
type Client struct {
	baseURL string
	http    *http.Client
	// Bound both tries. A network change can stall the pooled connection
	// and the replacement TLS handshake.
	attemptTimeout time.Duration
}

// newTransport returns a transport that notices dead connections sooner than the
// defaults: short dial and handshake limits, TCP keepalives, HTTP/2 ping
// health checks so half-open multiplexed connections are closed even while
// requests are active, and idle connections that expire before home NAT timeouts.
func newTransport() *http.Transport {
	return &http.Transport{
		Proxy: http.ProxyFromEnvironment,
		DialContext: (&net.Dialer{
			Timeout: 8 * time.Second,
			KeepAliveConfig: net.KeepAliveConfig{
				Enable:   true,
				Idle:     15 * time.Second,
				Interval: 5 * time.Second,
				Count:    3,
			},
		}).DialContext,
		ForceAttemptHTTP2: true,
		HTTP2: &http.HTTP2Config{
			SendPingTimeout:  6 * time.Second,
			PingTimeout:      4 * time.Second,
			WriteByteTimeout: 5 * time.Second,
		},
		TLSHandshakeTimeout:   8 * time.Second,
		IdleConnTimeout:       20 * time.Second,
		MaxIdleConns:          4,
		ExpectContinueTimeout: time.Second,
	}
}

// New constructs a pairing API client. Non-loopback endpoints require HTTPS.
func New(baseURL string, hc *http.Client) (*Client, error) {
	u, err := url.Parse(strings.TrimSpace(baseURL))
	if err != nil || u.Host == "" {
		return nil, errors.New("invalid pairing base URL")
	}
	scheme := strings.ToLower(u.Scheme)
	host := strings.ToLower(u.Hostname())
	isLoopback := host == "127.0.0.1" || host == "localhost" || host == "::1"
	if scheme != "https" && !(scheme == "http" && isLoopback) {
		return nil, errors.New("pairing base URL must use https (http allowed only for loopback)")
	}
	if u.User != nil {
		return nil, errors.New("pairing base URL must not contain credentials")
	}

	if hc == nil {
		hc = &http.Client{
			Transport: newTransport(),
			Timeout:   defaultTimeout,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return errors.New("redirects are not allowed")
			},
		}
	}

	clean := strings.TrimRight(u.String(), "/")
	return &Client{baseURL: clean, http: hc, attemptTimeout: 7 * time.Second}, nil
}

func (c *Client) CreateSession(ctx context.Context) (*HostSession, error) {
	var resp struct {
		SessionID        string `json:"sessionId"`
		HostSecret       string `json:"hostSecret"`
		HostPeerID       string `json:"hostPeerId"`
		Room             string `json:"room"`
		PairingToken     string `json:"pairingToken"`
		PairingExpiresAt int64  `json:"pairingExpiresAt"`
		ExpiresAt        int64  `json:"expiresAt"`
		PairURL          string `json:"pairUrl"`
	}
	if err := c.doJSON(ctx, http.MethodPost, "/v1/sessions", "", nil, &resp); err != nil {
		return nil, err
	}
	return &HostSession{
		SessionID:  resp.SessionID,
		HostPeerID: resp.HostPeerID,
		Room:       resp.Room,
		ExpiresAt:  time.UnixMilli(resp.ExpiresAt),
		Pairing: PairingInfo{
			Token:     resp.PairingToken,
			URL:       resp.PairURL,
			ExpiresAt: time.UnixMilli(resp.PairingExpiresAt),
		},
		secret: resp.HostSecret,
	}, nil
}

func (c *Client) Status(ctx context.Context, sess *HostSession) (SessionStatus, error) {
	return c.WaitStatus(ctx, sess, 0)
}

// WaitStatus returns immediately for an initial read, or waits for a change
// to the supplied revision. The Worker's wait fits inside one HTTP attempt.
func (c *Client) WaitStatus(ctx context.Context, sess *HostSession, since int) (SessionStatus, error) {
	if err := requireSession(sess); err != nil {
		return SessionStatus{}, err
	}
	var resp struct {
		ExpiresAt int64 `json:"expiresAt"`
		Pairing   struct {
			Active    bool   `json:"active"`
			ExpiresAt *int64 `json:"expiresAt"`
		} `json:"pairing"`
		Devices  []deviceJSON `json:"devices"`
		Revision int          `json:"revision"`
		LongPoll bool         `json:"longPoll"`
	}
	path := "/v1/sessions/" + url.PathEscape(sess.SessionID)
	if since > 0 {
		path += "?since=" + strconv.Itoa(since)
	}
	if err := c.doJSON(ctx, http.MethodGet, path, sess.secret, nil, &resp); err != nil {
		return SessionStatus{}, err
	}
	var pairingExp time.Time
	if resp.Pairing.ExpiresAt != nil && *resp.Pairing.ExpiresAt > 0 {
		pairingExp = time.UnixMilli(*resp.Pairing.ExpiresAt)
	}
	devices := make([]Device, len(resp.Devices))
	for i, d := range resp.Devices {
		devices[i] = d.toDevice()
	}
	return SessionStatus{
		ExpiresAt:        time.UnixMilli(resp.ExpiresAt),
		PairingActive:    resp.Pairing.Active,
		PairingExpiresAt: pairingExp,
		Devices:          devices,
		Revision:         resp.Revision,
		LongPoll:         resp.LongPoll,
	}, nil
}

func (c *Client) RotatePairing(ctx context.Context, sess *HostSession) (PairingInfo, error) {
	if err := requireSession(sess); err != nil {
		return PairingInfo{}, err
	}
	var resp struct {
		PairingToken     string `json:"pairingToken"`
		PairingExpiresAt int64  `json:"pairingExpiresAt"`
		PairURL          string `json:"pairUrl"`
	}
	path := "/v1/sessions/" + url.PathEscape(sess.SessionID) + "/pairing-token"
	if err := c.doJSON(ctx, http.MethodPost, path, sess.secret, nil, &resp); err != nil {
		return PairingInfo{}, err
	}
	info := PairingInfo{
		Token:     resp.PairingToken,
		URL:       resp.PairURL,
		ExpiresAt: time.UnixMilli(resp.PairingExpiresAt),
	}
	return info, nil
}

func (c *Client) Approve(ctx context.Context, sess *HostSession, deviceID string) (Device, error) {
	return c.decide(ctx, sess, deviceID, "approve")
}

func (c *Client) Reject(ctx context.Context, sess *HostSession, deviceID string) (Device, error) {
	return c.decide(ctx, sess, deviceID, "reject")
}

func (c *Client) Revoke(ctx context.Context, sess *HostSession, deviceID string) (Device, error) {
	return c.decide(ctx, sess, deviceID, "revoke")
}

func (c *Client) decide(ctx context.Context, sess *HostSession, deviceID, action string) (Device, error) {
	if err := requireSession(sess); err != nil {
		return Device{}, err
	}
	if deviceID == "" {
		return Device{}, errors.New("device ID is required")
	}
	var resp struct {
		Device deviceJSON `json:"device"`
	}
	path := fmt.Sprintf("/v1/sessions/%s/devices/%s/%s", url.PathEscape(sess.SessionID), url.PathEscape(deviceID), action)
	if err := c.doJSON(ctx, http.MethodPost, path, sess.secret, nil, &resp); err != nil {
		return Device{}, err
	}
	return resp.Device.toDevice(), nil
}

func (c *Client) HostCredentials(ctx context.Context, sess *HostSession) (Credentials, error) {
	if err := requireSession(sess); err != nil {
		return Credentials{}, err
	}
	var resp struct {
		Token         string   `json:"token"`
		ExpiresAt     int64    `json:"expiresAt"`
		Room          string   `json:"room"`
		SelfID        string   `json:"selfId"`
		HostPeerID    string   `json:"hostPeerId"`
		ApprovedPeers []string `json:"approvedPeers"`
	}
	path := "/v1/sessions/" + url.PathEscape(sess.SessionID) + "/credentials"
	if err := c.doJSON(ctx, http.MethodPost, path, sess.secret, map[string]any{}, &resp); err != nil {
		return Credentials{}, err
	}
	return Credentials{
		Token:         resp.Token,
		ExpiresAt:     time.UnixMilli(resp.ExpiresAt),
		Room:          resp.Room,
		SelfID:        resp.SelfID,
		HostPeerID:    resp.HostPeerID,
		ApprovedPeers: resp.ApprovedPeers,
	}, nil
}

// CloseIdleConnections releases the session's HTTP pool, including when
// the server session is kept for a later desktop restart.
func (c *Client) CloseIdleConnections() { c.http.CloseIdleConnections() }

func (c *Client) Close(ctx context.Context, sess *HostSession) error {
	if err := requireSession(sess); err != nil {
		return err
	}
	path := "/v1/sessions/" + url.PathEscape(sess.SessionID)
	return c.doJSON(ctx, http.MethodDelete, path, sess.secret, nil, nil)
}

func requireSession(sess *HostSession) error {
	if sess == nil || sess.SessionID == "" || sess.secret == "" {
		return errors.New("valid host session is required")
	}
	return nil
}

type deviceJSON struct {
	DeviceID         string `json:"deviceId"`
	PeerID           string `json:"peerId"`
	Name             string `json:"name"`
	Status           string `json:"status"`
	CreatedAt        int64  `json:"createdAt"`
	PendingExpiresAt int64  `json:"pendingExpiresAt"`
}

func (d deviceJSON) toDevice() Device {
	return Device{
		DeviceID:         d.DeviceID,
		PeerID:           d.PeerID,
		Name:             d.Name,
		Status:           d.Status,
		CreatedAt:        time.UnixMilli(d.CreatedAt),
		PendingExpiresAt: time.UnixMilli(d.PendingExpiresAt),
	}
}

func (c *Client) doJSON(ctx context.Context, method, path, bearer string, body any, out any) error {
	var payload []byte
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return err
		}
		payload = raw
	}

	// Everything except session creation is safe to repeat, so a request that
	// never got an answer is retried once on a fresh connection.
	canRetry := !(method == http.MethodPost && path == "/v1/sessions")
	attempt := func() (int, http.Header, []byte, error) {
		request := ctx
		if canRetry && c.attemptTimeout > 0 {
			var cancel context.CancelFunc
			request, cancel = context.WithTimeout(ctx, c.attemptTimeout)
			defer cancel()
		}
		return c.send(request, method, path, bearer, payload)
	}
	status, header, raw, err := attempt()
	if err != nil && canRetry && ctx.Err() == nil {
		c.http.CloseIdleConnections()
		status, header, raw, err = attempt()
	}
	if err != nil {
		return err
	}

	if status < 200 || status >= 300 {
		var errBody struct {
			Error string `json:"error"`
		}
		_ = json.Unmarshal(raw, &errBody)
		var retryAfter time.Duration
		if ra := strings.TrimSpace(header.Get("Retry-After")); ra != "" {
			if secs, convErr := strconv.Atoi(ra); convErr == nil && secs > 0 {
				retryAfter = time.Duration(secs) * time.Second
			}
		}
		return &APIError{
			Status:     status,
			Code:       errBody.Error,
			RetryAfter: retryAfter,
		}
	}

	if out == nil || len(raw) == 0 {
		return nil
	}
	return json.Unmarshal(raw, out)
}

// send performs one HTTP exchange. Only transport-level failures (no complete
// response) are returned as errors; HTTP error statuses are left to the caller.
func (c *Client) send(ctx context.Context, method, path, bearer string, payload []byte) (int, http.Header, []byte, error) {
	var bodyReader io.Reader
	if payload != nil {
		bodyReader = bytes.NewReader(payload)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.baseURL+path, bodyReader)
	if err != nil {
		return 0, nil, nil, err
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return 0, nil, nil, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if err != nil {
		return 0, nil, nil, err
	}
	if len(raw) > maxResponseBytes {
		return 0, nil, nil, errors.New("pairing response exceeds 64 KiB limit")
	}
	return resp.StatusCode, resp.Header, raw, nil
}
