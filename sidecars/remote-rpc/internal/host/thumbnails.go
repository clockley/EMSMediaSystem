package host

import (
	"context"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"emsmediasystem/remote-rpc/internal/protocol"
)

const (
	thumbnailCacheLimit    = 120
	thumbnailMaxConcurrent = 4
)

var errThumbnailUnavailable = errors.New("thumbnail unavailable")
var errThumbnailBusy = errors.New("thumbnail busy")

type thumbnailKey struct {
	token string
	page  int
}
type cachedThumbnail struct {
	result ThumbnailResult
	used   uint64
}
type thumbnailLoad struct {
	done   chan struct{}
	result ThumbnailResult
	err    error
}
type thumbnailCache struct {
	mu      sync.Mutex
	clock   uint64
	entries map[thumbnailKey]cachedThumbnail
	pending map[thumbnailKey]*thumbnailLoad
}

func newThumbnailCache() *thumbnailCache {
	return &thumbnailCache{entries: make(map[thumbnailKey]cachedThumbnail), pending: make(map[thumbnailKey]*thumbnailLoad)}
}

func currentVersion(path, version string) bool {
	if !filepath.IsAbs(path) || version == "" {
		return false
	}
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular() && fmt.Sprintf("%d:%d", info.ModTime().UnixNano(), info.Size()) == version
}

// One load per token/page. File IO and encoding never hold the cache mutex.
func (c *thumbnailCache) get(ctx context.Context, key thumbnailKey, load func() (ThumbnailResult, error)) (ThumbnailResult, error) {
	c.mu.Lock()
	if p := c.pending[key]; p != nil {
		c.mu.Unlock()
		select {
		case <-p.done:
			// The owner may have disconnected, lost approval, or requested a
			// different item sharing this token. Retry with the waiter's own RPC.
			if p.err != nil {
				return ThumbnailResult{}, errThumbnailBusy
			}
			return p.result, nil
		case <-ctx.Done():
			return ThumbnailResult{}, ctx.Err()
		}
	}
	p := &thumbnailLoad{done: make(chan struct{})}
	c.pending[key] = p
	entry := c.entries[key]
	c.mu.Unlock()
	if currentVersion(entry.result.SourcePath, entry.result.Version) {
		p.result = entry.result
	} else {
		p.result, p.err = load()
	}
	c.mu.Lock()
	delete(c.pending, key)
	delete(c.entries, key)
	if p.err == nil && p.result.Version != "" && p.result.SourcePath != "" {
		if len(c.entries) >= thumbnailCacheLimit {
			var oldest thumbnailKey
			var age uint64 = math.MaxUint64
			for k, v := range c.entries {
				if v.used < age {
					oldest, age = k, v.used
				}
			}
			delete(c.entries, oldest)
		}
		c.clock++
		c.entries[key] = cachedThumbnail{result: p.result, used: c.clock}
	}
	close(p.done)
	c.mu.Unlock()
	return p.result, p.err
}

// Only main supplies local paths. A phone supplies an item ID and page index.
func (s *Service) loadThumbnail(ctx context.Context, req ThumbnailRequest, token string) (ThumbnailResult, error) {
	select {
	case s.thumbnailSlots <- struct{}{}:
		defer func() { <-s.thumbnailSlots }()
	default:
		return ThumbnailResult{}, errThumbnailBusy
	}
	res, err := s.cfg.Main.Thumbnail(ctx, req)
	if err != nil {
		return ThumbnailResult{}, err
	}
	if res.Thumb != token || !currentVersion(res.SourcePath, res.Version) {
		return ThumbnailResult{}, errThumbnailUnavailable
	}
	if err := ctx.Err(); err != nil {
		return ThumbnailResult{}, err
	}
	if s.renderer == nil {
		return ThumbnailResult{}, errThumbnailUnavailable
	}
	method, path := "image.encode", res.ImagePath
	if res.SlideSource {
		ext := strings.ToLower(filepath.Ext(res.SourcePath))
		if ext != ".pptx" && ext != ".ppt" {
			return ThumbnailResult{}, errThumbnailUnavailable
		}
		method, path = "slide.render", res.SourcePath
	} else if !filepath.IsAbs(path) || req.Index != 0 {
		return ThumbnailResult{}, errThumbnailUnavailable
	}
	res.Data, err = s.renderer.render(ctx, method, path, req.Index)
	if ctx.Err() != nil {
		return ThumbnailResult{}, ctx.Err()
	}
	if errors.Is(err, errThumbnailBusy) {
		return ThumbnailResult{}, errThumbnailBusy
	}
	if err != nil || !currentVersion(res.SourcePath, res.Version) {
		return ThumbnailResult{}, errThumbnailUnavailable
	}
	return res, nil
}

// Caller holds s.mu. The same checks apply to hits and newly rendered images.
func (s *Service) thumbnailToken(lp *livePeer, msg protocol.Client) string {
	if s.peers[lp.peerID] != lp || s.revoked[lp.peerID] || s.devices[lp.deviceID].Status != "approved" {
		return ""
	}
	for _, item := range s.state.Items {
		if item.ID == msg.ItemID && (msg.Index == 0 || item.Kind == protocol.KindSlides) {
			return item.Thumb
		}
	}
	return ""
}

func (s *Service) runThumbnail(lp *livePeer, msg protocol.Client) {
	select {
	case lp.thumbQueries <- struct{}{}:
		defer func() { <-lp.thumbQueries }()
	default:
		s.send(lp, protocol.Error(msg.RequestID, protocol.CodeBusy, "Busy. Try again."))
		return
	}
	s.mu.Lock()
	token, cache := s.thumbnailToken(lp, msg), s.thumbnails
	s.mu.Unlock()
	if token == "" || cache == nil {
		s.send(lp, protocol.Error(msg.RequestID, protocol.CodeNotFound, "No thumbnail for that item."))
		return
	}
	ctx, cancel := context.WithTimeout(lp.ctx, s.cfg.ActionLimit)
	defer cancel()
	req := ThumbnailRequest{DeviceID: lp.deviceID, ItemID: msg.ItemID, Index: msg.Index}
	res, err := cache.get(ctx, thumbnailKey{token, msg.Index}, func() (ThumbnailResult, error) { return s.loadThumbnail(ctx, req, token) })
	if lp.ctx.Err() != nil {
		return
	}
	if err != nil {
		code, text := mapActionError(err)
		if errors.Is(err, errThumbnailUnavailable) {
			code, text = protocol.CodeNotFound, "No thumbnail for that item."
		}
		if errors.Is(err, errThumbnailBusy) || errors.Is(err, context.DeadlineExceeded) {
			code, text = protocol.CodeBusy, "Busy. Try again."
		}
		s.send(lp, protocol.Error(msg.RequestID, code, text))
		return
	}
	reply := protocol.Thumbnail(msg, token, res.Data)
	// Linearize the final authorization/token check with the nonblocking channel
	// write. Close outside the lock because peer teardown calls back into host.
	s.mu.Lock()
	if cache != s.thumbnails || s.peers[lp.peerID] != lp || lp.ctx.Err() != nil {
		s.mu.Unlock()
		return
	}
	var sendErr error
	if s.thumbnailToken(lp, msg) != token || reply == nil {
		sendErr = lp.conn.SendText(protocol.Error(msg.RequestID, protocol.CodeNotFound, "No thumbnail for that item."))
	} else {
		sendErr = lp.conn.SendBinary(reply)
	}
	s.mu.Unlock()
	if sendErr != nil {
		lp.conn.Close()
	}
}
