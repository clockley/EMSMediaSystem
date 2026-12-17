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

	"emsmediasystem/remote-rpc/internal/protocol"
)

type thumbnailRenderer interface {
	render(ctx context.Context, method, path string, index int) ([]byte, error)
	close()
}

// One request owns both directions of the pipe until its entire frame is read.
// The renderer serializes slides from the same deck and retains its parsed deck.
type slidePipe struct {
	binary string
	args   []string
	slot   chan struct{}
	cmd    *exec.Cmd
	input  *json.Encoder
	output io.Reader
	nextID uint64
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
	p := &slidePipe{binary: binary, slot: make(chan struct{}, 1)}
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

func (p *slidePipe) start() error {
	cmd := exec.Command(p.binary, p.args...)
	hideSlideWindow(cmd)
	in, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		in.Close()
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	p.cmd, p.input, p.output = cmd, json.NewEncoder(in), out
	return nil
}

func (p *slidePipe) reset() {
	if p.cmd != nil {
		_ = p.cmd.Process.Kill()
		_ = p.cmd.Wait()
		p.cmd, p.input, p.output = nil, nil, nil
	}
}

func (p *slidePipe) close() {
	p.slot <- struct{}{}
	p.reset()
	<-p.slot
}

func (p *slidePipe) render(ctx context.Context, method, path string, index int) ([]byte, error) {
	select {
	case p.slot <- struct{}{}:
		defer func() { <-p.slot }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if p.cmd == nil {
		if err := p.start(); err != nil {
			return nil, err
		}
	}
	// Interrupt blocked pipe I/O on disconnect. A partial frame cannot be
	// reused, and the callback must only ever kill this particular process.
	process := p.cmd.Process
	stop := context.AfterFunc(ctx, func() { _ = process.Kill() })
	data, err := p.exchange(method, path, index)
	if !stop() || (err != nil && !errors.Is(err, errThumbnailUnavailable)) {
		p.reset()
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	return data, err
}

func (p *slidePipe) exchange(method, path string, index int) ([]byte, error) {
	p.nextID++
	params := map[string]any{
		"path": path, "format": "webp", "maxWidth": protocol.MaxThumbWidth,
		"maxHeight": protocol.MaxThumbHeight, "maxBytes": protocol.MaxThumbBytes,
		"background": "white", "priority": "high",
	}
	if method == "slide.render" {
		params["slideIndex"] = index
	}
	err := p.input.Encode(map[string]any{
		"jsonrpc": "2.0", "method": method, "id": p.nextID, "params": []any{params},
	})
	if err != nil {
		return nil, err
	}
	meta, err := readSlideField(p.output, 1<<20)
	if err != nil {
		return nil, err
	}
	var reply struct {
		ID     uint64
		Result struct{ MIME string }
		Error  json.RawMessage
	}
	if json.Unmarshal(meta, &reply) != nil || reply.ID != p.nextID {
		return nil, errors.New("invalid slide response")
	}
	data, err := readSlideField(p.output, protocol.MaxThumbBytes)
	if err != nil {
		return nil, err
	}
	if len(reply.Error) != 0 || reply.Result.MIME != "image/webp" || !protocol.ValidThumbnail(data) {
		return nil, errThumbnailUnavailable
	}
	return data, nil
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
