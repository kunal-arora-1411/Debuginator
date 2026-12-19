package bugbuster

import (
	"reflect"
	"sync"
)

// WithStack returns err with the stack of the code that called WithStack, so CaptureError
// reports where the error happened instead of where it was captured. It returns nil for a nil
// err. The result's message is err's, and errors.Is, errors.As and errors.Unwrap see through
// it to err.
//
// Use it where an error is created or first returned, when it will be captured somewhere
// else, such as HTTP middleware that reports every handler's error:
//
//	if err := db.Ping(ctx); err != nil {
//		return bugbuster.WithStack(err)
//	}
//
// Without it, every error captured on the same line has the same stack, so errors that
// happened in different places are grouped as one issue.
func WithStack(err error) error {
	if err == nil {
		return nil
	}
	s := callers(1)
	return &withStack{err: err, pcs: append([]uintptr(nil), s.pcs[:s.n]...)}
}

type withStack struct {
	err error
	pcs []uintptr
}

func (w *withStack) Error() string { return w.err.Error() }
func (w *withStack) Unwrap() error { return w.err }

// stackFromChain returns the stack recorded by an error in err's chain: one wrapped with
// WithStack, or one with a pkg/errors-style StackTrace method (github.com/pkg/errors, and the
// libraries that copy it). When several carry one, the deepest wins: it is the closest to
// where the error happened, because each wrapper is added on the way out.
//
// It runs on the capturing goroutine, so it never panics, whatever the errors do.
func stackFromChain(err error) (s stack, ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	for range maxChain {
		if pcs, has := ownStack(err); has {
			s.n = copy(s.pcs[:], pcs)
			ok = true
		}
		if err = unwrapFirst(err); err == nil {
			break
		}
	}
	return s, ok
}

// maxChain bounds how far a chain is followed, in case an error wraps itself.
const maxChain = 100

func ownStack(err error) ([]uintptr, bool) {
	if w, ok := err.(*withStack); ok {
		return w.pcs, true
	}
	method := stackTraceMethod(reflect.TypeOf(err))
	if method < 0 {
		return nil, false
	}
	trace := reflect.ValueOf(err).Method(method).Call(nil)[0]
	if trace.Len() == 0 {
		return nil, false
	}
	pcs := make([]uintptr, min(trace.Len(), maxFrames))
	for i := range pcs {
		// pkg/errors' Frame is the program counter runtime.Callers returned.
		pcs[i] = uintptr(trace.Index(i).Uint())
	}
	return pcs, true
}

// stackTraceMethods remembers, per error type, the index of its StackTrace method, or -1.
var stackTraceMethods sync.Map

// stackTraceMethod finds a method `StackTrace() T` where T is a slice of a uintptr type, as
// pkg/errors' `StackTrace() errors.StackTrace` is ([]errors.Frame, and Frame is a uintptr). It
// is found by reflection so that the SDK does not depend on pkg/errors.
func stackTraceMethod(t reflect.Type) int {
	if t == nil {
		return -1
	}
	if index, ok := stackTraceMethods.Load(t); ok {
		return index.(int)
	}
	index := -1
	if m, ok := t.MethodByName("StackTrace"); ok && m.Type.NumIn() == 1 && m.Type.NumOut() == 1 {
		out := m.Type.Out(0)
		if out.Kind() == reflect.Slice && out.Elem().Kind() == reflect.Uintptr {
			index = m.Index
		}
	}
	stackTraceMethods.Store(t, index)
	return index
}

// unwrapFirst returns the error err wraps, or the first of those it joins, or nil.
func unwrapFirst(err error) error {
	switch e := err.(type) {
	case interface{ Unwrap() error }:
		return e.Unwrap()
	case interface{ Unwrap() []error }:
		if wrapped := e.Unwrap(); len(wrapped) > 0 {
			return wrapped[0]
		}
	}
	return nil
}
