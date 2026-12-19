package bugbuster

import (
	"fmt"
	"runtime"
	"sync/atomic"
	"testing"

	"github.com/kunal-arora-1411/Debuginator/sdks/go/internal/fingerprint"
	"github.com/kunal-arora-1411/Debuginator/sdks/go/internal/redact"
	"github.com/kunal-arora-1411/Debuginator/sdks/go/internal/wire"
)

// An error storm: tens of thousands of one error, as fast as a goroutine can capture them. The
// SDK must count every one at default settings, and build only the handful of events it sends.
// (The Node SDK's test/unit/storm.test.ts checks the same.)
func TestAStormIsCountedWithoutDrops(t *testing.T) {
	const storm = 50_000
	fake := start(t, Options{})
	c := current.Load()
	var built atomic.Int64
	c.newID = func() string { built.Add(1); return newUUID() }

	inGoroutine(func() {
		for i := range storm {
			CaptureError(fmt.Errorf("order o_%d: %w", i, errBoom)) // one line, so one stack
		}
	})
	flushOrFail(t)

	items := fake.items(t)
	count := 0
	for _, it := range ofType(items, wire.TypeFold) {
		count += decodeAs[sentFold](t, it.Payload).Count
	}
	dropped := 0
	for _, it := range ofType(items, wire.TypeMeta) {
		dropped += decodeAs[wire.DropCounters](t, it.Payload).DroppedBufferFull
	}
	t.Logf("%d counted, %d dropped, %d events built, on %d CPUs", count, dropped, built.Load(), runtime.GOMAXPROCS(0))
	if count+dropped != storm {
		t.Errorf("counted %d and dropped %d, want %d in all", count, dropped, storm)
	}
	if dropped > storm/1000 {
		t.Errorf("dropped %d of %d: the background goroutine fell behind", dropped, storm)
	}
	if n := built.Load(); n > 2 {
		t.Errorf("built %d events for one issue in one window, want only its examples (2)", n)
	}
}

func TestStackCacheGivesWhatWorkingItOutWould(t *testing.T) {
	rules := newFrameRules(nil)
	cache := newStackCache("orders-api", rules, defaultStackCacheBytes)
	var stacks []stack
	for range 1000 {
		stacks = append(stacks, callers(0)) // one line, so one stack
	}
	for _, s := range stacks {
		frames := rules.frames(s)
		info := cache.lookup("*errors.errorString", &s)
		if want := fingerprint.Compute("*errors.errorString", frames, "orders-api"); info.fingerprint != want {
			t.Fatalf("fingerprint %s, want %s", info.fingerprint, want)
		}
		if source := sourceOf(frames); info.source != (wire.Source{Function: source.Function, File: source.File, Line: source.Line}) {
			t.Fatalf("source %+v, want %+v", info.source, source)
		}
		if want := redact.String(formatFrames(frames)); info.frames != want {
			t.Fatalf("frames %q, want %q", info.frames, want)
		}
	}
	if cache.len() != 1 {
		t.Errorf("cached %d entries for one stack", cache.len())
	}

	// A different type or a different stack is a different entry.
	other := callers(0)
	a := cache.lookup("*errors.errorString", &stacks[0])
	b := cache.lookup("*fs.PathError", &stacks[0])
	d := cache.lookup("*errors.errorString", &other)
	if a.fingerprint == b.fingerprint || a.fingerprint == d.fingerprint || cache.len() != 3 {
		t.Errorf("want three different entries, got %d: %s %s %s", cache.len(), a.fingerprint, b.fingerprint, d.fingerprint)
	}
}

func TestStackCacheStaysUnderItsCap(t *testing.T) {
	stacks := make([]stack, 50)
	for i := range stacks {
		stacks[i] = callers(0)
		stacks[i].pcs[0] += uintptr(i) // tell them apart; the frames read the same
	}
	cache := newStackCache("orders-api", newFrameRules(nil), 10*1024)
	for i := range stacks {
		cache.lookup("T", &stacks[i])
		if cache.used > cache.capacity {
			t.Fatalf("used %d bytes, over the cap of %d", cache.used, cache.capacity)
		}
	}
	if n := cache.len(); n == 0 || n == len(stacks) {
		t.Fatalf("holds %d of %d stacks; want some, not all", n, len(stacks))
	}
	// The newest are kept, the oldest dropped.
	if _, ok := cache.entries[cacheKey("T", &stacks[len(stacks)-1])]; !ok {
		t.Error("the newest stack should be kept")
	}
	if _, ok := cache.entries[cacheKey("T", &stacks[0])]; ok {
		t.Error("the oldest stack should be dropped first")
	}
}

func cacheKey(typeName string, s *stack) string {
	c := &stackCache{}
	c.lookupKey(typeName, s)
	return string(c.key)
}

// BenchmarkProcess is the background goroutine's cost per occurrence of an error it has seen.
func BenchmarkProcess(b *testing.B) {
	opts, _, _ := Options{Project: "orders-api", transport: &fakeTransport{}}.resolve()
	c := newClient(opts)
	cp := capture{kind: wire.EventException, typeName: "*errors.errorString", message: "boom", stack: callers(0)}
	b.ReportAllocs()
	b.ResetTimer()
	for range b.N {
		c.process(&cp)
	}
}

// BenchmarkCaptureError is the cost to the goroutine that captures an error.
func BenchmarkCaptureError(b *testing.B) {
	opts, _, _ := Options{Project: "orders-api", transport: &fakeTransport{}, BufferSize: 1 << 20}.resolve()
	c := newClient(opts)
	current.Store(c)
	defer current.Store(nil)
	b.ReportAllocs()
	b.ResetTimer()
	for range b.N {
		if len(c.queue) == cap(c.queue) {
			b.StopTimer()
			for len(c.queue) > 0 {
				<-c.queue
			}
			b.StartTimer()
		}
		CaptureError(errBoom)
	}
}
