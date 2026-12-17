package host

import (
	"bytes"
	"context"
	"fmt"
	"golang.org/x/image/webp"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func testRenderPipe(t *testing.T) *slidePipe {
	t.Helper()
	binary := os.Getenv("EMS_TEST_PPTX_RPC")
	if binary == "" {
		t.Skip("set EMS_TEST_PPTX_RPC to the built PowerPoint renderer")
	}
	p := &slidePipe{binary: binary, slot: make(chan struct{}, 1)}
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
	p := &slidePipe{binary: exe, args: []string{"-test.run=^TestSlidePipeCancellationReleasesWorker$"}, slot: make(chan struct{}, 1)}
	defer p.close()
	ctx, cancel := context.WithTimeout(t.Context(), 250*time.Millisecond)
	defer cancel()
	if _, err := p.render(ctx, "slide.render", "stuck.pptx", 0); err != context.DeadlineExceeded {
		t.Fatalf("expected timeout, got %v", err)
	}
	if p.cmd != nil || len(p.slot) != 0 || p.nextID != 1 {
		t.Fatal("timed-out request retained its process or pipe slot")
	}
}
