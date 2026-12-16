package host

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"math/rand"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"

	"emsmediasystem/remote-rpc/internal/protocol"
)

func writeThumbFixture(t *testing.T, path string, w, h int, noisy bool) ThumbnailResult {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	if noisy {
		r := rand.New(rand.NewSource(1))
		for y := 0; y < h; y++ {
			for x := 0; x < w; x++ {
				img.SetRGBA(x, y, color.RGBA{uint8(r.Intn(256)), uint8(r.Intn(256)), uint8(r.Intn(256)), 255})
			}
		}
	}
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := png.Encode(f, img); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	return ThumbnailResult{Thumb: thumbToken, ImagePath: path, SourcePath: path, Version: fmt.Sprintf("%d:%d", info.ModTime().UnixNano(), info.Size())}
}

func TestRemoteJPEGBoxAndBudget(t *testing.T) {
	for _, tc := range []struct {
		w, h, wantW, wantH int
		noisy              bool
	}{{1280, 720, 384, 216, false}, {100, 400, 54, 216, false}, {50, 20, 50, 20, false}, {384, 216, 192, 108, true}} {
		path := filepath.Join(t.TempDir(), "image.png")
		writeThumbFixture(t, path, tc.w, tc.h, tc.noisy)
		data, err := encodeThumbnail(path)
		if err != nil {
			t.Fatal(err)
		}
		raw, err := base64.StdEncoding.DecodeString(data)
		if err != nil || len(raw) > 24*1024 {
			t.Fatalf("JPEG payload %d: %v", len(raw), err)
		}
		cfg, err := jpeg.DecodeConfig(bytes.NewReader(raw))
		if err != nil || cfg.Width != tc.wantW || cfg.Height != tc.wantH {
			t.Fatalf("input %dx%d: got %dx%d: %v", tc.w, tc.h, cfg.Width, cfg.Height, err)
		}
	}
}

func TestGoThumbnailCacheChecksFileVersionAndBypassesMain(t *testing.T) {
	r := newRig(t)
	r.pushRich(1, 1, "", "", nil)
	p, _ := r.pairAndConnect()
	hello(r, p)
	path := filepath.Join(t.TempDir(), "private-source.png")
	request := func(id string) map[string]any {
		r.say(p, fmt.Sprintf(`{"v":1,"type":"thumbnail.get","requestId":"%s","itemId":"vid1"}`, id))
		eventually(t, "thumbnail "+id, func() bool { return p.lastOf("thumbnail")["requestId"] == id })
		return p.lastOf("thumbnail")
	}
	set := func(w int) {
		fixture := writeThumbFixture(t, path, w, 10, false)
		r.main.mu.Lock()
		r.main.thumbResult = fixture
		r.main.mu.Unlock()
	}
	set(10)
	a := request("a")
	b := request("b")
	if a["data"] != b["data"] || strings.Contains(fmt.Sprint(b), path) {
		t.Fatal("cache response changed or exposed the path")
	}
	set(30)
	c := request("c")
	if c["data"] == a["data"] {
		t.Fatal("served stale thumbnail")
	}
	r.main.mu.Lock()
	defer r.main.mu.Unlock()
	if len(r.main.thumbReqs) != 2 || r.main.thumbReqs[0].Mode != "source" {
		t.Fatalf("main requests: %+v", r.main.thumbReqs)
	}
}

func TestThumbnailRechecksScheduleAfterRender(t *testing.T) {
	r := newRig(t)
	r.pushRich(1, 1, "", "", nil)
	p, _ := r.pairAndConnect()
	hello(r, p)
	started, release := make(chan struct{}), make(chan struct{})
	r.main.mu.Lock()
	r.main.thumbnailFunc = func(ctx context.Context, req ThumbnailRequest) (ThumbnailResult, error) {
		close(started)
		select {
		case <-release:
		case <-ctx.Done():
			return ThumbnailResult{}, ctx.Err()
		}
		return ThumbnailResult{Thumb: thumbToken, Data: "/9j/4AAQ", MIME: "image/jpeg"}, nil
	}
	r.main.mu.Unlock()
	r.say(p, `{"v":1,"type":"thumbnail.get","requestId":"old","itemId":"vid1"}`)
	<-started
	items := richItems()
	items[1].Thumb = "aaaaaaaaaaaaaaaa"
	if err := r.svc.UpdateState(StateUpdate{ScheduleRevision: 2, StateRevision: 2, Items: items}); err != nil {
		t.Fatal(err)
	}
	close(release)
	eventually(t, "stale render rejected", sawError(p, protocol.CodeNotFound))
	if p.lastOf("thumbnail") != nil {
		t.Fatal("sent replaced item")
	}
}

func TestThumbnailDecoderFallbackAndGlobalLimit(t *testing.T) {
	r := newRig(t)
	path := filepath.Join(t.TempDir(), "source")
	if err := os.WriteFile(path, []byte("renderer-only"), 0600); err != nil {
		t.Fatal(err)
	}
	info, _ := os.Stat(path)
	r.main.thumbnailFunc = func(ctx context.Context, req ThumbnailRequest) (ThumbnailResult, error) {
		res := ThumbnailResult{Thumb: thumbToken, SourcePath: path, Version: fmt.Sprintf("%d:%d", info.ModTime().UnixNano(), info.Size())}
		if req.Mode == "source" {
			res.ImagePath = path
		} else if req.Mode == "render" {
			res.MIME, res.Data = "image/jpeg", "/9j/4AAQ"
		}
		return res, nil
	}
	req := ThumbnailRequest{Mode: "source"}
	res, err := r.svc.loadThumbnail(context.Background(), req, thumbToken)
	if err != nil || res.Data != "/9j/4AAQ" {
		t.Fatalf("fallback: %+v %v", res, err)
	}
	r.svc.thumbnailSlots <- struct{}{}
	r.svc.thumbnailSlots <- struct{}{}
	defer func() { <-r.svc.thumbnailSlots; <-r.svc.thumbnailSlots }()
	if _, err := r.svc.loadThumbnail(context.Background(), req, thumbToken); err != errThumbnailBusy {
		t.Fatalf("third render: %v", err)
	}
}

func TestThumbnailCacheKeepsPagesSeparateAndEvictsOldest(t *testing.T) {
	c := newThumbnailCache()
	path := filepath.Join(t.TempDir(), "deck.pptx")
	fixture := writeThumbFixture(t, path, 10, 10, false)
	calls := 0
	get := func(page int) string {
		res, err := c.get(context.Background(), thumbnailKey{thumbToken, page}, func() (ThumbnailResult, error) {
			calls++
			res := fixture
			res.Data = fmt.Sprint(page)
			return res, nil
		})
		if err != nil {
			t.Fatal(err)
		}
		return res.Data
	}
	for i := 0; i < thumbnailCacheLimit; i++ {
		if get(i) != fmt.Sprint(i) {
			t.Fatal("page collision")
		}
	}
	get(0)
	get(thumbnailCacheLimit)
	get(0)
	get(1)
	if calls != thumbnailCacheLimit+2 || len(c.entries) != thumbnailCacheLimit {
		t.Fatalf("calls=%d cache=%d", calls, len(c.entries))
	}
}

func TestSharedThumbnailFailureLetsOtherPeerRetry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		cache := newThumbnailCache()
		key := thumbnailKey{thumbToken, 0}
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		go func() {
			_, _ = cache.get(ctx, key, func() (ThumbnailResult, error) {
				<-ctx.Done()
				return ThumbnailResult{}, ctx.Err()
			})
		}()
		synctest.Wait()
		result := make(chan error, 1)
		go func() {
			_, err := cache.get(context.Background(), key, func() (ThumbnailResult, error) {
				return ThumbnailResult{}, errors.New("unexpected duplicate render")
			})
			result <- err
		}()
		synctest.Wait()
		cancel()
		if err := <-result; err != errThumbnailBusy {
			t.Fatalf("other peer should retry: %v", err)
		}
		if len(cache.pending) != 0 {
			t.Fatal("completed render retained")
		}
	})
}
