package host

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"image/jpeg"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestDirectSlidePipe(t *testing.T) {
	binary := os.Getenv("EMS_TEST_PPTX_RPC")
	if binary == "" {
		t.Skip("set EMS_TEST_PPTX_RPC to the built PowerPoint renderer")
	}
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
		if req.Mode != "source" || !req.DirectSlides {
			t.Fatal("unexpected fallback")
		}
		return ThumbnailResult{Thumb: thumbToken, SlideSource: true, SourcePath: path, Version: version}, nil
	}}
	s := New(Config{Main: main})
	p := &slidePipe{binary: binary, slot: make(chan struct{}, 1)}
	s.slides = p
	t.Cleanup(p.close)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	load := func(index int) string {
		res, err := s.loadThumbnail(ctx, ThumbnailRequest{Mode: "source", Index: index}, thumbToken)
		if err != nil {
			t.Fatal(err)
		}
		data, err := base64.StdEncoding.DecodeString(res.Data)
		if err != nil || len(data) > 24*1024 {
			t.Fatal("invalid slide payload")
		}
		if _, err := jpeg.Decode(bytes.NewReader(data)); err != nil {
			t.Fatal(err)
		}
		return res.Data
	}
	first := load(0)
	child := p.cmd
	if load(1) == first || p.cmd != child {
		t.Fatal("expected distinct slides from one process")
	}
	if _, err := p.render(ctx, path, 999); err == nil {
		t.Fatal("missing slide accepted")
	}
	if load(0) != first || p.cmd != child {
		t.Fatal("error broke framing")
	}
	p.close()
	if child.ProcessState == nil {
		t.Fatal("renderer was not reaped")
	}
}

func TestSlidePipeFallbackAndFrameLimit(t *testing.T) {
	if _, err := readSlideField(bytes.NewReader([]byte{255, 255, 255, 255}), 24576); err == nil {
		t.Fatal("oversized frame accepted")
	}
	path := filepath.Join(t.TempDir(), "fallback.pptx")
	res := writeThumbFixture(t, path, 5, 5, false)
	res.ImagePath = ""
	main := &fakeMain{thumbnailFunc: func(ctx context.Context, req ThumbnailRequest) (ThumbnailResult, error) {
		if req.Mode == "source" {
			res.SlideSource = true
		} else {
			if req.Mode != "render" || req.DirectSlides {
				t.Fatal("invalid fallback mode")
			}
			res.SlideSource = false
			res.MIME, res.Data = "image/jpeg", "/9j/4AAQ"
		}
		return res, nil
	}}
	s := New(Config{Main: main})
	s.slides = &slidePipe{binary: filepath.Join(t.TempDir(), "absent"), slot: make(chan struct{}, 1)}
	got, err := s.loadThumbnail(t.Context(), ThumbnailRequest{Mode: "source"}, thumbToken)
	if err != nil || got.Data != "/9j/4AAQ" {
		t.Fatalf("fallback failed: %v", err)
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
	if _, err := p.render(ctx, "stuck.pptx", 0); err != context.DeadlineExceeded {
		t.Fatalf("expected timeout, got %v", err)
	}
	if p.cmd != nil || len(p.slot) != 0 || p.nextID != 1 {
		t.Fatal("timed-out request retained its process or pipe slot")
	}
}
