package bugbuster

import (
	"errors"
	"fmt"
	"io"
	"strings"
	"testing"

	pkgerrors "github.com/pkg/errors"

	"github.com/kunal-arora-1411/Debuginator/sdks/go/internal/wire"
)

// middleware captures every error the same way, from one line, as HTTP middleware does. Not
// inlined: the compiler would give its closure a different name at each call site.
//
//go:noinline
func middleware(handler func() error) {
	inGoroutine(func() { CaptureError(handler()) })
}

// examples flushes and returns the events sent, in order.
func examples(t *testing.T, fake *fakeTransport) []wire.Event {
	t.Helper()
	flushOrFail(t)
	var out []wire.Event
	for _, it := range ofType(fake.items(t), wire.TypeExemplar) {
		out = append(out, decodeAs[wire.Event](t, it.Payload))
	}
	fake.reset()
	return out
}

func chargeCard() error   { return WithStack(errBoom) }
func reserveStock() error { return WithStack(errBoom) }

func TestWithStackTellsApartErrorsCapturedInOnePlace(t *testing.T) {
	fake := start(t, Options{})

	// Without it, the stack is the middleware's, so both are one issue.
	middleware(func() error { return errBoom })
	middleware(func() error { return errBoom })
	if got := examples(t, fake); len(got) != 2 || got[0].Fingerprint != got[1].Fingerprint {
		t.Fatalf("plain errors captured on one line should be one issue (first and last examples): %+v", got)
	}

	middleware(chargeCard)
	middleware(reserveStock)
	got := examples(t, fake)
	if len(got) != 2 || got[0].Fingerprint == got[1].Fingerprint {
		t.Fatalf("errors wrapped in different places should be two issues: %+v", got)
	}
	if got[0].Source.Function != "go.chargeCard" || got[1].Source.Function != "go.reserveStock" {
		t.Errorf("the source should be where WithStack was called: %+v, %+v", got[0].Source, got[1].Source)
	}
	if got[0].Error.Type != "*errors.errorString" || got[0].Error.Message != "boom" {
		t.Errorf("WithStack should change neither the type nor the message: %+v", got[0].Error)
	}
	if !strings.HasPrefix(got[0].Error.Stacktrace, "*errors.errorString: boom\n\ngo.chargeCard()\n") ||
		strings.Contains(got[0].Error.Stacktrace, "WithStack") {
		t.Errorf("the stack should start at WithStack's caller, without the SDK's frames:\n%s", got[0].Error.Stacktrace)
	}
}

func TestWithStackKeepsTheError(t *testing.T) {
	if WithStack(nil) != nil {
		t.Error("WithStack(nil) should be nil")
	}
	err := fmt.Errorf("charge: %w", WithStack(io.EOF))
	if !errors.Is(err, io.EOF) || err.Error() != "charge: EOF" {
		t.Errorf("errors.Is and the message should see through WithStack: %v", err)
	}
	if got := typeName(err); got != "*errors.errorString" {
		t.Errorf("type = %s", got)
	}
}

func origin() error { return WithStack(errBoom) }

func TestTheDeepestStackWins(t *testing.T) {
	fake := start(t, Options{})
	middleware(func() error { return WithStack(fmt.Errorf("checkout: %w", origin())) })
	got := examples(t, fake)
	if len(got) != 1 || got[0].Source.Function != "go.origin" {
		t.Errorf("the stack closest to where the error happened should win: %+v", got)
	}
}

func loadConfig() error { return pkgerrors.New("config is missing") }
func readOrder() error  { return pkgerrors.Wrap(io.ErrUnexpectedEOF, "read order") }

func TestStacksFromPkgErrors(t *testing.T) {
	fake := start(t, Options{})
	middleware(loadConfig)
	middleware(func() error { return fmt.Errorf("handler: %w", readOrder()) })
	got := examples(t, fake)
	if len(got) != 2 {
		t.Fatalf("want two issues, got %d", len(got))
	}
	if got[0].Source.Function != "go.loadConfig" || got[1].Source.Function != "go.readOrder" {
		t.Errorf("the source should be where pkg/errors recorded the stack: %+v, %+v", got[0].Source, got[1].Source)
	}
	if !strings.Contains(got[0].Error.Stacktrace, "withstack_test.go") || strings.Contains(got[0].Error.Stacktrace, "pkg/errors") {
		t.Errorf("stacktrace:\n%s", got[0].Error.Stacktrace)
	}
	// pkg/errors' Wrap only adds a message and a stack: the type is the wrapped error's.
	if got[0].Error.Type != "*errors.fundamental" || got[1].Error.Type != "*errors.errorString" {
		t.Errorf("types = %s, %s", got[0].Error.Type, got[1].Error.Type)
	}
	if got[1].Error.Message != "handler: read order: unexpected EOF" {
		t.Errorf("message = %q", got[1].Error.Message)
	}
}

// tracedError has a StackTrace method of its own, as other error libraries do.
type tracedError struct{ pcs []uintptr }

func (e *tracedError) Error() string         { return "traced" }
func (e *tracedError) StackTrace() []uintptr { return e.pcs }

func newTraced() error {
	s := callers(0)
	return &tracedError{pcs: s.pcs[:s.n]}
}

// Errors whose stack can't be used.
type (
	faultyTrace  struct{}            // StackTrace panics
	otherTrace   struct{ err error } // StackTrace returns something else
	faultyUnwrap struct{}            // Unwrap panics
	selfWrapping struct{}            // the chain never ends
)

func (e *faultyTrace) Error() string         { return "faulty" }
func (e *faultyTrace) StackTrace() []uintptr { panic("no stack") }
func (e *otherTrace) Error() string          { return "other" }
func (e *otherTrace) StackTrace() []string   { return []string{"not program counters"} }
func (e *otherTrace) Unwrap() error          { return e.err }
func (e *faultyUnwrap) Error() string        { return "faulty unwrap" }
func (e *faultyUnwrap) Unwrap() error        { panic("cannot unwrap") }
func (e *selfWrapping) Error() string        { return "loop" }
func (e *selfWrapping) Unwrap() error        { return e }

func TestStacksFromOtherLibraries(t *testing.T) {
	fake := start(t, Options{})
	middleware(newTraced)
	if got := examples(t, fake); len(got) != 1 || got[0].Source.Function != "go.newTraced" {
		t.Errorf("a StackTrace() []uintptr method should be read: %+v", got)
	}
}

func TestErrorsWithoutAUsableStack(t *testing.T) {
	for _, err := range []error{
		&faultyTrace{},
		&otherTrace{err: errBoom},
		&faultyUnwrap{},
		&selfWrapping{},
		&tracedError{}, // an empty stack
		fmt.Errorf("x: %w", errBoom),
	} {
		if _, ok := stackFromChain(err); ok {
			t.Errorf("%T: found a stack", err)
		}
	}
	if s, ok := stackFromChain(&otherTrace{err: WithStack(errBoom)}); !ok || s.n == 0 {
		t.Error("a stack deeper in the chain should still be found")
	}

	// And capturing them falls back to the caller's stack, without crashing the app.
	fake := start(t, Options{})
	middleware(func() error { return &faultyTrace{} })
	if got := examples(t, fake); len(got) != 1 || !strings.HasPrefix(got[0].Source.Function, "go.middleware") {
		t.Errorf("want the capture's own stack: %+v", got)
	}
}
