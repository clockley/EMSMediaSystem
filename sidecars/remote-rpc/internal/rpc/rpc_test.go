package rpc

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

type pair struct {
	a, b           *Conn
	cancel         context.CancelFunc
	aErr, bErr     chan error
	aClose, bClose func()
}

func newPair(t *testing.T, opts Options) *pair {
	t.Helper()
	ar, bw := io.Pipe()
	br, aw := io.Pipe()
	a := New(ar, aw, opts)
	b := New(br, bw, opts)
	return &pair{a: a, b: b, aErr: make(chan error, 1), bErr: make(chan error, 1),
		aClose: func() { _ = aw.Close() }, bClose: func() { _ = bw.Close() }}
}

func (p *pair) start(t *testing.T) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	p.cancel = cancel
	t.Cleanup(cancel)
	go func() { p.aErr <- p.a.Serve(ctx) }()
	go func() { p.bErr <- p.b.Serve(ctx) }()
}

func TestBidirectionalCalls(t *testing.T) {
	p := newPair(t, Options{})
	p.a.Handle("a.echo", func(_ context.Context, params json.RawMessage) (any, error) {
		var v struct{ N int }
		_ = json.Unmarshal(params, &v)
		return map[string]int{"n": v.N + 1}, nil
	})
	p.b.Handle("b.echo", func(_ context.Context, params json.RawMessage) (any, error) {
		return map[string]string{"ok": "yes"}, nil
	})
	p.start(t)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	var out struct{ N int }
	if err := p.b.Call(ctx, "a.echo", map[string]int{"N": 4}, &out); err != nil || out.N != 5 {
		t.Fatalf("b->a call: %v %+v", err, out)
	}
	var out2 struct{ Ok string }
	if err := p.a.Call(ctx, "b.echo", nil, &out2); err != nil || out2.Ok != "yes" {
		t.Fatalf("a->b call: %v %+v", err, out2)
	}
}

func TestHandlerErrorsDoNotLeakInternals(t *testing.T) {
	p := newPair(t, Options{})
	p.a.Handle("secret", func(context.Context, json.RawMessage) (any, error) {
		return nil, errors.New("path /home/user/private leaked")
	})
	p.a.Handle("typed", func(context.Context, json.RawMessage) (any, error) {
		return nil, NewError(CodeInvalidParams, "bad item")
	})
	p.a.Handle("panics", func(context.Context, json.RawMessage) (any, error) { panic("boom") })
	p.start(t)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	err := p.b.Call(ctx, "secret", nil, nil)
	var re *Error
	if !errors.As(err, &re) || re.Code != CodeInternal || strings.Contains(re.Message, "private") {
		t.Fatalf("expected sanitized internal error, got %v", err)
	}
	err = p.b.Call(ctx, "typed", nil, nil)
	if !errors.As(err, &re) || re.Code != CodeInvalidParams || re.Message != "bad item" {
		t.Fatalf("expected typed error, got %v", err)
	}
	err = p.b.Call(ctx, "panics", nil, nil)
	if !errors.As(err, &re) || re.Code != CodeInternal {
		t.Fatalf("expected panic to become internal error, got %v", err)
	}
	err = p.b.Call(ctx, "missing", nil, nil)
	if !errors.As(err, &re) || re.Code != CodeMethodNotFound {
		t.Fatalf("expected method not found, got %v", err)
	}
}

func TestNotificationsRunInOrder(t *testing.T) {
	p := newPair(t, Options{})
	got := make(chan int, 100)
	p.a.HandleNotification("n", func(_ context.Context, params json.RawMessage) (any, error) {
		var v int
		_ = json.Unmarshal(params, &v)
		got <- v
		return nil, nil
	})
	p.start(t)
	for i := 0; i < 50; i++ {
		if err := p.b.Notify("n", i); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 50; i++ {
		select {
		case v := <-got:
			if v != i {
				t.Fatalf("out of order: want %d got %d", i, v)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("timeout")
		}
	}
}

func TestPendingCallsFailWhenPeerDisconnects(t *testing.T) {
	p := newPair(t, Options{})
	release := make(chan struct{})
	p.a.Handle("slow", func(ctx context.Context, _ json.RawMessage) (any, error) {
		select {
		case <-release:
		case <-ctx.Done():
		}
		return nil, nil
	})
	p.start(t)
	errc := make(chan error, 1)
	go func() { errc <- p.b.Call(context.Background(), "slow", nil, nil) }()
	time.Sleep(50 * time.Millisecond)
	p.aClose() // a's writer closes -> b's reader ends
	select {
	case err := <-errc:
		if !errors.Is(err, ErrClosed) {
			t.Fatalf("want ErrClosed, got %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("pending call was not failed")
	}
	close(release)
	if err := p.b.Call(context.Background(), "slow", nil, nil); !errors.Is(err, ErrClosed) {
		t.Fatalf("calls after close must fail, got %v", err)
	}
}

func TestBusyWhenTooManyInFlight(t *testing.T) {
	p := newPair(t, Options{MaxInFlight: 1})
	release := make(chan struct{})
	p.a.Handle("hold", func(ctx context.Context, _ json.RawMessage) (any, error) {
		<-release
		return nil, nil
	})
	p.start(t)
	first := make(chan error, 1)
	go func() { first <- p.b.Call(context.Background(), "hold", nil, nil) }()
	time.Sleep(50 * time.Millisecond)
	err := p.b.Call(context.Background(), "hold", nil, nil)
	var re *Error
	if !errors.As(err, &re) || re.Code != CodeBusy {
		t.Fatalf("expected busy, got %v", err)
	}
	close(release)
	if err := <-first; err != nil {
		t.Fatal(err)
	}
}

func TestOversizedInboundLineEndsConnection(t *testing.T) {
	r, w := io.Pipe()
	var out strings.Builder
	c := New(r, &out, Options{MaxMessageBytes: 256})
	errc := make(chan error, 1)
	go func() { errc <- c.Serve(context.Background()) }()
	go func() {
		_, _ = w.Write([]byte(strings.Repeat("x", 4096) + "\n"))
	}()
	select {
	case err := <-errc:
		if err == nil || errors.Is(err, io.EOF) {
			t.Fatalf("expected a size error, got %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("oversized line did not terminate the connection")
	}
}

func TestMalformedJSONGetsParseErrorAndConnectionContinues(t *testing.T) {
	r, w := io.Pipe()
	pr, pw := io.Pipe()
	c := New(r, pw, Options{})
	c.Handle("ping", func(context.Context, json.RawMessage) (any, error) { return "pong", nil })
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = c.Serve(ctx) }()
	reader := bufio.NewReader(pr)
	_, _ = w.Write([]byte("{not json\n"))
	line, _ := reader.ReadString('\n')
	if !strings.Contains(line, `"code":-32700`) || !strings.Contains(line, `"id":null`) {
		t.Fatalf("expected parse error with null id, got %q", line)
	}
	_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":7,"method":"ping"}` + "\n"))
	line, _ = reader.ReadString('\n')
	if !strings.Contains(line, `"result":"pong"`) || !strings.Contains(line, `"id":7`) {
		t.Fatalf("expected pong, got %q", line)
	}
}

func TestCanceledCallDoesNotQueueWork(t *testing.T) {
	p := newPair(t, Options{})
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	err := p.a.Call(ctx, "schedule.selectItem", nil, nil)
	if !errors.Is(err, context.Canceled) || len(p.a.queue) != 0 || len(p.a.pending) != 0 {
		t.Fatalf("canceled call left work behind: %v", err)
	}
}

func TestCancelReleasesBlockedPipes(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		in, sender := io.Pipe()
		reader, out := io.Pipe()
		defer sender.Close()
		defer reader.Close()
		c := New(in, out, Options{})
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		done := make(chan error, 1)
		go func() { done <- c.Serve(ctx) }()
		if err := c.Notify("remote.devicesChanged", nil); err != nil {
			t.Fatal(err)
		}
		synctest.Wait() // read is waiting for input, write has no consumer
		cancel()
		if err := <-done; !errors.Is(err, context.Canceled) {
			t.Fatal(err)
		}
		synctest.Wait()
		if _, err := sender.Write([]byte("late")); !errors.Is(err, io.ErrClosedPipe) {
			t.Fatal("shutdown left the read pipe open")
		}
		if _, err := reader.Read(make([]byte, 1)); !errors.Is(err, io.EOF) {
			t.Fatal("shutdown left the writer blocked")
		}
	})
}

func TestEOFAwaitsLastWrite(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		reader, out := io.Pipe()
		defer reader.Close()
		c := New(strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"ping"}`), out, Options{})
		c.Handle("ping", func(context.Context, json.RawMessage) (any, error) { return "pong", nil })
		done := make(chan error, 1)
		go func() { done <- c.Serve(t.Context()) }()
		time.Sleep(100 * time.Millisecond)
		if len(done) != 0 {
			t.Fatal("Serve returned with the final write still blocked")
		}
		data, err := io.ReadAll(reader)
		if err != nil || !strings.Contains(string(data), `"result":"pong"`) {
			t.Fatalf("final response %q: %v", data, err)
		}
		if err := <-done; !errors.Is(err, io.EOF) {
			t.Fatal(err)
		}
	})
}
