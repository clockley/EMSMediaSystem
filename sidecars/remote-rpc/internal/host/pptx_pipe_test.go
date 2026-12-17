package host

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/image/webp"
)

func testRenderPipe(t *testing.T) *slidePipe {
	t.Helper()
	binary := os.Getenv("EMS_TEST_PPTX_RPC")
	if binary == "" {
		t.Skip("set EMS_TEST_PPTX_RPC to the built PowerPoint renderer")
	}
	p := &slidePipe{binary: binary}
	t.Cleanup(p.close)
	return p
}

func TestDirectSlidePipe(t *testing.T) {
	p := testRenderPipe(t)
	path, err := filepath.Abs("../../../../tests/fixtures/impress/builds.pptx")
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	version := fmt.Sprintf("%d:%d", info.ModTime().UnixNano(), info.Size())
	main := &fakeMain{thumbnailFunc: func(ctx context.Context, req ThumbnailRequest) (ThumbnailResult, error) {
		return ThumbnailResult{Thumb: thumbToken, SlideSource: true, SourcePath: path, Version: version}, nil
	}}
	s := New(Config{Main: main})
	s.renderer = p
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	load := func(index int) []byte {
		res, err := s.loadThumbnail(ctx, ThumbnailRequest{Index: index}, thumbToken)
		if err != nil {
			t.Fatal(err)
		}
		if len(res.Data) > 24*1024 {
			t.Fatal("invalid slide payload")
		}
		if _, err := webp.Decode(bytes.NewReader(res.Data)); err != nil {
			t.Fatal(err)
		}
		return res.Data
	}
	first := load(0)
	child := p.cmd
	if bytes.Equal(load(1), first) || p.cmd != child {
		t.Fatal("expected distinct slides from one process")
	}
	if _, err := p.render(ctx, "slide.render", path, 999); err == nil {
		t.Fatal("missing slide accepted")
	}
	if !bytes.Equal(load(0), first) || p.cmd != child {
		t.Fatal("error broke framing")
	}
	p.close()
	if child.ProcessState == nil {
		t.Fatal("renderer was not reaped")
	}
}

func TestSlidePipeFrameLimit(t *testing.T) {
	if _, err := readSlideField(bytes.NewReader([]byte{255, 255, 255, 255}), 24576); err == nil {
		t.Fatal("oversized frame accepted")
	}
}

func TestSlidePipeFourRequestsOutOfOrder(t *testing.T) {
	if os.Getenv("EMS_TEST_REORDER_SLIDES") == "1" {
		// Withhold every response until all four requests reach this process.
		decoder := json.NewDecoder(os.Stdin)
		var ids [4]uint64
		for range ids {
			var req struct {
				ID     uint64
				Params []struct{ SlideIndex int }
			}
			if decoder.Decode(&req) != nil || len(req.Params) != 1 {
				os.Exit(1)
			}
			ids[req.Params[0].SlideIndex] = req.ID
		}
		write := func(index int) {
			meta := fmt.Sprintf(`{"id":%d,"result":{"mime":"image/webp"}}`, ids[index])
			data := testWebP
			if index == 2 {
				meta = fmt.Sprintf(`{"id":%d,"error":{"code":-32000}}`, ids[index])
				data = nil
			}
			for _, field := range [][]byte{[]byte(meta), data} {
				_ = binary.Write(os.Stdout, binary.BigEndian, uint32(len(field)))
				_, _ = os.Stdout.Write(field)
			}
		}
		write(3)
		var cancel struct {
			Method string
			Params []struct{ ID uint64 }
		}
		if decoder.Decode(&cancel) != nil || cancel.Method != "cancel" || len(cancel.Params) != 1 || cancel.Params[0].ID != ids[0] {
			os.Exit(1)
		}
		write(0) // a late response must not be delivered to another caller
		write(2)
		write(1)
		os.Exit(0)
	}
	t.Setenv("EMS_TEST_REORDER_SLIDES", "1")
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	p := &slidePipe{binary: exe, args: []string{"-test.run=^TestSlidePipeFourRequestsOutOfOrder$"}}
	defer p.close()
	ctx, stop := context.WithTimeout(t.Context(), 5*time.Second)
	defer stop()
	first, cancel := context.WithCancel(ctx)
	defer cancel()
	var results [4]chan slideResult
	for index := range results {
		results[index] = make(chan slideResult, 1)
		go func() {
			request := ctx
			if index == 0 {
				request = first
			}
			data, err := p.render(request, "slide.render", "deck.pptx", index)
			results[index] <- slideResult{data, err}
		}()
	}
	if reply := <-results[3]; reply.err != nil || !bytes.Equal(reply.data, testWebP) {
		t.Fatalf("fourth request could not finish first: %v", reply.err)
	}
	cancel()
	if reply := <-results[0]; reply.err != context.Canceled {
		t.Fatalf("first request: %v", reply.err)
	}
	if reply := <-results[2]; reply.err != errThumbnailUnavailable {
		t.Fatalf("third request: %v", reply.err)
	}
	if reply := <-results[1]; reply.err != nil || !bytes.Equal(reply.data, testWebP) {
		t.Fatalf("second request: %v", reply.err)
	}
}

func TestSlidePipeCancellationReleasesWorker(t *testing.T) {
	if os.Getenv("EMS_TEST_BLOCK_SLIDE") == "1" {
		// Wait for the renderer request, then simulate a stuck rasterizer.
		var start [1]byte
		if _, err := os.Stdin.Read(start[:]); err == nil {
			time.Sleep(30 * time.Second)
		}
		return
	}
	t.Setenv("EMS_TEST_BLOCK_SLIDE", "1")
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	p := &slidePipe{binary: exe, args: []string{"-test.run=^TestSlidePipeCancellationReleasesWorker$"}}
	defer p.close()
	ctx, cancel := context.WithTimeout(t.Context(), 250*time.Millisecond)
	defer cancel()
	if _, err := p.render(ctx, "slide.render", "stuck.pptx", 0); err != context.DeadlineExceeded {
		t.Fatalf("expected timeout, got %v", err)
	}
	if p.cmd != nil || len(p.pending) != 0 || p.nextID != 1 {
		t.Fatal("timed-out request retained its process or pipe slot")
	}
}

func TestSlidePipeStuckCancelAlongsideActiveRequestResetsChild(t *testing.T) {
	if os.Getenv("EMS_TEST_PARTIAL_STUCK_SLIDE") == "1" {
		// Slide 0 wedges forever (ignores cancel); slide 1 replies after cancel arrives.
		decoder := json.NewDecoder(os.Stdin)
		var ids [2]uint64
		for range ids {
			var req struct {
				ID     uint64
				Params []struct{ SlideIndex int }
			}
			if decoder.Decode(&req) != nil || len(req.Params) != 1 {
				os.Exit(1)
			}
			ids[req.Params[0].SlideIndex] = req.ID
		}
		var cancel struct {
			Method string
			Params []struct{ ID uint64 }
		}
		if decoder.Decode(&cancel) != nil || cancel.Method != "cancel" || len(cancel.Params) != 1 || cancel.Params[0].ID != ids[0] {
			os.Exit(1)
		}
		meta := []byte(fmt.Sprintf(`{"id":%d,"result":{"mime":"image/webp"}}`, ids[1]))
		for _, field := range [][]byte{meta, testWebP} {
			_ = binary.Write(os.Stdout, binary.BigEndian, uint32(len(field)))
			_, _ = os.Stdout.Write(field)
		}
		time.Sleep(30 * time.Second)
		return
	}
	t.Setenv("EMS_TEST_PARTIAL_STUCK_SLIDE", "1")
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	p := &slidePipe{
		binary:      exe,
		args:        []string{"-test.run=^TestSlidePipeStuckCancelAlongsideActiveRequestResetsChild$"},
		cancelGrace: 60 * time.Millisecond,
	}
	defer p.close()
	ctx, stop := context.WithTimeout(t.Context(), 5*time.Second)
	defer stop()
	stuckCtx, cancelStuck := context.WithCancel(ctx)
	defer cancelStuck()

	stuckRes := make(chan error, 1)
	healthyRes := make(chan slideResult, 1)
	go func() {
		_, err := p.render(stuckCtx, "slide.render", "deck.pptx", 0)
		stuckRes <- err
	}()
	go func() {
		data, err := p.render(ctx, "slide.render", "deck.pptx", 1)
		healthyRes <- slideResult{data, err}
	}()

	eventually(t, "both requests submitted", func() bool {
		p.mu.Lock()
		defer p.mu.Unlock()
		return len(p.pending) == 2
	})
	cancelStuck()
	if err := <-stuckRes; err != context.Canceled {
		t.Fatalf("stuck request: %v", err)
	}
	if reply := <-healthyRes; reply.err != nil || !bytes.Equal(reply.data, testWebP) {
		t.Fatalf("healthy sibling request failed: %v", reply.err)
	}
	eventually(t, "wedged cancelled worker reaped", func() bool {
		p.mu.Lock()
		defer p.mu.Unlock()
		return p.cmd == nil && len(p.cancelling) == 0
	})
}
