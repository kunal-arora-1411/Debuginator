# Where the time goes

50,000 errors, each step timed on its own. **Machine:** 13th Gen Intel(R) Core(TM) i5-13500H, 16 cores · linux · Node 22.23.4

### BugBuster, 50,000 errors: one error, repeated

| Step | Runs in | How often | Each | Total for these errors | Note |
|---|---|---:|---:|---:|---|
| Create the error (`new Error`) — the app's own cost | app, request | × 50,000 | 5.36 µs | 267.9 ms |  |
| Middleware, every request: trace id + span id, request context | app, request | × 50,000 | 5.87 µs | 293.5 ms |  |
| `captureException` — the request-path part | app, request | × 50,000 | 0.51 µs | 25.6 ms |  |
| Read `error.stack` (V8 turns the stack into text) | app, fold pass | × 50,000 | 10.48 µs | 524.0 ms |  |
| Parse the stack into frames — once per new stack | app, fold pass | × 1 | 166.14 µs | 166 µs |  |
| Fingerprint it (SHA-256) — once per new stack | app, fold pass | × 1 | 426.82 µs | 427 µs | includes the parse above |
| Stack-cache lookup — every repeat of a known stack | app, fold pass | × 50,000 | 2.36 µs | 118.2 ms |  |
| Fold it: look up, count it, keep it as a candidate example | app, fold pass | × 50,000 | 2.07 µs | 103.4 ms | includes the cache lookup |
| Build the kept example events (redact, ids, timestamps) | app, flush | once per batch | 9.43 ms | 9.4 ms | 2 events for 1 issues |
| Encode the batch (JSON) | app, flush | once per batch | 136.52 µs | 137 µs | 3.3 KB |
| Send it straight to the backend over HTTP (direct mode) | app, flush | once per batch | 2.53 ms | 2.5 ms | local network, no TLS |
| …or write it to the Agent's Unix socket (Agent mode) | app, flush | once per batch | 681.43 µs | 681 µs |  |
| Agent: decode the batch | Agent | once per batch | 34.07 µs | 34 µs |  |
| Agent: merge with other apps' batches | Agent | once per batch | 40.79 µs | 41 µs |  |
| Agent: build and encode the outgoing batch | Agent | once per batch | 93.64 µs | 94 µs |  |
| Agent: compress it (zstd) | Agent | once per batch | 139.61 µs | 140 µs | 3.3 KB → 0.8 KB |
| Agent: send it to the backend over HTTP | Agent | once per batch | 1.11 ms | 1.1 ms | local network, no TLS |

### BugBuster, 50,000 errors: 5,000 different errors

| Step | Runs in | How often | Each | Total for these errors | Note |
|---|---|---:|---:|---:|---|
| Create the error (`new Error`) — the app's own cost | app, request | × 50,000 | 5.89 µs | 294.5 ms |  |
| Middleware, every request: trace id + span id, request context | app, request | × 50,000 | 6.19 µs | 309.6 ms |  |
| `captureException` — the request-path part | app, request | × 50,000 | 0.99 µs | 49.7 ms |  |
| Read `error.stack` (V8 turns the stack into text) | app, fold pass | × 50,000 | 9.01 µs | 450.4 ms |  |
| Parse the stack into frames — once per new stack | app, fold pass | × 5,000 | 5.12 µs | 25.6 ms |  |
| Fingerprint it (SHA-256) — once per new stack | app, fold pass | × 5,000 | 10.80 µs | 54.0 ms | includes the parse above |
| Stack-cache lookup — every repeat of a known stack | app, fold pass | × 50,000 | 17.36 µs | 868.0 ms |  |
| Fold it: look up, count it, keep it as a candidate example | app, fold pass | × 50,000 | 17.74 µs | 886.8 ms | includes the cache lookup |
| Build the kept example events (redact, ids, timestamps) | app, flush | once per batch | 204.30 ms | 204.3 ms | 10,000 events for 5,000 issues |
| Encode the batch (JSON) | app, flush | once per batch | 118.25 ms | 118.2 ms | 15503.6 KB |
| Send it straight to the backend over HTTP (direct mode) | app, flush | once per batch | 28.50 ms | 28.5 ms | local network, no TLS |
| …or write it to the Agent's Unix socket (Agent mode) | app, flush | once per batch | 99.84 ms | 99.8 ms |  |
| Agent: decode the batch | Agent | once per batch | 84.85 ms | 84.9 ms |  |
| Agent: merge with other apps' batches | Agent | once per batch | 1.25 ms | 1.3 ms |  |
| Agent: build and encode the outgoing batch | Agent | once per batch | 93.35 ms | 93.3 ms |  |
| Agent: compress it (zstd) | Agent | once per batch | 28.18 ms | 28.2 ms | 15503.6 KB → 683.9 KB |
| Agent: send it to the backend over HTTP | Agent | once per batch | 2.54 ms | 2.5 ms | local network, no TLS |

### OpenTelemetry, 50,000 errors: one error, repeated

| Step | Runs in | How often | Each | Total for these errors | Note |
|---|---|---:|---:|---:|---|
| Create the error (`new Error`) — the app's own cost | app, request | × 50,000 | 8.23 µs | 411.3 ms |  |
| Every request: start a span with HTTP attributes, make it active | app, request | × 50,000 | 5.38 µs | 269.1 ms |  |
| `recordException` + status ERROR (reads `error.stack`) | app, request | × 50,000 | 13.71 µs | 685.3 ms | includes V8 turning the stack into text |
| End the span (into the export queue) | app, request | × 50,000 | 0.95 µs | 47.3 ms |  |
| Serialize spans to OTLP protobuf (batches of 512) | app, export | × 98 batches | 9.30 ms | 911.5 ms | 65.2 MB |
| Serialize and send each batch over HTTP (the exporter) | app, export | × 98 batches | 10.97 ms | 1075.1 ms | local network, no TLS; includes the row above |

### OpenTelemetry, 50,000 errors: 5,000 different errors

| Step | Runs in | How often | Each | Total for these errors | Note |
|---|---|---:|---:|---:|---|
| Create the error (`new Error`) — the app's own cost | app, request | × 50,000 | 7.84 µs | 392.1 ms |  |
| Every request: start a span with HTTP attributes, make it active | app, request | × 50,000 | 4.79 µs | 239.3 ms |  |
| `recordException` + status ERROR (reads `error.stack`) | app, request | × 50,000 | 12.11 µs | 605.6 ms | includes V8 turning the stack into text |
| End the span (into the export queue) | app, request | × 50,000 | 0.61 µs | 30.7 ms |  |
| Serialize spans to OTLP protobuf (batches of 512) | app, export | × 98 batches | 8.61 ms | 844.2 ms | 64.9 MB |
| Serialize and send each batch over HTTP (the exporter) | app, export | × 98 batches | 9.72 ms | 952.1 ms | local network, no TLS; includes the row above |

### BugBuster request logs: 50,000 requests, one line each

| Step | Runs in | How often | Each | Total for these lines | Note |
|---|---|---:|---:|---:|---|
| Write the line and capture it (`captureLog`) | app, request | × 50,000 | 1.40 µs | 70.2 ms |  |
| Encode each line once (sanitize, redact, id, timestamp), and measure it | app, fold pass | × 50,000 | 4.78 µs | 238.8 ms |  |
| Join each batch of 512 KB | app, send | × 39 batches | 887.52 µs | 34.6 ms | 19.4 MB |
| Send the batches over HTTP (direct mode) | app, flush | × 39 batches | 1.63 ms | 63.5 ms | local network, no TLS |
| …or write them to the Agent's socket (Agent mode) | app, flush | × 39 batches | 6.29 ms | 245.5 ms |  |
| Agent: decode the batches | Agent | × 39 batches | 3.62 ms | 141.0 ms |  |
| Agent: size each line for its log cap (`JSON.stringify`) | Agent | × 50,000 | 1.22 µs | 61.1 ms |  |
| Agent: build and encode the outgoing batch | Agent | once | 126.80 ms | 126.8 ms |  |
| Agent: compress it (zstd) | Agent | once | 33.71 ms | 33.7 ms | 19.4 MB → 0.85 MB |
