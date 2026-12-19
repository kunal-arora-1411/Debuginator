# BugBuster Go SDK

Reports a Go service's errors and panics to BugBuster. It sends the same data as the Node and
Python SDKs, so the same bug groups the same way in the dashboard whichever language reported it.

> **Work in progress** ([#15](https://github.com/kunal-arora-1411/Debuginator/issues/15)). This is
> the core: errors, panics and messages. `log/slog`, `net/http` middleware and trace propagation
> come next. It is not released yet.

```go
import bugbuster "github.com/kunal-arora-1411/Debuginator/sdks/go"

func main() {
	if err := bugbuster.Init(bugbuster.Options{Project: "orders-api"}); err != nil {
		log.Print(err)
	}
	defer bugbuster.Close(context.Background())

	// in a goroutine that may panic:
	defer bugbuster.Recover()

	if err := charge(order); err != nil {
		bugbuster.CaptureError(err)
	}
}

func charge(order Order) error {
	if err := gateway.Charge(order); err != nil {
		return bugbuster.WithStack(err) // report where it happened, not where it was captured
	}
	return nil
}
```

It needs Go 1.22 or newer, and nothing outside the standard library.

## Capture errors where they happen, or wrap them with `WithStack`

Errors are grouped into issues by their type and their stack. **Go errors don't record where
they were created**, so the stack reported is the one that called `CaptureError`. Where errors
are captured in one place for many kinds of failure, such as HTTP middleware that reports every
handler's error, every `errors.New` or `fmt.Errorf` error then has the same stack and is
grouped as **one issue**.

So either call `CaptureError` where the error happens, or wrap the error there with
`bugbuster.WithStack(err)`, which records the stack at that point. `WithStack` changes neither
the message nor the type, and `errors.Is` and `errors.As` see through it.

Errors from [`github.com/pkg/errors`](https://github.com/pkg/errors) (`errors.New`, `Wrap`,
`WithStack`), and from other libraries with its `StackTrace()` method, already carry a stack,
and it is used. When several errors in a chain carry one, the deepest is used, as it is the
closest to where the error happened.

The message is never part of the grouping: messages hold ids, which differ every time.

## Settings

| Variable                |                                                                                                                       |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `BUGBUSTER_API_KEY`     | Your organization's API key. **Without it, nothing is reported**, so leave it unset on your own machine and in tests. |
| `BUGBUSTER_BACKEND_URL` | Your BugBuster address, such as `https://bugbuster.example.com`. Not needed when an Agent is running.                 |
| `BUGBUSTER_ENVIRONMENT` | Optional; `production` by default                                                                                     |
| `BUGBUSTER_RELEASE`     | Optional; your version or commit                                                                                      |

Each has an `Options` field of the same name that takes precedence. See the `Options` type for
the rest.

## What it does

- **Never slows the app down.** `CaptureError` records the stack and hands it to a background
  goroutine through a buffer. When the buffer is three-quarters full, the capturing goroutine
  yields its turn once, so the background goroutine can catch up; when it is full, the error is
  dropped and counted, never waited for.
- **Counts repeats instead of sending them.** Every 5 seconds it sends one count per error, with
  up to six full examples, so an error storm is a handful of records. The work done per stack
  (reading frames, the fingerprint, redacting the stack) is done once and remembered, and a
  full event is built only for the examples sent, so 50,000 occurrences of one error are
  counted without dropping any.
- **Hides private data.** Emails, tokens, card numbers, passwords in URLs and API keys in
  messages become `[redacted-...]` before anything leaves the process. `ExcludeMessages: true`
  leaves messages out entirely.
- **Sends through the BugBuster Agent** when one listens on `/var/run/bugbuster/agent.sock`, and
  straight to the backend otherwise. On Windows it always sends straight to the backend. It
  speaks the Agent's protocol 1, one connection per batch; protocol 2 comes in a later change.
- **Obeys the backend** when, in direct mode, it asks to sample errors, send counts only for an
  error it has enough examples of, or pause. Behind an Agent that needs protocol 2.

## Good to know

- **Capture errors where they happen, or wrap them with `WithStack`.** See above.
- **Panics need `defer bugbuster.Recover()`** in each goroutine that may panic: Go has no hook
  for a panic nobody recovers. `Recover` reports the panic, waits up to 2 seconds for it to be
  sent, and panics again.
- **Defer `Close` in `main`.** Go runs no code when a program exits, so without it the last
  few seconds of errors are lost. `os.Exit` and `log.Fatal` skip deferred calls.

## Development

```bash
gofmt -l .
go vet ./...
go test -race ./...
```

CI runs the same checks on every pull request that touches `sdks/` or `packages/types`, with Go 1.22 and
the latest Go (`.github/workflows/go.yml`).

The tests check what the SDK sends against [`sdks/contract`](../contract), the files every
BugBuster SDK is tested against.

| File                    | Job                                                                          |
| ----------------------- | ---------------------------------------------------------------------------- |
| `bugbuster.go`          | The public functions                                                         |
| `client.go`             | The buffer, the background goroutine and sending                             |
| `stack.go`, `errors.go` | Reading stacks, and naming errors                                            |
| `withstack.go`          | `WithStack`, and stacks carried by errors                                    |
| `stackcache.go`         | What each stack works out to, remembered                                     |
| `internal/fingerprint`  | Which issue an error belongs to                                              |
| `internal/fold`         | Counting repeats between sends                                               |
| `internal/redact`       | Hiding private data                                                          |
| `internal/transport`    | The Agent socket and HTTPS                                                   |
| `internal/wire`         | The format that is sent. Must match [`packages/types`](../../packages/types) |
