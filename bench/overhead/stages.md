# Where the time goes

50,000 errors, each step timed on its own. **Machine:** 13th Gen Intel(R) Core(TM) i5-13500H, 16 cores · linux · Node 22.23.4

### BugBuster, 50,000 errors: one error, repeated

| Step | Runs in | How often | Each | Total for these errors | Note |
|---|---|---:|---:|---:|---|
| Create the error (`new Error`) — the app's own cost | app, request | × 50,000 | 3.71 µs | 185.4 ms |  |
| Middleware, every request: trace id + span id, request context | app, request | × 50,000 | 0.48 µs | 24.2 ms |  |
| `captureException` — the request-path part | app, request | × 50,000 | 0.36 µs | 18.0 ms |  |
| Read `error.stack` (V8 turns the stack into text) | app, fold pass | × 50,000 | 6.09 µs | 304.5 ms |  |
| Parse the stack into frames — once per new stack | app, fold pass | × 1 | 127.94 µs | 128 µs |  |
| Fingerprint it (SHA-256) — once per new stack | app, fold pass | × 1 | 247.37 µs | 247 µs | includes the parse above |
| Stack-cache lookup — every repeat of a known stack | app, fold pass | × 50,000 | 1.54 µs | 76.9 ms |  |
| Fold it: look up, count it, keep it as a candidate example | app, fold pass | × 50,000 | 1.43 µs | 71.5 ms | includes the cache lookup |
| Build the kept example events (redact, ids, timestamps) | app, flush | once per batch | 6.08 ms | 6.1 ms | 2 events for 1 issues |
| Encode the batch (JSON) | app, flush | once per batch | 54.93 µs | 55 µs | 3.3 KB |
| Send it straight to the backend over HTTP (direct mode) | app, flush | once per batch | 1.57 ms | 1.6 ms | local network, no TLS |
| …or write it to the Agent's Unix socket (Agent mode) | app, flush | once per batch | 385.78 µs | 386 µs |  |
| Agent: decode the batch | Agent | once per batch | 26.64 µs | 27 µs |  |
| Agent: merge with other apps' batches | Agent | once per batch | 12.95 µs | 13 µs |  |
| Agent: build and encode the outgoing batch | Agent | once per batch | 46.84 µs | 47 µs |  |
| Agent: compress it (zstd) | Agent | once per batch | 119.61 µs | 120 µs | 3.3 KB → 0.8 KB |
| Agent: send it to the backend over HTTP | Agent | once per batch | 733.29 µs | 733 µs | local network, no TLS |

### BugBuster, 50,000 errors: 5,000 different errors

| Step | Runs in | How often | Each | Total for these errors | Note |
|---|---|---:|---:|---:|---|
| Create the error (`new Error`) — the app's own cost | app, request | × 50,000 | 4.02 µs | 200.8 ms |  |
| Middleware, every request: trace id + span id, request context | app, request | × 50,000 | 0.49 µs | 24.4 ms |  |
| `captureException` — the request-path part | app, request | × 50,000 | 0.82 µs | 41.2 ms |  |
| Read `error.stack` (V8 turns the stack into text) | app, fold pass | × 50,000 | 6.07 µs | 303.4 ms |  |
| Parse the stack into frames — once per new stack | app, fold pass | × 5,000 | 4.98 µs | 24.9 ms |  |
| Fingerprint it (SHA-256) — once per new stack | app, fold pass | × 5,000 | 8.64 µs | 43.2 ms | includes the parse above |
| Stack-cache lookup — every repeat of a known stack | app, fold pass | × 50,000 | 10.61 µs | 530.6 ms |  |
| Fold it: look up, count it, keep it as a candidate example | app, fold pass | × 50,000 | 10.89 µs | 544.5 ms | includes the cache lookup |
| Build the kept example events (redact, ids, timestamps) | app, flush | once per batch | 129.87 ms | 129.9 ms | 10,000 events for 5,000 issues |
| Encode the batch (JSON) | app, flush | once per batch | 71.61 ms | 71.6 ms | 15503.6 KB |
| Send it straight to the backend over HTTP (direct mode) | app, flush | once per batch | 21.26 ms | 21.3 ms | local network, no TLS |
| …or write it to the Agent's Unix socket (Agent mode) | app, flush | once per batch | 43.26 ms | 43.3 ms |  |
| Agent: decode the batch | Agent | once per batch | 48.18 ms | 48.2 ms |  |
| Agent: merge with other apps' batches | Agent | once per batch | 956.89 µs | 957 µs |  |
| Agent: build and encode the outgoing batch | Agent | once per batch | 62.91 ms | 62.9 ms |  |
| Agent: compress it (zstd) | Agent | once per batch | 16.30 ms | 16.3 ms | 15503.6 KB → 681.1 KB |
| Agent: send it to the backend over HTTP | Agent | once per batch | 1.30 ms | 1.3 ms | local network, no TLS |

### OpenTelemetry, 50,000 errors: one error, repeated

| Step | Runs in | How often | Each | Total for these errors | Note |
|---|---|---:|---:|---:|---|
| Create the error (`new Error`) — the app's own cost | app, request | × 50,000 | 4.28 µs | 214.1 ms |  |
| Every request: start a span with HTTP attributes, make it active | app, request | × 50,000 | 3.44 µs | 172.2 ms |  |
| `recordException` + status ERROR (reads `error.stack`) | app, request | × 50,000 | 7.71 µs | 385.7 ms | includes V8 turning the stack into text |
| End the span (into the export queue) | app, request | × 50,000 | 0.44 µs | 21.8 ms |  |
| Serialize spans to OTLP protobuf (batches of 512) | app, export | × 98 batches | 5.77 ms | 565.5 ms | 65.2 MB |
| Serialize and send each batch over HTTP (the exporter) | app, export | × 98 batches | 6.28 ms | 615.6 ms | local network, no TLS; includes the row above |

### OpenTelemetry, 50,000 errors: 5,000 different errors

| Step | Runs in | How often | Each | Total for these errors | Note |
|---|---|---:|---:|---:|---|
| Create the error (`new Error`) — the app's own cost | app, request | × 50,000 | 4.89 µs | 244.6 ms |  |
| Every request: start a span with HTTP attributes, make it active | app, request | × 50,000 | 3.06 µs | 153.2 ms |  |
| `recordException` + status ERROR (reads `error.stack`) | app, request | × 50,000 | 8.46 µs | 422.8 ms | includes V8 turning the stack into text |
| End the span (into the export queue) | app, request | × 50,000 | 0.51 µs | 25.4 ms |  |
| Serialize spans to OTLP protobuf (batches of 512) | app, export | × 98 batches | 6.33 ms | 619.9 ms | 64.9 MB |
| Serialize and send each batch over HTTP (the exporter) | app, export | × 98 batches | 6.66 ms | 652.6 ms | local network, no TLS; includes the row above |

### BugBuster request logs: 50,000 requests, one line each

| Step | Runs in | How often | Each | Total for these lines | Note |
|---|---|---:|---:|---:|---|
| Write the line and capture it (`captureLog`) | app, request | × 50,000 | 1.36 µs | 68.0 ms |  |
| Encode each line once (sanitize, redact, id, timestamp), and measure it | app, fold pass | × 50,000 | 3.63 µs | 181.4 ms |  |
| Join each batch of 512 KB | app, send | × 39 batches | 672.06 µs | 26.2 ms | 19.4 MB |
| Send the batches over HTTP (direct mode) | app, flush | × 39 batches | 1.17 ms | 45.7 ms | local network, no TLS |
| …or write them to the Agent's socket (Agent mode) | app, flush | × 39 batches | 4.61 ms | 179.7 ms |  |
| Agent: decode the batches | Agent | × 39 batches | 3.04 ms | 118.5 ms |  |
| Agent: size each line for its log cap (`JSON.stringify`) | Agent | × 50,000 | 1.30 µs | 65.0 ms |  |
| Agent: build and encode the outgoing batch | Agent | once | 96.31 ms | 96.3 ms |  |
| Agent: compress it (zstd) | Agent | once | 25.32 ms | 25.3 ms | 19.4 MB → 0.85 MB |
