package host

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"emsmediasystem/remote-rpc/internal/protocol"
)

type thumbnailRenderer interface {
	render(ctx context.Context, method, path string, index int) ([]byte, error)
	close()
}

type slideResult struct {
	data []byte
	err  error
}

// One child keeps the parsed deck warm. Its workers can finish in any order,
// so serialize only the writes and dispatch complete frames by JSON-RPC ID.
type slidePipe struct {
	binary      string
	args        []string
	cancelGrace time.Duration

	mu          sync.Mutex
	wg          sync.WaitGroup
	cmd         *exec.Cmd
	nextID      uint64
	writes      chan map[string]any
	pending     map[uint64]chan slideResult
	cancelling  map[uint64]struct{}
	cancelTimer *time.Timer
	timedOut    bool
}

func newSlidePipe() thumbnailRenderer {
	exe, err := os.Executable()
	if err != nil || !strings.HasPrefix(filepath.Base(exe), "remote-rpc-") {
		return nil
	}
	bin := filepath.Dir(exe)
	name := strings.Replace(filepath.Base(exe), "remote-rpc-", "pptx-thumbnail-rpc-", 1)
	binary := filepath.Join(bin, name)
	if info, err := os.Stat(binary); err != nil || !info.Mode().IsRegular() {
		return nil
	}
	p := &slidePipe{binary: binary}
	root := filepath.Dir(bin)
	for _, dir := range []string{filepath.Join(root, "app.asar.unpacked"), root, filepath.Dir(root)} {
		fonts := filepath.Join(dir, "fonts", "OfficeFallbacks")
		if info, err := os.Stat(fonts); err == nil && info.IsDir() {
			p.args = append(p.args, "--font-dir", fonts)
			break
		}
	}
	return p
}

func (p *slidePipe) grace() time.Duration {
	if p.cancelGrace > 0 {
		return p.cancelGrace
	}
	return 2 * time.Second
}

func (p *slidePipe) startLocked() error {
	inR, inW, err := os.Pipe()
	if err != nil {
		return err
	}
	outR, outW, err := os.Pipe()
	if err != nil {
		_ = inR.Close()
		_ = inW.Close()
		return err
	}
	cmd := exec.Command(p.binary, p.args...)
	hideSlideWindow(cmd)
	cmd.Stdin = inR
	cmd.Stdout = outW
	if err := cmd.Start(); err != nil {
		_ = inR.Close()
		_ = inW.Close()
		_ = outR.Close()
		_ = outW.Close()
		return err
	}
	_ = inR.Close()
	_ = outW.Close()

	p.cmd = cmd
	p.pending = make(map[uint64]chan slideResult)
	p.cancelling = make(map[uint64]struct{})
	p.timedOut = false
	// Leave room for a cancellation per outstanding request. A blocked child
	// must never hold the mutex or prevent the deadline from killing it.
	writes := make(chan map[string]any, 2*thumbnailMaxConcurrent)
	p.writes = writes
	p.wg.Add(2)
	go func() {
		defer p.wg.Done()
		defer inW.Close()
		encoder := json.NewEncoder(inW)
		for msg := range writes {
			if err := encoder.Encode(msg); err != nil {
				p.mu.Lock()
				if p.cmd == cmd {
					p.resetLocked(err)
				}
				p.mu.Unlock()
				return
			}
		}
	}()
	go func() {
		defer p.wg.Done()
		defer func() {
			_ = outR.Close()
			_ = cmd.Wait()
		}()
		p.readReplies(cmd, outR)
	}()
	return nil
}

func (p *slidePipe) resetLocked(err error) {
	if p.cmd == nil {
		return
	}
	if p.cancelTimer != nil {
		p.cancelTimer.Stop()
		p.cancelTimer = nil
	}
	close(p.writes)
	_ = p.cmd.Process.Kill()
	for _, result := range p.pending {
		result <- slideResult{err: err}
	}
	p.cmd, p.writes, p.pending, p.cancelling = nil, nil, nil, nil
	p.timedOut = false
}

func (p *slidePipe) close() {
	p.mu.Lock()
	p.resetLocked(context.Canceled)
	p.mu.Unlock()
	p.wg.Wait()
}

func (p *slidePipe) render(ctx context.Context, method, path string, index int) ([]byte, error) {
	params := map[string]any{
		"path": path, "format": "webp", "maxWidth": protocol.MaxThumbWidth,
		"maxHeight": protocol.MaxThumbHeight, "maxBytes": protocol.MaxThumbBytes,
		"background": "white", "priority": "high",
	}
	if method == "slide.render" {
		params["slideIndex"] = index
	}
	id, result, err := p.submit(ctx, method, params)
	if err != nil {
		return nil, err
	}
	select {
	case reply := <-result:
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return reply.data, reply.err
	case <-ctx.Done():
		p.cancel(id, errors.Is(ctx.Err(), context.DeadlineExceeded))
		return nil, ctx.Err()
	}
}

func (p *slidePipe) submit(ctx context.Context, method string, params map[string]any) (uint64, <-chan slideResult, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return 0, nil, err
	}
	if p.cmd == nil {
		if err := p.startLocked(); err != nil {
			return 0, nil, err
		}
	}
	if len(p.pending)+len(p.cancelling) >= thumbnailMaxConcurrent {
		return 0, nil, errThumbnailBusy
	}
	p.nextID++
	id := p.nextID
	result := make(chan slideResult, 1)
	select {
	case p.writes <- map[string]any{"jsonrpc": "2.0", "method": method, "id": id, "params": []any{params}}:
		p.pending[id] = result
		return id, result, nil
	default:
		return 0, nil, errThumbnailBusy
	}
}

func (p *slidePipe) cancel(id uint64, timedOut bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.pending[id] == nil {
		return
	}
	delete(p.pending, id)
	if len(p.pending) == 0 {
		// A lone stuck rasterizer must not block the next request.
		p.resetLocked(context.Canceled)
		return
	}
	if timedOut {
		p.timedOut = true
	}
	p.cancelling[id] = struct{}{}
	if p.cancelTimer == nil {
		cmd := p.cmd
		var timer *time.Timer
		timer = time.AfterFunc(p.grace(), func() {
			p.mu.Lock()
			defer p.mu.Unlock()
			if p.cmd == cmd && p.cancelTimer == timer && len(p.cancelling) > 0 {
				p.resetLocked(context.DeadlineExceeded)
			}
		})
		p.cancelTimer = timer
	}
	select {
	case p.writes <- map[string]any{"jsonrpc": "2.0", "method": "cancel", "params": []any{map[string]any{"id": id}}}:
	default:
		p.resetLocked(context.Canceled)
	}
}

func (p *slidePipe) readReplies(cmd *exec.Cmd, out io.Reader) {
	for {
		id, result, err := readSlideReply(out)
		p.mu.Lock()
		if p.cmd != cmd {
			p.mu.Unlock()
			return
		}
		if err == nil && (id == 0 || id > p.nextID) {
			err = errors.New("invalid slide response id")
		}
		if err != nil {
			p.resetLocked(err)
			p.mu.Unlock()
			return
		}
		// Drain the entire frame even when its caller has disconnected.
		if waiter := p.pending[id]; waiter != nil {
			delete(p.pending, id)
			waiter <- result
			if len(p.pending) == 0 && len(p.cancelling) > 0 && p.timedOut {
				p.resetLocked(context.DeadlineExceeded)
				p.mu.Unlock()
				return
			}
		} else {
			delete(p.cancelling, id)
			if len(p.cancelling) == 0 {
				p.timedOut = false
				if p.cancelTimer != nil {
					p.cancelTimer.Stop()
					p.cancelTimer = nil
				}
			}
		}
		p.mu.Unlock()
	}
}

func readSlideReply(out io.Reader) (uint64, slideResult, error) {
	meta, err := readSlideField(out, 1<<20)
	if err != nil {
		return 0, slideResult{}, err
	}
	var reply struct {
		ID     uint64
		Result struct{ MIME string }
		Error  *struct{ Code int }
	}
	if json.Unmarshal(meta, &reply) != nil {
		return 0, slideResult{}, errors.New("invalid slide response")
	}
	data, err := readSlideField(out, protocol.MaxThumbBytes)
	if err != nil {
		return 0, slideResult{}, err
	}
	if reply.Error != nil {
		if reply.Error.Code == -32001 {
			return reply.ID, slideResult{err: errThumbnailBusy}, nil
		}
		return reply.ID, slideResult{err: errThumbnailUnavailable}, nil
	}
	if reply.Result.MIME != "image/webp" || !protocol.ValidThumbnail(data) {
		return reply.ID, slideResult{err: errThumbnailUnavailable}, nil
	}
	return reply.ID, slideResult{data: data}, nil
}

func readSlideField(r io.Reader, limit int) ([]byte, error) {
	var size uint32
	if err := binary.Read(r, binary.BigEndian, &size); err != nil {
		return nil, err
	}
	if size > uint32(limit) {
		return nil, errors.New("oversized slide response")
	}
	data := make([]byte, size)
	_, err := io.ReadFull(r, data)
	return data, err
}
