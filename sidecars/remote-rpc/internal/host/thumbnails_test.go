package host

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"math/rand"
	"os"
	"path/filepath"
	"testing"
	"testing/synctest"

	"emsmediasystem/remote-rpc/internal/protocol"
	"golang.org/x/image/webp"
)

// A 1x1 WebP from the Rust renderer.
var testWebP, _ = hex.DecodeString("52494646220000005745425056503820160000001001009d012a0100010001c0280000142000fefc9d00")

type fakeRenderer struct {
	calls int
}

func (r *fakeRenderer) render(_ context.Context, method, path string, index int) ([]byte, error) {
	if method != "image.encode" || !filepath.IsAbs(path) || index != 0 {
		return nil, errThumbnailUnavailable
	}
	r.calls++
	return testWebP, nil
}

func (*fakeRenderer) close() {}

func thumbReply(p *fakePeer) (map[string]any, []byte) {
	header, data, found := bytes.Cut(p.lastBinary(), []byte{'\n'})
	var meta map[string]any
	if !found || json.Unmarshal(header, &meta) != nil {
		return nil, nil
	}
	return meta, data
}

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

func TestRemoteWebPBoxAndBudget(t *testing.T) {
	p := testRenderPipe(t)
	for _, tc := range []struct {
		w, h, wantW, wantH int
		noisy              bool
	}{{1280, 720, 384, 216, false}, {100, 400, 54, 216, false}, {50, 20, 50, 20, false}, {384, 216, 192, 108, true}} {
		path := filepath.Join(t.TempDir(), "image.png")
		writeThumbFixture(t, path, tc.w, tc.h, tc.noisy)
		raw, err := p.render(t.Context(), "image.encode", path, 0)
		if err != nil {
			t.Fatal(err)
		}
		if len(raw) > 24*1024 {
			t.Fatalf("WebP payload %d", len(raw))
		}
		cfg, err := webp.DecodeConfig(bytes.NewReader(raw))
		if err != nil || cfg.Width != tc.wantW || cfg.Height != tc.wantH {
			t.Fatalf("input %dx%d: got %dx%d: %v", tc.w, tc.h, cfg.Width, cfg.Height, err)
		}
	}
}

func TestGoThumbnailCacheChecksFileVersionAndBypassesMain(t *testing.T) {
	r := newRig(t)
	renderer := &fakeRenderer{}
	r.svc.renderer = renderer
	r.pushRich(1, 1, "", "", nil)
	p, _ := r.pairAndConnect()
	hello(r, p)
	path := filepath.Join(t.TempDir(), "private-source.png")
	request := func(id string) {
		r.say(p, fmt.Sprintf(`{"v":1,"type":"thumbnail.get","requestId":"%s","itemId":"vid1"}`, id))
		eventually(t, "thumbnail "+id, func() bool { meta, _ := thumbReply(p); return meta["requestId"] == id })
		meta, data := thumbReply(p)
		if len(meta) != 6 || meta["thumb"] != thumbToken || meta["itemId"] != "vid1" ||
			meta["mime"] != "image/webp" || !bytes.Equal(data, testWebP) {
			t.Fatalf("invalid binary thumbnail: %+v", meta)
		}
	}
	set := func(w int) {
		fixture := writeThumbFixture(t, path, w, 10, false)
		r.main.mu.Lock()
		r.main.thumbResult = fixture
		r.main.mu.Unlock()
	}
	set(10)
	request("a")
	request("b")
	if renderer.calls != 1 {
		t.Fatal("cache hit re-encoded the thumbnail")
	}
	set(30)
	request("c")
	if renderer.calls != 2 {
		t.Fatal("did not re-render changed file")
	}
	r.main.mu.Lock()
	defer r.main.mu.Unlock()
	if len(r.main.thumbReqs) != 2 {
		t.Fatalf("main requests: %+v", r.main.thumbReqs)
	}
}

func TestThumbnailRechecksScheduleAfterRender(t *testing.T) {
	r := newRig(t)
	r.svc.renderer = &fakeRenderer{}
	fixture := writeThumbFixture(t, filepath.Join(t.TempDir(), "source.png"), 5, 5, false)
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
		return fixture, nil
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
	if p.lastOf("thumbnail") != nil || p.lastBinary() != nil {
		t.Fatal("sent replaced item")
	}
}

func TestThumbnailRequiresRendererAndRespectsGlobalLimit(t *testing.T) {
	r := newRig(t)
	r.svc.renderer = nil
	r.main.thumbResult = writeThumbFixture(t, filepath.Join(t.TempDir(), "source.png"), 10, 10, false)
	req := ThumbnailRequest{}
	if _, err := r.svc.loadThumbnail(t.Context(), req, thumbToken); err != errThumbnailUnavailable {
		t.Fatalf("no renderer: %v", err)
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
			res.Data = []byte(fmt.Sprint(page))
			return res, nil
		})
		if err != nil {
			t.Fatal(err)
		}
		return string(res.Data)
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
