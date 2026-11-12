# Where the time goes

50,000 errors, each step timed on its own. **Machine:** 13th Gen Intel(R) Core(TM) i5-13500H, 16 cores · linux · Node 22.23.4

### BugBuster, 50,000 errors: one error, repeated

| Step | Runs in | How often | Each | Total for these errors | Note |
|---|---|---:|---:|---:|---|
| Create the error (`new Error`) — the app's own cost | app, request | × 50,000 | 3.76 µs | 188.0 ms |  |
| Middleware, every request: trace id + span id, request context | app, request | × 50,000 | 0.51 µs | 25.3 ms |  |
| `captureException` — the request-path part | app, request | × 50,000 | 0.38 µs | 19.0 ms |  |
| Read `error.stack` (V8 turns the stack into text) | app, fold pass | × 50,000 | 6.00 µs | 299.8 ms |  |
| Parse the stack into frames — once per new stack | app, fold pass | × 1 | 95.55 µs | 96 µs |  |
| Fingerprint it (SHA-256) — once per new stack | app, fold pass | × 1 | 226.87 µs | 227 µs | includes the parse above |
| Stack-cache lookup — every repeat of a known stack | app, fold pass | × 50,000 | 1.53 µs | 76.3 ms |  |
| Fold it: look up, count it, keep it as a candidate example | app, fold pass | × 50,000 | 1.39 µs | 69.5 ms | includes the cache lookup |
| Build the kept example events (redact, ids, timestamps) | app, flush | once per batch | 6.65 ms | 6.7 ms | 2 events for 1 issues |
| Encode the batch (JSON) | app, flush | once per batch | 57.79 µs | 58 µs | 3.3 KB |
| Send it straight to the backend over HTTP (direct mode) | app, flush | once per batch | 1.31 ms | 1.3 ms | local network, no TLS |
| …or write it to the Agent's Unix socket (Agent mode) | app, flush | once per batch | 523.27 µs | 523 µs |  |
| Agent: decode the batch | Agent | once per batch | 32.26 µs | 32 µs |  |
| Agent: merge with other apps' batches | Agent | once per batch | 7.69 µs | 8 µs |  |
| Agent: build and encode the outgoing batch | Agent | once per batch | 45.85 µs | 46 µs |  |
| Agent: compress it (zstd) | Agent | once per batch | 89.45 µs | 89 µs | 3.3 KB → 0.8 KB |
| Agent: send it to the backend over HTTP | Agent | once per batch | 786.36 µs | 786 µs | local network, no TLS |

### BugBuster, 50,000 errors: 5,000 different errors

| Step | Runs in | How often | Each | Total for these errors | Note |
|---|---|---:|---:|---:|---|
| Create the error (`new Error`) — the app's own cost | app, request | × 50,000 | 4.25 µs | 212.5 ms |  |
| Middleware, every request: trace id + span id, request context | app, request | × 50,000 | 0.48 µs | 24.2 ms |  |
| `captureException` — the request-path part | app, request | × 50,000 | 0.75 µs | 37.7 ms |  |
| Read `error.stack` (V8 turns the stack into text) | app, fold pass | × 50,000 | 6.36 µs | 318.1 ms |  |
| Parse the stack into frames — once per new stack | app, fold pass | × 5,000 | 3.59 µs | 17.9 ms |  |
| Fingerprint it (SHA-256) — once per new stack | app, fold pass | × 5,000 | 8.17 µs | 40.8 ms | includes the parse above |
| Stack-cache lookup — every repeat of a known stack | app, fold pass | × 50,000 | 10.64 µs | 532.2 ms |  |
| Fold it: look up, count it, keep it as a candidate example | app, fold pass | × 50,000 | 10.52 µs | 526.0 ms | includes the cache lookup |
| Build the kept example events (redact, ids, timestamps) | app, flush | once per batch | 124.11 ms | 124.1 ms | 10,000 events for 5,000 issues |
| Encode the batch (JSON) | app, flush | once per batch | 73.12 ms | 73.1 ms | 15503.6 KB |
| Send it straight to the backend over HTTP (direct mode) | app, flush | once per batch | 24.24 ms | 24.2 ms | local network, no TLS |
| …or write it to the Agent's Unix socket (Agent mode) | app, flush | once per batch | 71.65 ms | 71.7 ms |  |
| Agent: decode the batch | Agent | once per batch | 50.16 ms | 50.2 ms |  |
| Agent: merge with other apps' batches | Agent | once per batch | 906.15 µs | 906 µs |  |
| Agent: build and encode the outgoing batch | Agent | once per batch | 62.23 ms | 62.2 ms |  |
| Agent: compress it (zstd) | Agent | once per batch | 16.12 ms | 16.1 ms | 15503.6 KB → 681.2 KB |
| Agent: send it to the backend over HTTP | Agent | once per batch | 1.32 ms | 1.3 ms | local network, no TLS |

### OpenTelemetry, 50,000 errors: one error, repeated

| Step | Runs in | How often | Each | Total for these errors | Note |
|---|---|---:|---:|---:|---|
| Create the error (`new Error`) — the app's own cost | app, request | × 50,000 | 4.10 µs | 204.9 ms |  |
| Every request: start a span with HTTP attributes, make it active | app, request | × 50,000 | 3.35 µs | 167.4 ms |  |
| `recordException` + status ERROR (reads `error.stack`) | app, request | × 50,000 | 7.39 µs | 369.7 ms | includes V8 turning the stack into text |
| End the span (into the export queue) | app, request | × 50,000 | 0.44 µs | 21.9 ms |  |
| Serialize spans to OTLP protobuf (batches of 512) | app, export | × 98 batches | 5.57 ms | 545.7 ms | 65.2 MB |
| Serialize and send each batch over HTTP (the exporter) | app, export | × 98 batches | 6.73 ms | 659.3 ms | local network, no TLS; includes the row above |

### OpenTelemetry, 50,000 errors: 5,000 different errors

| Step | Runs in | How often | Each | Total for these errors | Note |
|---|---|---:|---:|---:|---|
| Create the error (`new Error`) — the app's own cost | app, request | × 50,000 | 4.57 µs | 228.6 ms |  |
| Every request: start a span with HTTP attributes, make it active | app, request | × 50,000 | 3.45 µs | 172.3 ms |  |
| `recordException` + status ERROR (reads `error.stack`) | app, request | × 50,000 | 7.67 µs | 383.4 ms | includes V8 turning the stack into text |
| End the span (into the export queue) | app, request | × 50,000 | 0.47 µs | 23.3 ms |  |
| Serialize spans to OTLP protobuf (batches of 512) | app, export | × 98 batches | 6.01 ms | 588.6 ms | 64.9 MB |
| Serialize and send each batch over HTTP (the exporter) | app, export | × 98 batches | 6.35 ms | 622.1 ms | local network, no TLS; includes the row above |

### BugBuster request logs: 50,000 requests, one line each

| Step | Runs in | How often | Each | Total for these lines | Note |
|---|---|---:|---:|---:|---|
| Write the line and capture it (`captureLog`) | app, request | × 50,000 | 1.00 µs | 50.1 ms |  |
| Encode each line once (sanitize, redact, id, timestamp), and measure it | app, fold pass | × 50,000 | 3.46 µs | 172.9 ms |  |
| Join each batch of 512 KB | app, send | × 39 batches | 611.81 µs | 23.9 ms | 19.4 MB |
| Send the batches over HTTP (direct mode) | app, flush | × 39 batches | 992.75 µs | 38.7 ms | local network, no TLS |
| …or write them to the Agent's socket (Agent mode) | app, flush | × 39 batches | 4.30 ms | 167.7 ms |  |
| Agent: decode the batches | Agent | × 39 batches | 3.04 ms | 118.5 ms |  |
| Agent: size each line for its log cap (`JSON.stringify`) | Agent | × 50,000 | 1.02 µs | 50.8 ms |  |
| Agent: build and encode the outgoing batch | Agent | once | 102.31 ms | 102.3 ms |  |
| Agent: compress it (zstd) | Agent | once | 24.01 ms | 24.0 ms | 19.4 MB → 0.85 MB |
