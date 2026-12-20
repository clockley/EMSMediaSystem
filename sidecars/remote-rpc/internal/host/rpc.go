package host

import (
	"context"
	"encoding/json"

	"emsmediasystem/remote-rpc/internal/rpc"
)

// Methods main may call on the sidecar, and requests the sidecar makes of main.
const (
	MethodStart          = "remote.start"
	MethodStop           = "remote.stop"
	MethodCreatePairing  = "remote.createPairing"
	MethodApproveDevice  = "remote.approveDevice"
	MethodRejectDevice   = "remote.rejectDevice"
	MethodRevokeDevice   = "remote.revokeDevice"
	MethodListDevices    = "remote.listDevices"
	MethodUpdateState    = "remote.updateState"
	MethodPing           = "remote.ping"
	MethodSelectItem     = "schedule.selectItem"
	MethodDisplayItem    = "presentation.displayItem"
	MethodStopItem       = "presentation.stopItem"
	MethodThumbnail      = "schedule.thumbnail"
	MethodBibleQuery     = "bible.query"
	MethodBibleAct       = "bible.act"
	MethodSlidesQuery    = "slides.query"
	MethodSlidesAct      = "slides.act"
	DefaultPairingAPIURL = "https://remote-api.ems.church"
)

type deviceParams struct {
	DeviceID string `json:"deviceId"`
}

func decode(params json.RawMessage, v any) error {
	if len(params) == 0 {
		return nil
	}
	if err := json.Unmarshal(params, v); err != nil {
		return rpc.NewError(rpc.CodeInvalidParams, "invalid params")
	}
	return nil
}

// Register installs the sidecar's RPC surface on c.
func Register(c *rpc.Conn, s *Service) {
	c.Handle(MethodPing, func(context.Context, json.RawMessage) (any, error) {
		return map[string]bool{"ok": true}, nil
	})
	c.Handle(MethodStart, func(ctx context.Context, p json.RawMessage) (any, error) {
		var in struct {
			APIURL     string `json:"apiUrl"`
			ResumeSlot string `json:"resumeSlot"`
		}
		if err := decode(p, &in); err != nil {
			return nil, err
		}
		if in.APIURL == "" {
			in.APIURL = DefaultPairingAPIURL
		}
		if len(in.ResumeSlot) > 64 {
			return nil, rpc.NewError(rpc.CodeInvalidParams, "invalid resume slot")
		}
		return s.start(ctx, in.APIURL, in.ResumeSlot)
	})
	c.Handle(MethodStop, func(ctx context.Context, p json.RawMessage) (any, error) {
		var in struct {
			APIURL     string `json:"apiUrl"`
			ResumeSlot string `json:"resumeSlot"`
		}
		if err := decode(p, &in); err != nil {
			return nil, err
		}
		if in.APIURL == "" {
			in.APIURL = DefaultPairingAPIURL
		}
		if len(in.ResumeSlot) > 64 {
			return nil, rpc.NewError(rpc.CodeInvalidParams, "invalid resume slot")
		}
		return map[string]bool{"ok": true}, s.disable(ctx, in.APIURL, in.ResumeSlot)
	})
	c.Handle(MethodCreatePairing, func(ctx context.Context, p json.RawMessage) (any, error) {
		var in struct {
			ExpiresAt int64 `json:"pairingExpiresAt"`
		}
		if err := decode(p, &in); err != nil {
			return nil, err
		}
		return s.createPairing(ctx, in.ExpiresAt)
	})
	c.Handle(MethodListDevices, func(context.Context, json.RawMessage) (any, error) {
		return map[string]any{"devices": s.Devices()}, nil
	})
	device := func(act func(context.Context, string) error) rpc.Handler {
		return func(ctx context.Context, p json.RawMessage) (any, error) {
			var in deviceParams
			if err := decode(p, &in); err != nil {
				return nil, err
			}
			if in.DeviceID == "" || len(in.DeviceID) > 128 {
				return nil, rpc.NewError(rpc.CodeInvalidParams, "deviceId required")
			}
			return map[string]bool{"ok": true}, act(ctx, in.DeviceID)
		}
	}
	c.Handle(MethodApproveDevice, device(s.Approve))
	c.Handle(MethodRejectDevice, device(s.Reject))
	c.Handle(MethodRevokeDevice, device(s.Revoke))
	c.HandleNotification(MethodUpdateState, func(_ context.Context, p json.RawMessage) (any, error) {
		session, err := s.session()
		if err != nil {
			return nil, err
		}
		var u StateUpdate
		if err := decode(p, &u); err != nil {
			return nil, err
		}
		return nil, s.updateStateForSession(u, session)
	})
}

// RPCMain adapts an rpc.Conn to the Main interface.
type RPCMain struct{ Conn *rpc.Conn }

func (m RPCMain) call(ctx context.Context, method string, req ItemRequest) (ActionResult, error) {
	var res ActionResult
	if err := m.Conn.Call(ctx, method, req, &res); err != nil {
		return ActionResult{}, err
	}
	return res, nil
}

// Select implements Main.
func (m RPCMain) Select(ctx context.Context, req ItemRequest) (ActionResult, error) {
	return m.call(ctx, MethodSelectItem, req)
}

// Display implements Main.
func (m RPCMain) Display(ctx context.Context, req ItemRequest) (ActionResult, error) {
	return m.call(ctx, MethodDisplayItem, req)
}

// Stop implements Main.
func (m RPCMain) Stop(ctx context.Context, req ItemRequest) (ActionResult, error) {
	return m.call(ctx, MethodStopItem, req)
}

// Thumbnail implements Main.
func (m RPCMain) Thumbnail(ctx context.Context, req ThumbnailRequest) (ThumbnailResult, error) {
	var res ThumbnailResult
	if err := m.Conn.Call(ctx, MethodThumbnail, req, &res); err != nil {
		return ThumbnailResult{}, err
	}
	return res, nil
}

// BibleQuery implements Main.
func (m RPCMain) BibleQuery(ctx context.Context, req BibleRequest) (BibleQueryResult, error) {
	var res BibleQueryResult
	if err := m.Conn.Call(ctx, MethodBibleQuery, req, &res); err != nil {
		return BibleQueryResult{}, err
	}
	return res, nil
}

// BibleAct implements Main.
func (m RPCMain) BibleAct(ctx context.Context, req BibleRequest) (ActionResult, error) {
	var res ActionResult
	if err := m.Conn.Call(ctx, MethodBibleAct, req, &res); err != nil {
		return ActionResult{}, err
	}
	return res, nil
}

// SlidesQuery implements Main.
func (m RPCMain) SlidesQuery(ctx context.Context, req SlidesRequest) (SlidesQueryResult, error) {
	var res SlidesQueryResult
	if err := m.Conn.Call(ctx, MethodSlidesQuery, req, &res); err != nil {
		return SlidesQueryResult{}, err
	}
	return res, nil
}

// SlidesAct implements Main.
func (m RPCMain) SlidesAct(ctx context.Context, req SlidesRequest) (ActionResult, error) {
	var res ActionResult
	if err := m.Conn.Call(ctx, MethodSlidesAct, req, &res); err != nil {
		return ActionResult{}, err
	}
	return res, nil
}

// Notify enqueues an event on the bounded RPC output queue.
func (m RPCMain) Notify(method string, params any) error {
	return m.Conn.Notify(method, params)
}
