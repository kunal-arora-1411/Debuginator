# @bugbusterhq/sdk-node

The instrumentation SDK. Lives inside a customer's Node process — see
[`docs/architecture/ingest-pipeline.md`](../../docs/architecture/ingest-pipeline.md) §3 (the hot
path), §4 (the fold), and blueprint plate 02 for the full reasoning behind every design choice
below.

## What it does

```
capture() -> recursion guard -> sampler -> ring buffer claim     [the hot path, <5µs/<50µs budget]
                                                ↓
                          (deferred) parse stack -> redact -> fingerprint -> fold -> serialize
                                                ↓
                                            Transport
```

## Public API

```ts
import { init } from "@bugbusterhq/sdk-node";

const client = init({
  project: "hostel-os",
  apiKey: "sk_live_...",
  environment: "production",
});

client.captureException(error);
client.captureMessage("something worth knowing, not an error");

// on shutdown — flush is bounded, never delays a deploy:
await client.shutdown();
```

`project` names this service. Errors are grouped per service (from 0.3.0), so the same error in two
of your services is two issues, and the dashboard can filter issues and logs by service. Give each
service its own name; send them all to one organization to see them on one dashboard.

## Logs

Normal application logs — not just errors — stored line by line and searchable in the dashboard:

```ts
client.log.info("order placed", { orderId: "o_1042", total: 129.5 });
client.log.warn("slow query", { table: "invoices", durationMs: 2431 });
client.log.error("payment failed", { reason: err.message });   // also: client.log.debug(...)
```

Unlike exceptions, a log is **never fingerprinted or folded** — `"user logged in"` ten thousand
times is ten thousand lines, because the line is the record. What logs share with the error path:
the same hot path (never blocks, never throws, drop-and-count), the same redaction, the same Agent
hop, and the same **trace id** — so a log written during a request carries the id of that request,
and the dashboard can jump from an error's example to every line that request wrote.

| Behaviour | Detail |
|---|---|
| `minLogLevel` | Default `"info"`. Lower levels are discarded at the very top of the hot path (one integer compare), so `debug` calls are free in production. |
| Separate buffer | Logs have their own byte-capped buffer (`logBufferBytes`, default 4 MB). A burst of `info` lines can never evict an exception. |
| Sent as they come | Each line is encoded within milliseconds of being written, a few milliseconds of work at a time, and sent as soon as a batch reaches `flushMaxBatchBytes`, or after `logFlushDelayMs` (default 1 s) on a quiet service. Nothing waits for the 5-second flush, so a busy service neither drops lines nor pauses to build them all at once. Lines are dropped (and counted) only if the backend cannot keep up for long enough to fill `logBufferBytes`. |
| Redaction | Messages get the pattern scrub (emails, bearer tokens, card-like numbers). `fields` are additionally redacted **by key name** (`password`, `token`, `secret`, `authorization`, `apiKey`, `cookie`, ...) at any depth. |
| Bounded `fields` | Depth 4, 50 keys/object, 50 array items, 1 KB strings, 16 KB total; circular refs, `BigInt`, `Error`, `Date`, `Map`/`Set` and throwing getters are handled and never throw. |
| Batching | Batches stay under `flushMaxBatchBytes`, so one busy moment can't exceed the backend's request limit. The error path (folds, examples, drop counters) rides the first envelope of each 5-second flush. |
| Sampling | The backend's per-type `log` sample rate is obeyed independently of errors. |
| Mutation | `fields` is shallow-copied at call time; nested objects are read when the line is encoded, within milliseconds, so don't mutate them right after logging. |

### Logs from Express

```ts
const bb = createExpressIntegration(client, {
  logRequests: { ignorePaths: ["/healthz"] },   // one access-log line per request
});
app.use(bb.requestHandler);                      // mount first
bb.instrumentConsole({ logs: true });            // also ship console.log/info/debug/warn/error
bb.log.info("order placed", { orderId });        // same API as client.log, trace-aware
```

Both are **opt-in** because they decide how much of what your app prints leaves the process.
`logRequests` writes `GET /orders/42 200 12ms` with `{ method, path, route, status, durationMs,
requestId }` — 2xx/3xx at `info`, 4xx `warn`, 5xx `error`; **query strings are never logged**.
`instrumentConsole({ logs: true })` is in addition to (not instead of) the existing exception capture
from `console.error` / `console.warn`, and always still calls the original console method.

#### Grouping request logs

A line for every request is the costliest thing the SDK does on a busy service. `group: true`
groups them instead, the way errors are folded:

```ts
createExpressIntegration(client, {
  logRequests: { group: true, slowMs: 1000, ignorePaths: ["/healthz"] },
});
```

Per route (the template, `/orders/:id`, never the raw path) and per 5-second window, the SDK sends a
request count, the status codes and a latency histogram — the dashboard's Routes view shows
requests, error rate and p50 / p95 / p99 from them. Full lines are still sent for the requests worth
reading, each marked with why in `fields.kept`:

| `kept` | Which requests |
|---|---|
| `error` | Every request that failed: a 5xx, or one that reported an error. |
| `slow` | Every request that took at least `slowMs` (default 1000 ms). |
| `slowest`, `first`, `last` | Each route's 3 slowest, first and last other requests of the window. |

Counting a request costs a map lookup and a few increments, against encoding and sending a ~400-byte
line. Requests no route matched are counted under `<unmatched>`; past 1,000 distinct routes in one
window, new ones are counted together under `<other>`. Example lines obey `minLogLevel` and
sampling like any line. Off by default: without `group`, `logRequests` writes a line per request.

### Already using pino or winston?

```ts
import { createLogStream } from "@bugbusterhq/sdk-node";

const logger = pino(createLogStream(client));                       // pino: any writable works as a destination
const logger = winston.createLogger({                               // winston: via its Stream transport
  format: winston.format.json(),
  transports: [new winston.transports.Stream({ stream: createLogStream(client) })],
});
```

No changes to your existing `logger.info(...)` calls. It understands both shapes (pino's numeric
`level` and `msg`, winston's string `level` and `message`); everything else on the line becomes
`fields`. Cost note: it `JSON.parse`s each line in the logger's call stack — the price of accepting
an already-serialized line; `client.log.*` avoids it.

## Framework integrations

Auto-instrumentation for Express (or any Connect-style `(req, res, next)` framework), so a host
application doesn't have to hand-roll console interception, trace context, and a
never-silently-lose-a-5xx safety net per integration:

```ts
import { init, createExpressIntegration } from "@bugbusterhq/sdk-node";

const client = init({ project: "my-app", apiKey: "sk_live_...", environment: "production" });
const bb = createExpressIntegration(client);

bb.instrumentConsole();      // console.error(Error) / console.warn(Error | string) auto-captured
app.use(bb.requestHandler);  // mount before routes — propagates trace context per request

// in your own catch blocks / error middleware:
bb.captureException(err);
bb.captureMessage("something worth knowing, not an error");
```

Across services: `bb.requestHandler` continues the caller's trace when a request carries a W3C
`traceparent` (or `X-Request-Id`) header, and `bb.instrumentFetch({ propagateTo })` (or
`bb.traceHeaders()` for other HTTP clients) passes it on to the services you call, so one request's
logs and errors share a trace id in every service. Outside Express, `traceFromHeaders(req.headers)`
gives the incoming trace for your own `runWithContext`.

Root cause across services ([`root-cause-graph.md`](../../docs/architecture/root-cause-graph.md)):
on a 5xx answered to a traced caller, `bb.requestHandler` adds an `X-BB-Cause` header naming the
issue the request failed with (`causeHeader: false` turns it off). An instrumented `fetch` reads it
from the responses it gets, and `bb.noteDownstreamResponse(res)` does the same for other HTTP
clients; errors captured later in that request carry the link, counted in the fold delta's
`causedBy`. `client.fingerprintOf(err)` gives the fingerprint an error is grouped under.

`bb.requestHandler` synthesizes a `HandledHttpError` for any 5xx response that nothing else
already reported (grouped by method and route; its stack is fixed, so the issue doesn't move when
the SDK is upgraded) — but never a duplicate if `bb.captureException`/`bb.captureMessage` (or
`instrumentConsole`'s console hooks) already captured something during that same request. The
core `captureException` also dedupes the same `Error` *object* captured twice (e.g. via a console
hook and a manual call for the same thrown error) — one occurrence, not two.

## Transport: Agent mode is the production path, not HttpTransport

Per ingest-pipeline.md §6.3, `init()` probes `agentSocketPath` (default
`/var/run/bugbuster/agent.sock`) once at startup and prefers `UdsTransport` whenever an Agent is
actually listening there — that's the required v1 path for backend services. `HttpTransport` is
used only when no Agent is found, which is correct for two cases:

1. The documented fallback for browser/mobile/serverless SDKs, where no host-local Agent can run.
2. A dev/test convenience before an Agent is deployed on a given host.

**The connection to the Agent** is kept open (`packages/types/src/agent-protocol.ts`): the SDK says
hello, and once the Agent answers, every batch is written on the same connection, and the Agent
passes the backend's sampling and suppression instructions back on it — so an SDK behind an Agent
obeys them as one in direct mode does. (Not the backend's pause, which is the Agent's to honor.) An
older Agent never answers the hello; the SDK then writes each batch on a connection of its own, as
before, and an older SDK works with a current Agent unchanged.

**The service description** (`project`, `release`, `environment`) is sent once per batch, as a
`service` item before the log lines, once the receiver has said it fills it in: a current Agent
(after its hello) or a backend whose ingest responses carry `X-BB-Capabilities: service-items`.
Until then — and always with older ones — every line carries its own, exactly as before.

## Known v1 simplifications

Two implementation choices trade a small amount of architectural purity for schedule, without
changing any tested behavior:

- **The "worker" pipeline (stack parse → redact → fingerprint → fold → serialize) runs deferred
  on the same thread, not inside a real `node:worker_threads` Worker.** The architecture doc calls
  for a worker thread; what actually matters for the hot-path budget is that this work never runs
  *synchronously inside the request's own call stack* — which holds true here: captured errors
  are folded soon after, in passes of at most a few milliseconds (`setImmediate`), so a storm
  neither fills the buffer nor freezes the app; the flush then sends what is already folded. A
  repeated stack is fingerprinted once (a byte-capped cache), and an occurrence's full event is
  built only if it is kept as an example. True OS-thread parallelism (and the message-passing/structured-clone
  work that requires) is a fast-follow, not a correctness requirement at pilot scale.
- **`HttpTransport` has no separate connect-phase timeout** — `fetch`'s `AbortController` only
  gives one total-request timeout, so `connectTimeoutMs` is accepted but not independently
  enforced yet.

## Testing

```bash
pnpm test        # unit tests
pnpm bench       # hot-path timing — indicative, not a portable SLA (machine-dependent)
```
