package bugbuster

import (
	"context"
	cryptorand "crypto/rand"
	"encoding/hex"
	"fmt"
	"math"
	"math/rand/v2"
	"os"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kunal-arora-1411/Debuginator/sdks/go/internal/fold"
	"github.com/kunal-arora-1411/Debuginator/sdks/go/internal/redact"
	"github.com/kunal-arora-1411/Debuginator/sdks/go/internal/transport"
	"github.com/kunal-arora-1411/Debuginator/sdks/go/internal/wire"
)

// approxCaptureBytes is what one waiting capture costs, for bufferHighWaterBytes.
const approxCaptureBytes = maxFrames*8 + 256

// capture is what the hot path records: everything needed later, and nothing that takes
// time to work out. It is copied into the buffer, so it holds no pointers into the app.
type capture struct {
	kind     string // wire.EventException or wire.EventMessage
	typeName string
	message  string
	stack    stack
	at       time.Time
}

// pending is what an occurrence's event is built from, if the fold keeps it as an example.
// Building one (ids, redacting the message) waits until then: in a storm, almost every
// occurrence is only counted.
type pending struct {
	kind     string
	typeName string
	message  string
	at       time.Time
	stack    *stackInfo
}

// client is one Init's worth of state. The hot path (capture) touches only the buffer and
// atomics; everything else belongs to the background goroutine started by start.
type client struct {
	opts      Options
	service   wire.Service
	rules     frameRules
	transport transport.Transport

	queue   chan capture
	yieldAt int // how full the buffer is when a capture yields (see enqueue)

	// Counted on the hot path, reported in each batch's meta item (ingest-pipeline.md §3.4).
	droppedBufferFull atomic.Int64
	sampledOut        atomic.Int64
	highWaterBytes    atomic.Int64
	sampleRate        atomic.Uint64 // math.Float64bits of the share of errors to keep

	flushRequests chan chan bool
	stopRequests  chan context.Context
	done          chan struct{}
	closeOnce     sync.Once

	// The rest belongs to the background goroutine.
	table           *fold.Table[pending]
	stacks          *stackCache
	seen            map[string]struct{}
	newThisWindow   map[string]struct{}
	suppressedUntil map[string]time.Time
	pausedUntil     time.Time
	droppedQuota    int64
	sending         bool
	flushAgain      bool
	waiters         []chan bool
	sent            chan sendResult
	sendCtx         context.Context
	cancelSends     context.CancelFunc

	// Replaced in tests, for output that does not change from run to run.
	now       func() time.Time
	newID     func() string
	randomHex func(bytes int) string
}

func newClient(opts Options) *client {
	version := opts.Release
	if version == "" {
		version = "0.0.0" // required by the wire format; the Node and Python SDKs send the same
	}
	sendCtx, cancel := context.WithCancel(context.Background())
	c := &client{
		opts:            opts,
		service:         wire.Service{Name: opts.Project, Version: version, Environment: opts.Environment},
		rules:           newFrameRules(opts.InAppInclude),
		transport:       opts.newTransport(),
		queue:           make(chan capture, opts.BufferSize),
		yieldAt:         max(opts.BufferSize*3/4, 1),
		flushRequests:   make(chan chan bool),
		stopRequests:    make(chan context.Context),
		done:            make(chan struct{}),
		table:           fold.NewTable[pending](opts.MaxLiveFingerprints),
		seen:            map[string]struct{}{},
		newThisWindow:   map[string]struct{}{},
		suppressedUntil: map[string]time.Time{},
		sent:            make(chan sendResult, 1),
		sendCtx:         sendCtx,
		cancelSends:     cancel,
		now:             time.Now,
		newID:           newUUID,
		randomHex:       randomHex,
	}
	if opts.clock != nil {
		c.now = opts.clock
	}
	c.stacks = newStackCache(c.service.Name, c.rules, defaultStackCacheBytes)
	c.sampleRate.Store(math.Float64bits(1))
	return c
}

func (c *client) start() { go c.run() }

// -- The hot path. It never blocks and never panics. --

func (c *client) captureError(err error, s stack) {
	c.enqueue(capture{kind: wire.EventException, typeName: typeName(err), message: messageOf(err), stack: s})
}

func (c *client) captureMessage(message string, s stack) {
	c.enqueue(capture{kind: wire.EventMessage, typeName: messageType, message: truncate(message), stack: s})
}

func (c *client) capturePanic(value any, s stack) {
	typ, message := describePanic(value)
	c.enqueue(capture{kind: wire.EventException, typeName: typ, message: message, stack: s})
}

func (c *client) enqueue(cp capture) {
	// The backend's error sample rate applies to errors and panics. The Node SDK samples
	// messages by the log rate instead, which arrives with logs (phase 4 of #15).
	rate := math.Float64frombits(c.sampleRate.Load())
	if cp.kind == wire.EventException && rate < 1 && rand.Float64() >= rate {
		c.sampledOut.Add(1)
		return
	}
	cp.at = c.now()
	if len(c.queue) >= c.yieldAt {
		// The background goroutine is falling behind, most likely because it has not had a
		// turn: on a busy or single CPU, a goroutine capturing in a loop can fill the buffer
		// before it runs. Give it this goroutine's turn. That is a yield, not a wait: this
		// goroutine is runnable again at once, and drops the error if the buffer is still full.
		runtime.Gosched()
	}
	select {
	case c.queue <- cp:
		bytes := int64(len(c.queue)) * approxCaptureBytes
		for {
			high := c.highWaterBytes.Load()
			if bytes <= high || c.highWaterBytes.CompareAndSwap(high, bytes) {
				break
			}
		}
	default:
		c.droppedBufferFull.Add(1) // full: drop and count, never wait (ingest-pipeline.md §3.1)
	}
}

// -- The background goroutine. --

func (c *client) run() {
	defer close(c.done)
	ticker := time.NewTicker(c.opts.FlushInterval)
	defer ticker.Stop()
	for {
		select {
		case cp := <-c.queue:
			c.process(&cp)
		case <-ticker.C:
			c.startFlush(nil)
		case waiter := <-c.flushRequests:
			c.processQueued()
			c.startFlush(waiter)
		case result := <-c.sent:
			c.finishSend(result)
		case ctx := <-c.stopRequests:
			c.stop(ctx)
			return
		}
	}
}

// processQueued takes in everything captured so far, so a flush covers it.
func (c *client) processQueued() {
	for {
		select {
		case cp := <-c.queue:
			c.process(&cp)
		default:
			return
		}
	}
}

// process fingerprints an occurrence and counts it. What it costs per stack (reading frames,
// the fingerprint, redacting the frames) is done once per stack, and the event is built only if
// the fold keeps the occurrence as an example (see event).
func (c *client) process(cp *capture) {
	info := c.stacks.lookup(cp.typeName, &cp.stack)
	fp := info.fingerprint
	_, known := c.seen[fp]
	if !known {
		c.seen[fp] = struct{}{}
		c.newThisWindow[fp] = struct{}{}
	}
	c.table.Record(fold.Occurrence[pending]{
		Fingerprint: fp,
		IsNew:       !known,
		Release:     c.opts.Release,
		At:          cp.at,
		Service:     c.service.Name,
		Example:     pending{kind: cp.kind, typeName: cp.typeName, message: cp.message, at: cp.at, stack: info},
	})
}

// event builds the event for an occurrence the fold kept as an example.
func (c *client) event(p pending, role string) wire.Event {
	message := p.message
	if c.opts.ExcludeMessages {
		message = ""
	}
	details := &wire.ErrorDetails{Type: p.typeName, Message: redact.String(message)}
	if p.kind == wire.EventException {
		headline := p.typeName
		if message != "" {
			headline += ": " + message
		}
		details.Stacktrace = redact.String(headline) + "\n\n" + p.stack.frames
	}
	return wire.Event{
		EventID:      c.newID(),
		Fingerprint:  p.stack.fingerprint,
		ExemplarRole: role,
		Timestamp:    wire.Time(p.at),
		Type:         p.kind,
		// Random until requests are followed across services (phase 5 of #15).
		Trace:   wire.Trace{TraceID: c.randomHex(16), SpanID: c.randomHex(8)},
		Service: c.service,
		Source:  p.stack.source,
		Error:   details,
	}
}

// batch is one request's worth of encoded lines.
type batch struct {
	payload []byte
	errors  int64 // occurrences it reports, counted as lost if it can't be sent
}

type sendResult struct {
	sentFirst  bool
	meta       wire.DropCounters
	lost       int64
	directives []*transport.Directives
	err        error
	waiters    []chan bool
}

// startFlush sends what has been counted, unless a send is already under way: then it runs
// again once that one ends. waiter, if not nil, is told whether the data was sent.
func (c *client) startFlush(waiter chan bool) {
	if waiter != nil {
		c.waiters = append(c.waiters, waiter)
	}
	if c.sending {
		c.flushAgain = true
		return
	}
	if c.now().Before(c.pausedUntil) {
		// The backend asked for a pause. Errors keep being counted meanwhile, within the
		// table's cap; only sending waits.
		c.notify(c.waiters, false)
		c.waiters = nil
		return
	}
	batches, meta := c.build()
	waiters := c.waiters
	c.waiters = nil
	if len(batches) == 0 {
		c.notify(waiters, true)
		return
	}
	c.sending = true
	go func() {
		result := c.sendAll(c.sendCtx, batches, meta)
		result.waiters = waiters
		c.sent <- result
	}()
}

func (c *client) finishSend(r sendResult) {
	c.sending = false
	c.apply(r)
	c.notify(r.waiters, r.err == nil)
	if c.flushAgain {
		c.flushAgain = false
		c.startFlush(nil)
	}
}

func (c *client) apply(r sendResult) {
	if r.sentFirst {
		c.consume(r.meta)
	}
	c.droppedQuota += r.lost
	if r.err != nil {
		c.debugf("could not send errors: %v", r.err)
	}
	now := c.now()
	for _, d := range r.directives {
		c.sampleRate.Store(math.Float64bits(d.ErrorSampleRate))
		for _, fp := range d.Suppressed {
			c.suppressedUntil[fp] = now.Add(transport.SuppressionWindow)
		}
		if d.RetryAfter > 0 {
			c.pausedUntil = now.Add(d.RetryAfter)
		}
	}
}

// consume takes counts that were just reported off the counters. Drops counted while that send
// was under way stay, for the next report.
func (c *client) consume(sent wire.DropCounters) {
	c.droppedBufferFull.Add(-int64(sent.DroppedBufferFull))
	c.sampledOut.Add(-int64(sent.SampledOut))
	c.droppedQuota -= int64(sent.DroppedQuota)
	c.highWaterBytes.CompareAndSwap(int64(sent.BufferHighWaterBytes), 0)
}

func (c *client) notify(waiters []chan bool, ok bool) {
	for _, w := range waiters {
		w <- ok // buffered, so this never blocks
	}
}

// build drains the fold table into batches. Each error's count and examples stay in one batch,
// because the backend learns an error's environment from the example sent with its count. The
// drop counters go in the first batch only: the backend adds up every meta item it receives.
func (c *client) build() ([]batch, wire.DropCounters) {
	groups := c.table.Drain(c.now())
	newFingerprints := c.newThisWindow
	c.newThisWindow = map[string]struct{}{}
	if len(groups) == 0 {
		return nil, wire.DropCounters{}
	}

	now := c.now()
	var lines [][]byte
	var counts []int64
	for _, g := range groups {
		_, isNew := newFingerprints[g.Delta.Fingerprint]
		suppressed := now.Before(c.suppressedUntil[g.Delta.Fingerprint])
		if !suppressed {
			delete(c.suppressedUntil, g.Delta.Fingerprint)
		}

		// A suppressed error sends its count only, for now (headers.ts), so no events are built.
		var events []wire.Event
		if !suppressed {
			events = make([]wire.Event, len(g.Examples))
			g.Delta.Exemplars = make([]string, len(g.Examples))
			for i, ex := range g.Examples {
				events[i] = c.event(ex.Value, ex.Role)
				g.Delta.Exemplars[i] = events[i].EventID
			}
		}
		items := make([]wire.Item, 0, 1+len(events))
		priority := wire.PriorityCount
		if isNew {
			priority = wire.PriorityNewError
		}
		items = append(items, wire.Item{Type: wire.TypeFold, Priority: priority, Payload: g.Delta})
		for _, ev := range events {
			p := wire.PriorityExemplar
			if isNew || (ev.Error != nil && strings.HasPrefix(ev.Error.Code, "5")) {
				p = wire.PriorityNewError
			}
			items = append(items, wire.Item{Type: wire.TypeExemplar, Priority: p, Payload: ev})
		}
		data, skipped := wire.Encode(items)
		if skipped > 0 {
			c.debugf("could not encode %d items", skipped)
		}
		if len(data) > 0 {
			lines = append(lines, data)
			counts = append(counts, int64(g.Delta.Count))
		}
	}

	meta := wire.DropCounters{
		DroppedBufferFull:    int(c.droppedBufferFull.Load()),
		DroppedQuota:         int(c.droppedQuota),
		SampledOut:           int(c.sampledOut.Load()),
		BufferHighWaterBytes: int(c.highWaterBytes.Load()),
	}
	metaLine, _ := wire.Encode([]wire.Item{{Type: wire.TypeMeta, Priority: wire.PriorityCount, Payload: meta}})

	var batches []batch
	i := 0
	for _, group := range wire.SplitIntoBatches(lines, defaultMaxBatchBytes) {
		var b batch
		for _, line := range group {
			b.payload = append(b.payload, line...)
			b.errors += counts[i]
			i++
		}
		batches = append(batches, b)
	}
	if len(batches) > 0 {
		batches[0].payload = append(batches[0].payload, metaLine...)
	}
	return batches, meta
}

// sendAll sends batches in order. It runs on its own goroutine, so counting carries on while a
// slow backend is retried. It stops at the first failure, or when the backend asks for a pause,
// and counts what it did not send as dropped.
func (c *client) sendAll(ctx context.Context, batches []batch, meta wire.DropCounters) sendResult {
	r := sendResult{meta: meta}
	for i, b := range batches {
		d, err := c.transport.Send(ctx, b.payload)
		if err != nil {
			r.err = err
			for _, rest := range batches[i:] {
				r.lost += rest.errors
			}
			return r
		}
		if i == 0 {
			r.sentFirst = true
		}
		if d != nil {
			r.directives = append(r.directives, d)
			if d.RetryAfter > 0 && i+1 < len(batches) {
				for _, rest := range batches[i+1:] {
					r.lost += rest.errors
				}
				return r
			}
		}
	}
	return r
}

// flush asks the background goroutine to send everything captured so far, and waits for it,
// or for ctx.
func (c *client) flush(ctx context.Context) bool {
	waiter := make(chan bool, 1)
	select {
	case c.flushRequests <- waiter:
	case <-c.done:
		return false
	case <-ctx.Done():
		return false
	}
	select {
	case ok := <-waiter:
		return ok
	case <-ctx.Done():
		return false
	}
}

// close sends what is left and stops the background goroutine, taking no longer than ctx.
func (c *client) close(ctx context.Context) {
	c.closeOnce.Do(func() {
		select {
		case c.stopRequests <- ctx:
		case <-c.done:
		case <-ctx.Done():
		}
	})
	select {
	case <-c.done:
	case <-ctx.Done():
		c.cancelSends()
	}
}

// stop runs on the background goroutine: wait for a send under way, then send the rest.
func (c *client) stop(ctx context.Context) {
	defer c.cancelSends()
	stopSending := context.AfterFunc(ctx, c.cancelSends)
	defer stopSending()

	if c.sending {
		select {
		case r := <-c.sent:
			c.sending = false
			c.apply(r)
			c.notify(r.waiters, r.err == nil)
		case <-ctx.Done():
			c.notify(c.waiters, false)
			return
		}
	}
	c.processQueued()
	if c.now().Before(c.pausedUntil) {
		c.notify(c.waiters, false)
		return
	}
	batches, meta := c.build()
	r := c.sendAll(c.sendCtx, batches, meta)
	c.notify(c.waiters, r.err == nil)
	c.waiters = nil
}

func (c *client) debugf(format string, args ...any) {
	if c.opts.Debug {
		fmt.Fprintf(os.Stderr, "bugbuster: "+format+"\n", args...)
	}
}

// randomHex returns n random bytes as hex, for W3C trace and span ids.
func randomHex(n int) string {
	b := make([]byte, n)
	_, _ = cryptorand.Read(b)
	return hex.EncodeToString(b)
}

// newUUID returns a random (version 4) UUID, for event ids.
func newUUID() string {
	var b [16]byte
	_, _ = cryptorand.Read(b[:])
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	h := hex.EncodeToString(b[:])
	return h[0:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:32]
}
