package bugbuster

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kunal-arora-1411/Debuginator/sdks/go/internal/transport"
	"github.com/kunal-arora-1411/Debuginator/sdks/go/internal/wire"
)

func captureBoom() { CaptureError(errBoom) }

// sameBoom captures errBoom with the same stack wherever it is called from: a new goroutine's
// stack starts at the function it runs. The fingerprint includes the callers' frames, so two
// captureBoom calls on different lines of a test are, rightly, two different issues.
func sameBoom() {
	done := make(chan struct{})
	go func() {
		defer close(done)
		CaptureError(errBoom)
	}()
	<-done
}

func TestCaptureErrorSendsACountAndAnExample(t *testing.T) {
	fake := start(t, Options{Release: "1.4.2", Environment: "staging"})
	captureBoom()
	flushOrFail(t)

	items := fake.items(t)
	folds, examples, metas := ofType(items, wire.TypeFold), ofType(items, wire.TypeExemplar), ofType(items, wire.TypeMeta)
	if len(folds) != 1 || len(examples) != 1 || len(metas) != 1 {
		t.Fatalf("want one fold, one example and one meta item, got %d, %d, %d", len(folds), len(examples), len(metas))
	}
	if folds[0].Priority != wire.PriorityNewError || examples[0].Priority != wire.PriorityNewError {
		t.Errorf("a first sighting should have priority 9, got %d and %d", folds[0].Priority, examples[0].Priority)
	}
	fold := decodeAs[sentFold](t, folds[0].Payload)
	event := decodeAs[wire.Event](t, examples[0].Payload)

	if fold.Count != 1 || fold.Service != "orders-api" || fold.Release != "1.4.2" {
		t.Errorf("fold = %+v", fold)
	}
	if len(fold.Exemplars) != 1 || fold.Exemplars[0] != event.EventID {
		t.Errorf("the fold should point at the example: %v vs %s", fold.Exemplars, event.EventID)
	}
	if event.Fingerprint != fold.Fingerprint || !strings.HasPrefix(event.Fingerprint, "fp_") {
		t.Errorf("fingerprints: %s vs %s", event.Fingerprint, fold.Fingerprint)
	}
	if event.Type != wire.EventException || event.ExemplarRole != wire.RoleNovelStack {
		t.Errorf("type %q, role %q", event.Type, event.ExemplarRole)
	}
	if event.Service != (wire.Service{Name: "orders-api", Version: "1.4.2", Environment: "staging"}) {
		t.Errorf("service = %+v", event.Service)
	}
	if event.Source.Function != "go.captureBoom" || !strings.HasSuffix(event.Source.File, "bugbuster_test.go") {
		t.Errorf("source should be the line that captured it, got %+v", event.Source)
	}
	if event.Error == nil || event.Error.Type != "*errors.errorString" || event.Error.Message != "boom" {
		t.Fatalf("error = %+v", event.Error)
	}
	if !strings.HasPrefix(event.Error.Stacktrace, "*errors.errorString: boom\n\ngo.captureBoom()\n\t") {
		t.Errorf("stacktrace = %q", event.Error.Stacktrace)
	}
	if strings.Contains(event.Error.Stacktrace, "runtime.") || strings.Contains(event.Error.Stacktrace, "go.CaptureError") {
		t.Errorf("the runtime's and the SDK's own frames should be left out:\n%s", event.Error.Stacktrace)
	}
	if len(event.Trace.TraceID) != 32 || len(event.Trace.SpanID) != 16 {
		t.Errorf("trace = %+v", event.Trace)
	}
}

func TestRepeatsFoldIntoOneCount(t *testing.T) {
	fake := start(t, Options{})
	for range 500 {
		sameBoom()
	}
	flushOrFail(t)
	folds := ofType(fake.items(t), wire.TypeFold)
	if len(folds) != 1 {
		t.Fatalf("got %d folds, want 1", len(folds))
	}
	if n := decodeAs[sentFold](t, folds[0].Payload).Count; n != 500 {
		t.Errorf("count = %d, want 500", n)
	}

	// Seen before: ordinary priorities from now on.
	fake.reset()
	sameBoom()
	flushOrFail(t)
	items := fake.items(t)
	if p := ofType(items, wire.TypeFold)[0].Priority; p != wire.PriorityCount {
		t.Errorf("fold priority = %d, want 3", p)
	}
	if p := ofType(items, wire.TypeExemplar)[0].Priority; p != wire.PriorityExemplar {
		t.Errorf("example priority = %d, want 2", p)
	}
}

func TestDifferentLinesAreDifferentIssues(t *testing.T) {
	fake := start(t, Options{})
	CaptureError(errBoom)
	CaptureError(errBoom)
	flushOrFail(t)
	if n := len(ofType(fake.items(t), wire.TypeFold)); n != 2 {
		t.Errorf("got %d issues, want 2", n)
	}
}

func TestCaptureMessage(t *testing.T) {
	fake := start(t, Options{})
	CaptureMessage("stock is low for user a@b.io")
	flushOrFail(t)
	event := decodeAs[wire.Event](t, ofType(fake.items(t), wire.TypeExemplar)[0].Payload)
	if event.Type != wire.EventMessage || event.Error.Type != messageType {
		t.Errorf("event = %+v", event)
	}
	if event.Error.Message != "stock is low for user [redacted-email]" {
		t.Errorf("message = %q", event.Error.Message)
	}
}

func TestMessagesAreRedactedOrLeftOut(t *testing.T) {
	fake := start(t, Options{})
	CaptureError(errors.New("login failed: Authorization: Bearer abc.DEF"))
	flushOrFail(t)
	event := decodeAs[wire.Event](t, ofType(fake.items(t), wire.TypeExemplar)[0].Payload)
	if strings.Contains(event.Error.Message, "abc.DEF") || strings.Contains(event.Error.Stacktrace, "abc.DEF") {
		t.Errorf("token not redacted: %+v", event.Error)
	}

	fake = start(t, Options{ExcludeMessages: true})
	CaptureError(errors.New("secret stuff"))
	flushOrFail(t)
	event = decodeAs[wire.Event](t, ofType(fake.items(t), wire.TypeExemplar)[0].Payload)
	if event.Error.Message != "" || strings.Contains(event.Error.Stacktrace, "secret stuff") {
		t.Errorf("ExcludeMessages should leave the message out: %+v", event.Error)
	}
}

func panicky() {
	var m map[string]int
	m["x"] = 1 // assignment to a nil map panics
}

func TestRecoverReportsAndPanicsAgain(t *testing.T) {
	fake := start(t, Options{})

	var repanicked any
	func() {
		defer func() { repanicked = recover() }()
		defer Recover()
		panicky()
	}()
	if repanicked == nil {
		t.Fatal("Recover should panic again")
	}

	// Recover waits for the report, so there is no need to flush.
	event := decodeAs[wire.Event](t, ofType(fake.items(t), wire.TypeExemplar)[0].Payload)
	if event.Error.Type != "runtime.plainError" && !strings.HasPrefix(event.Error.Type, "runtime.") {
		t.Errorf("type = %q", event.Error.Type)
	}
	if event.Source.Function != "go.panicky" {
		t.Errorf("source should be where it panicked, got %+v\n%s", event.Source, event.Error.Stacktrace)
	}
}

func TestRecoverWithAValueThatIsNotAnError(t *testing.T) {
	fake := start(t, Options{})
	func() {
		defer func() { _ = recover() }()
		defer Recover()
		panic(fmt.Sprintf("order %d is broken", 17))
	}()
	event := decodeAs[wire.Event](t, ofType(fake.items(t), wire.TypeExemplar)[0].Payload)
	if event.Error.Type != panicType || event.Error.Message != "order 17 is broken" {
		t.Errorf("error = %+v", event.Error)
	}
}

func TestRecoverWithoutAPanicDoesNothing(t *testing.T) {
	fake := start(t, Options{})
	func() { defer Recover() }()
	flushOrFail(t)
	if n := len(fake.items(t)); n != 0 {
		t.Errorf("sent %d items", n)
	}
}

type validationError struct{ field string }

func (e *validationError) Error() string { return e.field + " is invalid" }

func TestTypeName(t *testing.T) {
	pathErr := &fs.PathError{Op: "open", Path: "/etc/app.yaml", Err: fs.ErrNotExist}
	for err, want := range map[error]string{
		errBoom:                                "*errors.errorString",
		fmt.Errorf("load config: %w", pathErr): "*fs.PathError",
		fmt.Errorf("a: %w", fmt.Errorf("b: %w", &validationError{"email"})): "*bugbuster.validationError",
		errors.Join(&validationError{"x"}, errBoom):                         "*bugbuster.validationError",
		fmt.Errorf("no wrapping: %v", pathErr):                              "*errors.errorString",
		&validationError{"email"}:                                           "*bugbuster.validationError",
	} {
		if got := typeName(err); got != want {
			t.Errorf("typeName(%v) = %q, want %q", err, got, want)
		}
	}
}

type badError struct{}

func (*badError) Error() string { panic("broken Error method") }

func TestAFaultyErrorMethodDoesNotCrashTheApp(t *testing.T) {
	fake := start(t, Options{})
	CaptureError(&badError{})
	flushOrFail(t)
	if n := len(ofType(fake.items(t), wire.TypeExemplar)); n != 1 {
		t.Errorf("want the error reported anyway, got %d examples", n)
	}
}

func TestAFullBufferDropsAndCounts(t *testing.T) {
	opts, _, _ := Options{Project: "orders-api", BufferSize: 2, transport: &fakeTransport{}}.resolve()
	c := newClient(opts)
	for range 5 {
		c.captureError(errBoom, callers(0)) // nothing reads the buffer yet
	}
	if got := c.droppedBufferFull.Load(); got != 3 {
		t.Fatalf("dropped %d, want 3", got)
	}
	c.start()
	defer c.close(context.Background())
	if !c.flush(context.Background()) {
		t.Fatal("flush failed")
	}
	fake := opts.transport.(*fakeTransport)
	meta := decodeAs[wire.DropCounters](t, ofType(fake.items(t), wire.TypeMeta)[0].Payload)
	if meta.DroppedBufferFull != 3 || meta.BufferHighWaterBytes == 0 {
		t.Errorf("meta = %+v", meta)
	}
	if fold := decodeAs[sentFold](t, ofType(fake.items(t), wire.TypeFold)[0].Payload); fold.Count != 2 {
		t.Errorf("count = %d, want the 2 that fit", fold.Count)
	}
	// Reported once: the next batch starts from zero.
	fake.reset()
	c.captureError(errBoom, callers(0))
	c.flush(context.Background())
	if meta := decodeAs[wire.DropCounters](t, ofType(fake.items(t), wire.TypeMeta)[0].Payload); meta.DroppedBufferFull != 0 {
		t.Errorf("drops reported twice: %+v", meta)
	}
}

func TestCapturingNeverWaitsForTheBackend(t *testing.T) {
	block := make(chan struct{})
	opts, _, _ := Options{Project: "orders-api", BufferSize: 100, transport: &fakeTransport{block: block}}.resolve()
	c := newClient(opts)
	c.start()
	defer func() {
		close(block) // first, or close waits for the stuck send
		c.close(context.Background())
	}()

	c.captureError(errBoom, callers(0))
	go c.flush(context.Background()) // gets stuck sending

	started := time.Now()
	for range 100_000 {
		c.captureError(errBoom, callers(0))
	}
	if elapsed := time.Since(started); elapsed > 2*time.Second {
		t.Errorf("100,000 captures took %v while the backend hung", elapsed)
	}
}

func TestBackendDirectivesAreObeyed(t *testing.T) {
	fake := start(t, Options{})
	sameBoom()
	flushOrFail(t)
	fp := decodeAs[sentFold](t, ofType(fake.items(t), wire.TypeFold)[0].Payload).Fingerprint

	// Suppressed: counts only.
	fake.setDirectives(&transport.Directives{ErrorSampleRate: 1, Suppressed: []string{fp}})
	sameBoom()
	flushOrFail(t) // receives the directive
	fake.reset()
	sameBoom()
	flushOrFail(t)
	items := fake.items(t)
	if n := len(ofType(items, wire.TypeExemplar)); n != 0 {
		t.Errorf("sent %d examples of a suppressed fingerprint", n)
	}
	if fold := decodeAs[sentFold](t, ofType(items, wire.TypeFold)[0].Payload); fold.Count != 1 || len(fold.Exemplars) != 0 {
		t.Errorf("fold = %+v", fold)
	}

	// Sampled: nothing kept, everything counted.
	fake.setDirectives(&transport.Directives{ErrorSampleRate: 0})
	sameBoom()
	flushOrFail(t)
	for range 10 {
		sameBoom()
	}
	fake.setDirectives(&transport.Directives{ErrorSampleRate: 1})
	fake.reset()
	CaptureMessage("not sampled, so the next batch is not empty") // brings back the rate of 1
	flushOrFail(t)
	if meta := decodeAs[wire.DropCounters](t, ofType(fake.items(t), wire.TypeMeta)[0].Payload); meta.SampledOut != 10 {
		t.Errorf("sampledOut = %d, want 10", meta.SampledOut)
	}
}

func TestBackendPauseHoldsSendingButKeepsCounting(t *testing.T) {
	clock := time.Now()
	var mu sync.Mutex
	fake := start(t, Options{clock: func() time.Time { mu.Lock(); defer mu.Unlock(); return clock }})

	fake.setDirectives(&transport.Directives{ErrorSampleRate: 1, RetryAfter: time.Minute})
	sameBoom()
	flushOrFail(t)
	fake.reset()

	sameBoom()
	sameBoom()
	if Flush(context.Background()) {
		t.Error("Flush should report that it could not send during a pause")
	}
	if n := len(fake.items(t)); n != 0 {
		t.Fatalf("sent %d items during a pause", n)
	}

	mu.Lock()
	clock = clock.Add(2 * time.Minute)
	mu.Unlock()
	flushOrFail(t)
	if fold := decodeAs[sentFold](t, ofType(fake.items(t), wire.TypeFold)[0].Payload); fold.Count != 2 {
		t.Errorf("count after the pause = %d, want 2", fold.Count)
	}
}

func TestFailedSendsAreCountedAsDropped(t *testing.T) {
	fake := start(t, Options{})
	fake.setFail(errors.New("backend down"))
	for range 3 {
		captureBoom()
	}
	if Flush(context.Background()) {
		t.Error("Flush should report the failure")
	}
	fake.setFail(nil)
	captureBoom()
	flushOrFail(t)
	if meta := decodeAs[wire.DropCounters](t, ofType(fake.items(t), wire.TypeMeta)[0].Payload); meta.DroppedQuota != 3 {
		t.Errorf("droppedQuota = %d, want 3", meta.DroppedQuota)
	}
}

func TestCloseSendsWhatIsLeft(t *testing.T) {
	fake := start(t, Options{})
	captureBoom()
	Close(context.Background())
	if n := len(ofType(fake.items(t), wire.TypeFold)); n != 1 {
		t.Errorf("Close sent %d folds, want 1", n)
	}
	if Enabled() {
		t.Error("still enabled after Close")
	}
	CaptureError(errBoom) // must not panic or block
	if !Flush(context.Background()) {
		t.Error("Flush with nothing to do should succeed")
	}
}

func TestCloseIsTimeLimited(t *testing.T) {
	block := make(chan struct{})
	defer close(block)
	start(t, Options{transport: &fakeTransport{block: block}})
	captureBoom()

	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	started := time.Now()
	Close(ctx)
	if elapsed := time.Since(started); elapsed > time.Second {
		t.Errorf("Close took %v with a hung backend", elapsed)
	}
}

func TestConcurrentCaptures(t *testing.T) {
	fake := start(t, Options{})
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 100 {
				captureBoom()
				if Flush(context.Background()) == false {
					t.Error("flush failed")
				}
			}
		}()
	}
	wg.Wait()
	total := 0
	for _, it := range ofType(fake.items(t), wire.TypeFold) {
		total += decodeAs[sentFold](t, it.Payload).Count
	}
	if total != 800 {
		t.Errorf("counted %d, want 800", total)
	}
}

func TestInitWithoutAnAPIKeyLeavesReportingOff(t *testing.T) {
	t.Setenv("BUGBUSTER_API_KEY", "")
	if err := Init(Options{Project: "orders-api"}); err != nil {
		t.Fatal(err)
	}
	if Enabled() {
		t.Fatal("reporting should be off without an API key")
	}
	CaptureError(errBoom) // a no-op
	func() {
		defer func() { _ = recover() }()
		defer Recover()
		panic("still panics")
	}()
}

func TestInitRejectsWrongOptions(t *testing.T) {
	t.Setenv("BUGBUSTER_API_KEY", "bb_key")
	t.Setenv("BUGBUSTER_BACKEND_URL", "")
	opts := Options{AgentSocketPath: os.DevNull + "-missing"}

	opts.Project = " "
	if err := Init(opts); err == nil {
		t.Error("a missing project should be an error")
	}
	opts.Project = "orders-api"
	if err := Init(opts); err == nil || Enabled() {
		t.Error("no backend URL and no Agent should be an error")
	}
	opts.BackendURL = "bugbuster.example.com"
	if err := Init(opts); err == nil {
		t.Error("a URL without a scheme should be an error")
	}
}

func TestOptionsFromTheEnvironment(t *testing.T) {
	t.Setenv("BUGBUSTER_API_KEY", "bb_key")
	t.Setenv("BUGBUSTER_BACKEND_URL", "https://bugbuster.example.com/")
	t.Setenv("BUGBUSTER_ENVIRONMENT", "staging")
	t.Setenv("BUGBUSTER_RELEASE", "abc123")
	got, enabled, err := Options{Project: "orders-api", AgentSocketPath: os.DevNull + "-missing"}.resolve()
	if err != nil || !enabled {
		t.Fatal(err, enabled)
	}
	if got.APIKey != "bb_key" || got.BackendURL != "https://bugbuster.example.com/ingest" ||
		got.Environment != "staging" || got.Release != "abc123" {
		t.Errorf("resolved = %+v", got)
	}
	if _, ok := got.newTransport().(*transport.HTTP); !ok {
		t.Error("without an Agent, errors go over HTTPS")
	}
}

func TestIngestURL(t *testing.T) {
	for in, want := range map[string]string{
		"https://bb.example.com":          "https://bb.example.com/ingest",
		"https://bb.example.com/":         "https://bb.example.com/ingest",
		"https://bb.example.com/ingest":   "https://bb.example.com/ingest",
		"http://localhost:8080/bb/ingest": "http://localhost:8080/bb/ingest",
	} {
		if got, err := ingestURL(in); err != nil || got != want {
			t.Errorf("ingestURL(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
}
