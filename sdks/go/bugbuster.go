package bugbuster

import (
	"context"
	"sync/atomic"
)

var current atomic.Pointer[client]

// Init starts reporting this service's errors. Call it once, early in main:
//
//	func main() {
//		if err := bugbuster.Init(bugbuster.Options{Project: "orders-api"}); err != nil {
//			log.Print(err)
//		}
//		defer bugbuster.Close(context.Background())
//		...
//	}
//
// Without an API key (Options.APIKey or $BUGBUSTER_API_KEY), reporting stays off and Init
// returns nil: that is how to leave it off on your own machine and in tests. Init returns an
// error only when the options are wrong, and reporting is then off too.
//
// Calling Init again replaces the previous configuration, after sending what it holds.
func Init(opts Options) error {
	resolved, enabled, err := opts.resolve()
	var next *client
	if err == nil && enabled {
		next = newClient(resolved)
		next.start()
	}
	if previous := current.Swap(next); previous != nil {
		ctx, cancel := context.WithTimeout(context.Background(), DefaultFlushTimeout)
		previous.close(ctx)
		cancel()
	}
	return err
}

// Enabled reports whether errors are being reported.
func Enabled() bool { return current.Load() != nil }

// CaptureError reports err. It returns at once: the error is sent in the background. A nil
// err is ignored.
//
// Errors are grouped into issues by their type and stack. Go errors do not record where they
// were created, so the stack is the one that called CaptureError, unless an error in err's
// chain carries its own: one wrapped with WithStack, or one from github.com/pkg/errors (or
// another library with its StackTrace method). Capture errors where they happen, or wrap them
// with WithStack there: otherwise every error captured on one line, such as in middleware that
// reports every handler's error, is grouped as one issue.
func CaptureError(err error) {
	if err == nil {
		return
	}
	if c := current.Load(); c != nil {
		s, ok := stackFromChain(err)
		if !ok {
			s = callers(1)
		}
		c.captureError(err, s)
	}
}

// CaptureMessage reports a problem that is not an error value. Messages are grouped by the
// stack that called CaptureMessage, not by their text.
func CaptureMessage(message string) {
	if c := current.Load(); c != nil {
		c.captureMessage(message, callers(1))
	}
}

// Recover reports a panic and then panics again with the same value, so the program behaves as
// it would without BugBuster. It must be deferred directly:
//
//	defer bugbuster.Recover()
//
// Before panicking again it waits up to 2 seconds for the report to be sent, because an
// unrecovered panic ends the program. Go has no hook for panics nobody recovers, so each
// goroutine that may panic needs its own deferred Recover.
func Recover() {
	value := recover()
	if value == nil {
		return
	}
	if c := current.Load(); c != nil {
		c.capturePanic(value, callers(1))
		ctx, cancel := context.WithTimeout(context.Background(), DefaultFlushTimeout)
		c.flush(ctx)
		cancel()
	}
	panic(value)
}

// Flush sends everything captured so far and waits for it to be sent, or for ctx to end. A ctx
// without a deadline waits at most 2 seconds. It reports whether everything was sent.
//
// Call it before a short-lived program or serverless function returns; a long-running server
// sends every 5 seconds by itself.
func Flush(ctx context.Context) bool {
	c := current.Load()
	if c == nil {
		return true
	}
	ctx, cancel := withDefaultTimeout(ctx)
	defer cancel()
	return c.flush(ctx)
}

// Close sends what is left and stops reporting, waiting at most until ctx ends (2 seconds if
// it has no deadline). Defer it in main: Go runs no code when a program exits, so errors
// captured just before exit are otherwise lost. os.Exit skips deferred calls.
func Close(ctx context.Context) {
	c := current.Swap(nil)
	if c == nil {
		return
	}
	ctx, cancel := withDefaultTimeout(ctx)
	defer cancel()
	c.close(ctx)
}

func withDefaultTimeout(ctx context.Context) (context.Context, context.CancelFunc) {
	if ctx == nil {
		ctx = context.Background()
	}
	if _, ok := ctx.Deadline(); ok {
		return ctx, func() {}
	}
	return context.WithTimeout(ctx, DefaultFlushTimeout)
}
