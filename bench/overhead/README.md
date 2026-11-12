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
median moves by up to about 10 µs, so differences smaller than that are not findings.

### App CPU added per request, over the same service with no telemetry

| | No request fails | 1 in 10 fails | Every request fails |
|---|---:|---:|---:|
| BugBuster, errors only, direct | +9 [+2..+17] | +33 [+21..+38] | +54 [+51..+69] |
| BugBuster, errors only, via Agent | +1 [−4..+5] | +18 [+12..+20] | +55 [+46..+64] |
| BugBuster + a log line per request, direct | +50 [+40..+58] | +63 [+53..+78] | +97 [+93..+113] |
| BugBuster + a log line per request, via Agent | **+34** [+28..+43] | **+49** [+42..+71] | **+85** [+75..+105] |
| OpenTelemetry, a span per request | +30 [+28..+45] | +46 [+40..+55] | +120 [+116..+128] |

| 22,000 requests, none failing | Sent | Records | Peak memory | Longest event-loop pause |
|---|---:|---:|---:|---:|
| BugBuster, errors only | — | 0 | 76–77 MB | 8–9 ms |
| BugBuster + request logs, via Agent | 1.0 MB | 22,000 | 102 MB | 11 ms |
| BugBuster + request logs, direct | 7.9 MB | 22,000 | 117 MB | 16 ms |
| OpenTelemetry | 6.3 MB | 22,000 | 102 MB | 36 ms |
| _No telemetry_ | — | — | _71 MB_ | _9 ms_ |

Every error and every log line was delivered in every run: 22,000 of 22,000.

- **Errors only, BugBuster is the cheapest** — well under OpenTelemetry when requests succeed,
  and under half of it in an outage — because it counts repeated errors instead of sending each.
- **With a record for every request,** BugBuster via the Agent costs about the same as
  OpenTelemetry while requests succeed, and less when they fail (the errors still fold). Its
  pauses are a third of OpenTelemetry's, and it sends a sixth of the bytes (the Agent compresses).
- **Direct mode costs about 10–15 µs more per request than via the Agent** in five of the six
  pairs, errors only included (with every request failing and errors only, they are equal). About 2–5 µs of it is a one-time cost — Node loads its HTTP client on the
  first send (about 39 ms of CPU), spread over these 22,000 requests. The rest is not explained: a
  CPU profile of one run of each showed the same total, and moving the stand-in backend out of the
  load generator's process did not change it.

### Before and after: request logs sent as they come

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

### Where the time goes for one failing request

From [stages.md](stages.md), one error repeated:

| Step | BugBuster | OpenTelemetry |
|---|---:|---:|
| Per request: ids and request context (BugBuster) / start a span with attributes, make it active (OTel) | 5.9 µs | 5.0 µs |
| Report the error: `captureException` / `recordException` + status | 0.5 µs | 12.9 µs (stack included) |
| Turn the stack into text (V8) | 9.7 µs | (in the row above) |
| Group it (cache lookup, count) / end the span into the queue | 2.1 µs | 0.8 µs |
| Encode for sending: once per batch (BugBuster) / every span (OTel, 1.3 KB of protobuf each) | ~0 µs | 17.5 µs |
| Send: once per batch / batches of 512 spans | ~0 µs | 1.9 µs |
| **Total** | **~18 µs** | **~38 µs** |

Both pay about the same to note the request and to read the error's stack. OpenTelemetry then
encodes and sends every occurrence; BugBuster counts it, and encodes one record per kind of error
per batch. These steps account for under half of each SDK's cost in the running service; a CPU
profile puts the rest, for both, across many small costs: Node's async-context tracking (both use
`AsyncLocalStorage`), building the error inside that context, more HTTP sends, and garbage
collection.

OpenTelemetry's spans are traces of every request — latency, routes, the path across services —
which BugBuster does not collect. BugBuster's errors-only setup is cheaper because it keeps only
errors, and a count per kind instead of every occurrence.

### What it suggests fixing next in BugBuster

1. **Fold request logs, as errors are folded:** a count and a latency histogram per route per
   window, keeping full lines only for errors, slow requests and a sample. A line per request is
   where BugBuster now matches OpenTelemetry; folding is where it could beat it.
2. **Smaller lines:** every line still repeats the service description (about 70 of its ~400
   bytes), and direct mode sends them uncompressed. Sending the service once per batch needs a
   wire-format change on the Agent and the backend.
3. **Trace ids from a random pool.** The middleware makes two `crypto.randomBytes` calls per
   request: 6.1 µs, measured alone. Drawing the same bytes from a pre-filled 4 KB buffer costs
   0.35 µs.
4. **The stack cache misses with thousands of distinct errors.** With 5,000 kinds of error, a
   lookup costs 17 µs instead of 2.8 µs: the cache's 4 MB holds about 2,000 stacks of this size.
   An LRU order and smaller keys would keep more of them.
5. **The flush with thousands of issues** builds 10,000 example events (194 ms) and encodes 15 MB
   (113 ms) in one go; the Agent then spends about 200 ms on it. Doing it in slices removes the
   pause.
6. **The Agent drops what it holds when stopped.** On SIGTERM it closes its socket without sending
   its pending batch, so up to 5 seconds of errors and logs are lost on every graceful restart.
7. **One socket connection per batch.** Agent mode opens a new connection for every batch; a
   persistent one would make small, frequent sends cheap, and give the Agent a way to pass the
   backend's sampling instructions back to the SDK.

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
