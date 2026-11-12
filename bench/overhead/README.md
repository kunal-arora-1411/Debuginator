# Overhead: what telemetry costs the app

`bench/storm` floods each SDK with 50,000 errors. This one runs an ordinary service under load and
asks: **how much does the same service slow down with BugBuster in it, and with OpenTelemetry in
it — and where does that time go, step by step?**

```bash
pnpm build
pnpm bench:overhead -- --out results.md   # no telemetry vs BugBuster vs OpenTelemetry (~15 min)
pnpm bench:stages -- --out stages.md      # step by step, both SDKs (~20 s)
```

Latest results: [results.md](results.md) and [stages.md](stages.md) — Intel i5-13500H, Linux (WSL2),
Node 22.23.4.

## How it works

- **The service** ([`service.mjs`](service.mjs)) is a small orders API on Node's `http` server:
  each request prices an order (12 line items) and answers with JSON. Some requests fail with an
  error thrown three calls deep; the error handler reports it and answers 500.
- **The setups**, nothing else different:
  - **no telemetry**,
  - **BugBuster, direct**: `init()` and the request middleware (`bb.requestHandler`, as an Express
    app mounts it), `bb.captureException(error)` in the error handler, sending straight to a local
    backend over HTTP,
  - **BugBuster, via Agent**: the same, writing to a real Agent process over its Unix socket,
  - **BugBuster + request logs**: the same with `logRequests: true`, so the middleware also writes
    an access-log line for every request — direct, via the Agent, and with a log buffer sized to
    keep every line (`logBufferBytes`: 256 MB instead of the default 4 MB),
  - **BugBuster + request logs grouped**: `logRequests: { group: true }` — per-route counts,
    status codes and latency, full lines only for failed, slow and a few example requests —
    direct and via the Agent,
  - **OpenTelemetry**: what its HTTP instrumentation does per request — a server span with HTTP
    attributes, made active for the request (`AsyncLocalStorage` context manager), the error
    recorded on it (`recordException`, status ERROR), spans exported over OTLP/protobuf by the
    `BatchSpanProcessor`, every setting at its default. Written by hand to match
    `@opentelemetry/instrumentation-http`, without that package's other work.
- **The load** ([`run.mjs`](run.mjs)): 20,000 requests per run, 32 at a time over keep-alive
  connections, after 2,000 warm-up requests, from a separate process. Each run starts fresh
  processes; setups are interleaved run by run; tables show medians of 5 runs.
- **Measured from the start of the load to the end of the SDK's final flush**, so work an SDK
  leaves for its flush (BugBuster's log lines) counts as much as work done during the requests.
- **The stand-in backend runs in a process of its own** ([`collector-process.mjs`](collector-process.mjs)),
  so counting what it receives cannot slow the load generator.
- **Scenarios:** `clean` (no request fails), `some` (1 in 10 fails, 10 kinds of error), `storm`
  (every request fails with the same error — an outage).
- **Step by step** ([`stages.mjs`](stages.mjs)) runs each thing each SDK does, on its own, over
  50,000 errors or log lines: from the request middleware to the bytes leaving for the backend.

**App CPU per request** is the number to read. Wall-clock time moves by ±10% from run to run at
this request rate; CPU per request by about ±5 µs, more in single outlier runs.

## What it found

Medians of 5 runs; brackets give the lowest and highest run. Between full runs, the same setup's
median moves by up to about 10 µs, and the machine itself can change speed: in the latest run the
service took about 30 µs of CPU per request with no telemetry, where earlier runs on the same
laptop measured about 60 µs. So compare setups within one run, not across runs.

### App CPU added per request, over the same service with no telemetry (latest run)

| | No request fails | 1 in 10 fails | Every request fails |
|---|---:|---:|---:|
| BugBuster, errors only, direct | −1 [−1..+9] | +3 [+1..+4] | +18 [+11..+36] |
| BugBuster, errors only, via Agent | +1 [0..+6] | +2 [+1..+3] | +20 [+14..+25] |
| BugBuster + a log line per request, direct | +17 [+12..+23] | +18 [+16..+20] | +36 [+29..+53] |
| BugBuster + a log line per request, via Agent | +9 [+7..+11] | +12 [+11..+15] | +29 [+24..+77] |
| **BugBuster + request logs grouped, direct** | **+1** [−1..+18] | +15 [+13..+17] | +37 [+32..+55] |
| **BugBuster + request logs grouped, via Agent** | **+1** [+1..+4] | **+9** [+6..+10] | +37 [+25..+42] |
| OpenTelemetry, a span per request | +14 [+11..+18] | +21 [+18..+30] | +76 [+67..+91] |

| 22,000 requests, none failing | Sent | Records | Peak memory | Longest event-loop pause |
|---|---:|---:|---:|---:|
| BugBuster, errors only | — | 0 | 76 MB | 2–3 ms |
| BugBuster + request logs grouped, via Agent | 0.7 KB | 5 | 76 MB | 3 ms |
| BugBuster + request logs grouped, direct | 2.2 KB | 5 | 76 MB | 8 ms |
| BugBuster + a log line per request, via Agent | 1.0 MB | 22,000 | 101 MB | 4 ms |
| BugBuster + a log line per request, direct | 8.3 MB | 22,000 | 116 MB | 4 ms |
| OpenTelemetry | 6.3 MB | 22,000 | 101 MB | 9 ms |
| _No telemetry_ | — | — | _71 MB_ | _2 ms_ |

Every error was counted, and every request either delivered as a line or counted in its route,
in every run: 22,000 of 22,000.

- **Grouped request logs cost about what errors-only does.** With no request failing, all 22,000
  requests are counted in 5 records (one route's totals, and 4 example lines) for about 1 µs per
  request, against 9–17 µs for a line per request and 14 µs for OpenTelemetry's span per request.
- **Failures still cost a line each.** Grouping keeps the full line of every failed request, so
  with 1 in 10 failing it sends 2,204 lines (the 2,200 failures and 4 examples), and with every
  request failing it costs the same as a line per request. Those lines repeat what the folded
  error already records (its count and up to 6 complete examples); see the fixes below.
- **In an outage, every BugBuster setup costs under half of OpenTelemetry,** whose spans each carry
  the exception: 31 MB sent against 1 MB (via the Agent).
- **Direct mode costs more than via the Agent whenever many lines are sent** (+15 against +9 µs at
  1 in 10 failing): it sends them uncompressed over HTTP, where the Agent compresses them about 8
  to 1 on its own CPU.

### Before and after: request logs sent as they come (earlier runs)

The first runs of this benchmark found the log path holding every line for the 5-second flush,
then building, sizing and encoding all of them at once. The SDK now encodes each line within
milliseconds of it being written, a few milliseconds of work at a time, and sends a batch as soon
as it reaches 512 KB (or after 1 second on a quiet service). Same machine, a log line per request,
no request failing:

| | Before | After |
|---|---:|---:|
| Lines delivered, default 4 MB log buffer | 5,509 of 22,000 (75% dropped, counted) | **22,000 of 22,000** |
| Longest event-loop pause, every line kept | 280 ms | **10 ms** |
| App CPU added per request, every line kept, direct | +55 µs | **+40 µs** |
| Peak memory, every line kept | 166 MB | **117 MB** |
| App CPU per line, from capture to bytes ready to send | ~16 µs | **~6.9 µs** |

Where a log line's time goes now ([stages.md](stages.md), 50,000 lines):

| Step | Where | Per line | Before |
|---|---|---:|---:|
| Write the line and capture it | app, request | 1.4 µs | 1.5 µs |
| Encode it once: sanitize fields, redact, id, timestamp, size | app, fold pass | 4.8 µs | 14.7 µs (build 9.4 + size 2.1 + encode 3.1) |
| Join a batch | app, send | 0.7 µs | — |
| Send (direct, HTTP) | app, send | 1.3 µs | 1.9 µs |

What made the line cheaper: redaction runs its three patterns only on a string that could
contain an email, a token or a card number (most log text cannot); each field name is checked
for secrets once, not on every line; and a line is serialized once, into its final form.

### Where the time goes

From [stages.md](stages.md) (latest run), one failing request, one error repeated:

| Step | BugBuster | OpenTelemetry |
|---|---:|---:|
| Per request: ids and request context (BugBuster) / start a span with attributes, make it active (OTel) | 0.5 µs | 3.4 µs |
| Report the error: `captureException` / `recordException` + status | 0.4 µs | 7.4 µs (stack included) |
| Turn the stack into text (V8) | 6.0 µs | (in the row above) |
| Group it (cache lookup, count) / end the span into the queue | 1.4 µs | 0.4 µs |
| Encode for sending: once per batch (BugBuster) / every span (OTel, 1.3 KB of protobuf each) | ~0 µs | 10.9 µs |
| Send: once per batch / batches of 512 spans | ~0 µs | 2.3 µs |
| **Total** | **~8 µs** | **~24 µs** |

One request log line, when lines are not grouped:

| Step | Where | Per line |
|---|---|---:|
| Write the line and capture it | app, request | 1.0 µs |
| Encode it once: sanitize fields, redact, id, timestamp, size | app, fold pass | 3.5 µs |
| Join a batch | app, send | 0.5 µs |
| Send (direct, HTTP) | app, send | 0.8 µs |

Grouped, a request that does not fail costs a map lookup and a few increments in its route's
totals. The middleware's trace and span ids now come from a pre-filled random pool (0.5 µs for
both, where two `crypto.randomBytes` calls took about 6 µs).

These steps account for under half of each SDK's cost in the running service; a CPU profile puts
the rest, for both, across many small costs: Node's async-context tracking (both use
`AsyncLocalStorage`), building the error inside that context, more HTTP sends, and garbage
collection.

OpenTelemetry's spans are traces of every request — latency, routes, the path across services.
BugBuster's grouped request logs give per-route counts, status codes and latency percentiles, with
full lines for the requests worth reading, but no per-request trace of successful requests.

### What it suggests fixing next in BugBuster

1. **Fewer full lines for failures in grouped mode.** Every failed request keeps its line, so an
   outage costs as much as a line per request. Keeping the first few failure lines per route per
   window, and counting the rest (the folded error already has the count and complete examples),
   would bring an outage down to the errors-only cost.
2. **Smaller lines:** every line still repeats the service description (about 70 of its ~400
   bytes), and direct mode sends them uncompressed. Sending the service once per batch needs a
   wire-format change on the Agent and the backend.
3. **The stack cache misses with thousands of distinct errors.** With 5,000 kinds of error, a
   lookup costs far more than a hit: the cache's 4 MB holds about 2,000 stacks of this size. An
   LRU order and smaller keys would keep more of them.
4. **The flush with thousands of issues** builds 10,000 example events and encodes 15 MB in one
   go; the Agent then re-encodes it. Doing it in slices removes the pause.
5. **One socket connection per batch.** Agent mode opens a new connection for every batch; a
   persistent one would make small, frequent sends cheap, and give the Agent a way to pass the
   backend's sampling instructions back to the SDK.

Fixed since the first runs: log lines held for the 5-second flush (now sent as they come),
trace ids from `crypto.randomBytes` on every request (now from a random pool), and the Agent
dropping what it held when stopped (it now sends it first).

The first `fetch` a process makes costs about 39 ms of CPU (Node loads its HTTP client), later ones
about 3 ms: that is most of BugBuster's direct-mode *Final flush* when it sends little.

## What this does not show

- **OpenTelemetry as most companies run it.** No sampling and no Collector here: every span is
  exported by the app. Head sampling would cut OpenTelemetry's encoding and sending in proportion
  (and the errors it keeps with them, unless tail sampling in a Collector keeps every error).
- **The real `@opentelemetry/instrumentation-http`.** The per-request work is written to match it;
  the package also patches `http` itself and records more, so it likely costs a little more.
- **One small service on one machine,** load generator included, over loopback. Real networks add
  latency to sending, which happens in the background for both.
- **Worst-case ratios.** The service does very little per request, so every SDK's share looks
  larger than in a typical app.
- **The Agent on Windows:** `run.mjs` leaves it out there (it needs a Unix socket).
