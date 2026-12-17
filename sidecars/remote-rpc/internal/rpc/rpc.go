// Package rpc implements a small bidirectional newline-delimited JSON-RPC 2.0
// peer. Both sides may issue requests and notifications. Messages are bounded,
// writes are serialized through a single bounded queue, and every pending call
// is failed when the connection ends.
package rpc

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
)

// Standard JSON-RPC error codes plus implementation-defined server errors.
const (
	CodeParseError     = -32700
	CodeInvalidRequest = -32600
	CodeMethodNotFound = -32601
	CodeInvalidParams  = -32602
	CodeInternal       = -32603
	CodeBusy           = -32000
	CodeRejected       = -32001
)

var (
	// ErrClosed is returned for calls made after, or pending at, connection end.
	ErrClosed = errors.New("rpc connection closed")
	// ErrQueueFull is returned when the outbound queue is saturated.
	ErrQueueFull = errors.New("rpc outbound queue full")
)

// Error is a JSON-RPC error object. Handlers may return *Error to control the
// code and message sent to the peer; any other error becomes an internal error
// with a generic message so internals are not leaked.
type Error struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data,omitempty"`
}

func (e *Error) Error() string { return fmt.Sprintf("rpc error %d: %s", e.Code, e.Message) }

// NewError builds an *Error.
func NewError(code int, message string) *Error { return &Error{Code: code, Message: message} }

// Handler serves one request or notification. For notifications the result is
// discarded.
type Handler func(ctx context.Context, params json.RawMessage) (any, error)

// Options tune the bounds of a Conn. Zero values select safe defaults.
type Options struct {
	// MaxMessageBytes caps one inbound or outbound line (default 1 MiB).
	MaxMessageBytes int
	// MaxInFlight caps concurrently running request handlers (default 16).
	MaxInFlight int
	// OutboundQueue caps queued outbound messages (default 256).
	OutboundQueue int
	// HandlerTimeout bounds each request handler (default 30s).
	HandlerTimeout time.Duration
}

func (o Options) withDefaults() Options {
	if o.MaxMessageBytes <= 0 {
		o.MaxMessageBytes = 1 << 20
	}
	if o.MaxInFlight <= 0 {
		o.MaxInFlight = 16
	}
	if o.OutboundQueue <= 0 {
		o.OutboundQueue = 256
	}
	if o.HandlerTimeout <= 0 {
		o.HandlerTimeout = 30 * time.Second
	}
	return o
}

type message struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *Error          `json:"error,omitempty"`
}

type outbound struct {
	JSONRPC string `json:"jsonrpc"`
	ID      any    `json:"id,omitempty"`
	Method  string `json:"method,omitempty"`
	Params  any    `json:"params,omitempty"`
	Result  any    `json:"result,omitempty"`
	Error   *Error `json:"error,omitempty"`
}

// Conn is one end of a bidirectional JSON-RPC connection.
type Conn struct {
	r    io.Reader
	w    io.Writer
	opts Options

	hmu       sync.RWMutex
	handlers  map[string]Handler
	notifiers map[string]Handler

	nextID  atomic.Uint64
	pmu     sync.Mutex
	pending map[string]chan *message
	closed  bool

	queue chan []byte
	done  chan struct{}
	once  sync.Once
	sem   chan struct{}
}

// New creates a Conn. Serve owns the streams and closes closable endpoints
// on shutdown to interrupt blocked pipe I/O. Register handlers before Serve.
func New(r io.Reader, w io.Writer, opts Options) *Conn {
	opts = opts.withDefaults()
	return &Conn{
		r: r, w: w, opts: opts,
		handlers:  map[string]Handler{},
		notifiers: map[string]Handler{},
		pending:   map[string]chan *message{},
		queue:     make(chan []byte, opts.OutboundQueue),
		done:      make(chan struct{}),
		sem:       make(chan struct{}, opts.MaxInFlight),
	}
}

// Handle registers a request handler. Requests run concurrently in their own
// goroutines, so the read loop never blocks on a handler.
func (c *Conn) Handle(method string, h Handler) {
	c.hmu.Lock()
	c.handlers[method] = h
	c.hmu.Unlock()
}

// HandleNotification registers a notification handler. Notifications are run
// inline, in arrival order, so handlers must be quick and must not block.
func (c *Conn) HandleNotification(method string, h Handler) {
	c.hmu.Lock()
	c.notifiers[method] = h
	c.hmu.Unlock()
}

// Done is closed once the connection has stopped.
func (c *Conn) Done() <-chan struct{} { return c.done }

// Serve runs the read and write loops until the reader ends, ctx is cancelled
// or a protocol-level violation occurs. It always fails pending calls.
func (c *Conn) Serve(ctx context.Context) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	writerDone := make(chan error, 1)
	go func() { writerDone <- c.writeLoop(ctx) }()

	readErr := make(chan error, 1)
	go func() { readErr <- c.readLoop(ctx) }()

	var err error
	select {
	case err = <-readErr:
		if errors.Is(err, io.EOF) {
			c.drain(ctx, writerDone)
		}
	case err = <-writerDone:
	case <-ctx.Done():
		err = ctx.Err()
	}
	c.shutdown()
	cancel()
	if r, ok := c.r.(io.Closer); ok {
		_ = r.Close()
	}
	if w, ok := c.w.(io.Closer); ok {
		_ = w.Close()
	}
	return err
}

// drain lets already-accepted requests finish and flushes their responses
// after the peer stops sending, bounded so shutdown never hangs.
func (c *Conn) drain(ctx context.Context, writerDone <-chan error) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	// EOF means no new handlers can start. Acquiring every slot waits for
	// existing handlers without leaving a waiter behind on timeout.
	for range cap(c.sem) {
		select {
		case c.sem <- struct{}{}:
		case <-writerDone:
			return
		case <-ctx.Done():
			return
		}
	}
	// A dequeued response may still be in Write. Let the writer acknowledge
	// the end of the queue before closing the output.
	select {
	case c.queue <- nil:
	case <-writerDone:
		return
	case <-ctx.Done():
		return
	}
	select {
	case <-writerDone:
	case <-ctx.Done():
	}
}

func (c *Conn) shutdown() {
	c.once.Do(func() {
		c.pmu.Lock()
		c.closed = true
		for id, ch := range c.pending {
			close(ch)
			delete(c.pending, id)
		}
		c.pmu.Unlock()
		close(c.done)
	})
}

func (c *Conn) writeLoop(ctx context.Context) error {
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-c.done:
			return nil
		case line := <-c.queue:
			if line == nil {
				return nil
			}
			if _, err := c.w.Write(line); err != nil {
				return err
			}
		}
	}
}

func (c *Conn) readLoop(ctx context.Context) error {
	scanner := bufio.NewScanner(c.r)
	// The effective limit is the larger of max and the initial capacity.
	scanner.Buffer(make([]byte, 0, min(64*1024, c.opts.MaxMessageBytes)), c.opts.MaxMessageBytes)
	for scanner.Scan() {
		if err := ctx.Err(); err != nil {
			return err
		}
		line := scanner.Bytes()
		if len(line) == 0 {
			continue
		}
		var m message
		if err := json.Unmarshal(line, &m); err != nil {
			c.replyError(nil, CodeParseError, "parse error")
			continue
		}
		c.dispatch(ctx, &m)
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	return io.EOF
}

func (c *Conn) dispatch(ctx context.Context, m *message) {
	if m.JSONRPC != "2.0" {
		if len(m.ID) > 0 {
			c.replyError(m.ID, CodeInvalidRequest, "invalid request")
		}
		return
	}
	if m.Method == "" {
		c.deliverResponse(m)
		return
	}
	isRequest := len(m.ID) > 0 && string(m.ID) != "null"
	c.hmu.RLock()
	var h Handler
	if isRequest {
		h = c.handlers[m.Method]
	} else {
		h = c.notifiers[m.Method]
	}
	c.hmu.RUnlock()
	if h == nil {
		if isRequest {
			c.replyError(m.ID, CodeMethodNotFound, "method not found")
		}
		return
	}
	if !isRequest {
		hctx, cancel := context.WithTimeout(ctx, c.opts.HandlerTimeout)
		defer cancel()
		_, _ = h(hctx, m.Params)
		return
	}
	select {
	case c.sem <- struct{}{}:
	default:
		c.replyError(m.ID, CodeBusy, "too many concurrent requests")
		return
	}
	id := append(json.RawMessage(nil), m.ID...)
	params := append(json.RawMessage(nil), m.Params...)
	go func() {
		defer func() { <-c.sem }()
		hctx, cancel := context.WithTimeout(ctx, c.opts.HandlerTimeout)
		defer cancel()
		result, err := safeCall(hctx, h, params)
		if err != nil {
			var re *Error
			if errors.As(err, &re) {
				c.replyError(id, re.Code, re.Message)
			} else {
				c.replyError(id, CodeInternal, "internal error")
			}
			return
		}
		if result == nil {
			result = struct{}{}
		}
		c.enqueue(outbound{JSONRPC: "2.0", ID: id, Result: result})
	}()
}

func safeCall(ctx context.Context, h Handler, params json.RawMessage) (result any, err error) {
	defer func() {
		if recover() != nil {
			result, err = nil, errors.New("handler panic")
		}
	}()
	return h(ctx, params)
}

func (c *Conn) deliverResponse(m *message) {
	key := string(m.ID)
	c.pmu.Lock()
	ch, ok := c.pending[key]
	if ok {
		delete(c.pending, key)
	}
	c.pmu.Unlock()
	if ok {
		ch <- m
	}
}

func (c *Conn) replyError(id json.RawMessage, code int, msg string) {
	var idValue any
	if len(id) > 0 {
		idValue = id
	}
	// JSON-RPC requires an explicit null id for unattributable errors.
	if idValue == nil {
		b, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": nil, "error": NewError(code, msg)})
		c.enqueueRaw(append(b, '\n'))
		return
	}
	c.enqueue(outbound{JSONRPC: "2.0", ID: idValue, Error: NewError(code, msg)})
}

func (c *Conn) enqueue(o outbound) {
	b, err := json.Marshal(o)
	if err != nil {
		return
	}
	c.enqueueRaw(append(b, '\n'))
}

func (c *Conn) enqueueRaw(line []byte) {
	if len(line) > c.opts.MaxMessageBytes+1 {
		return
	}
	select {
	case c.queue <- line:
	case <-c.done:
	default:
	}
}

// Notify sends a notification. It never blocks.
func (c *Conn) Notify(method string, params any) error {
	select {
	case <-c.done:
		return ErrClosed
	default:
	}
	b, err := json.Marshal(outbound{JSONRPC: "2.0", Method: method, Params: params})
	if err != nil {
		return err
	}
	b = append(b, '\n')
	if len(b) > c.opts.MaxMessageBytes+1 {
		return errors.New("rpc message exceeds size limit")
	}
	select {
	case c.queue <- b:
		return nil
	default:
		return ErrQueueFull
	}
}

// Call sends a request and waits for its response, ctx cancellation, or
// connection end. result may be nil.
func (c *Conn) Call(ctx context.Context, method string, params any, result any) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	id := c.nextID.Add(1)
	key := strconv.FormatUint(id, 10)
	ch := make(chan *message, 1)
	c.pmu.Lock()
	if c.closed {
		c.pmu.Unlock()
		return ErrClosed
	}
	c.pending[key] = ch
	c.pmu.Unlock()
	forget := func() {
		c.pmu.Lock()
		delete(c.pending, key)
		c.pmu.Unlock()
	}
	b, err := json.Marshal(outbound{JSONRPC: "2.0", ID: id, Method: method, Params: params})
	if err != nil {
		forget()
		return err
	}
	b = append(b, '\n')
	if len(b) > c.opts.MaxMessageBytes+1 {
		forget()
		return errors.New("rpc message exceeds size limit")
	}
	select {
	case c.queue <- b:
	default:
		forget()
		return ErrQueueFull
	}
	select {
	case <-ctx.Done():
		forget()
		return ctx.Err()
	case m, ok := <-ch:
		if !ok || m == nil {
			return ErrClosed
		}
		if m.Error != nil {
			return m.Error
		}
		if result != nil && len(m.Result) > 0 {
			return json.Unmarshal(m.Result, result)
		}
		return nil
	}
}
