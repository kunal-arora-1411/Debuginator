/* global process, console, performance, Buffer, URL */
/**
 * Where the time goes: every step BugBuster takes for an error, timed on its own, from the moment
 * the app captures it to the moment the Agent hands it to the network. Each step runs on the same
 * 50,000 errors, once for one repeated error and once for 5,000 different ones. See README.md.
 *
 *   node --expose-gc stages.mjs [--errors 50000] [--out stages.md]
 *
 * Needs `pnpm build` first.
 */
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { cpus, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const sdk = (p) => import(`../../packages/sdk-node/dist/${p}`);
const { createCaptureEngine } = await sdk("capture.js");
const { RingBuffer } = await sdk("ring-buffer.js");
const { createSampler } = await sdk("sampler.js");
const { createDropCounters } = await sdk("drop-counters.js");
const { runWithContext } = await sdk("context.js");
const { newTraceId, newSpanId } = await sdk("trace-propagation.js");
const { parseStack } = await sdk("worker/stack.js");
const { computeFingerprint } = await sdk("worker/fingerprint.js");
const { StackCache } = await sdk("worker/stack-cache.js");
const { FoldTable } = await sdk("worker/fold.js");
const { processCapture } = await sdk("worker/pipeline.js");
const { buildEnvelope, encodeEnvelope } = await sdk("worker/serialize.js");
const { buildLogEntry, encodeLogLine } = await sdk("worker/log.js");
const { HttpTransport } = await sdk("transport/http-transport.js");
const { UdsTransport } = await sdk("transport/uds-transport.js");
const { UdsServer } = await import("../../packages/agent/dist/uds-server.js");
const { mergeFoldDeltas } = await import("../../packages/agent/dist/merge-fold-deltas.js");
const { buildOutgoingEnvelope } =
  await import("../../packages/agent/dist/build-outgoing-envelope.js");
const { decodeEnvelopeItems } = await import("../../packages/types/dist/index.js");

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .reduce(
      (pairs, a, i, all) => (a.startsWith("--") ? [...pairs, [a.slice(2), all[i + 1]]] : pairs),
      [],
    ),
);
const N = Number(args.errors ?? 50_000);
const SERVICE = { name: "orders-api", version: "1.0.0", environment: "bench" };
const SERVICE_JSON = JSON.stringify(SERVICE);

// A realistic call path, so stacks are as deep as an app's: route -> service -> client -> throw.
function makeError(i, kind) {
  return handleRequest(i, kind);
}
function handleRequest(i, kind) {
  return placeOrder(i, kind);
}
function placeOrder(i, kind) {
  return chargeCard(i, kind);
}
function chargeCard(i, kind) {
  const error = new Error(`card processor timed out for order o_${100000 + i}`);
  error.name = kind === 0 ? "PaymentTimeoutError" : `PaymentError${kind}`;
  return error;
}

const gc = () => globalThis.gc?.();
/** Runs fn once and returns the wall time in ms. */
function time(fn) {
  gc();
  const t = performance.now();
  fn();
  return performance.now() - t;
}
/** For steps done once per flush: one warm-up, then REPEAT timed runs. Returns the total. */
const REPEAT = 10;
async function timeRepeated(fn) {
  await fn();
  gc();
  const t = performance.now();
  for (let i = 0; i < REPEAT; i++) await fn();
  return performance.now() - t;
}

/** A local HTTP endpoint standing in for the backend. */
async function sink() {
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => res.writeHead(202).end());
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}/ingest` };
}

async function measure(kinds) {
  const kindOf = (i) => (kinds === 1 ? 0 : i % kinds);
  const rows = [];
  // Steps at the flush or in the Agent happen once per batch, whatever they were timed over.
  const add = (step, where, runs, totalMs, note = "") => {
    const each = totalMs / runs;
    const perBatch = where === "app, flush" || where === "Agent";
    rows.push({
      step,
      where,
      each,
      howOften: perBatch ? "once per batch" : `× ${runs.toLocaleString("en-US")}`,
      totalMs: perBatch ? each : totalMs,
      note,
    });
  };

  // Warm everything up on a small batch first, so the JIT is not what gets measured.
  for (let i = 0; i < 2000; i++) {
    const e = makeError(i, kindOf(i));
    void e.stack;
    computeFingerprint({ errorType: e.name, frames: parseStack(e.stack), service: SERVICE.name });
  }

  // 1. The app's own work: building the error. Paid with or without BugBuster.
  let errors;
  add(
    "Create the error (`new Error`) — the app's own cost",
    "app, request",
    N,
    time(() => {
      errors = Array.from({ length: N }, (_, i) => makeError(i, kindOf(i)));
    }),
  );

  // The middleware, on every request (failing or not): new trace and span ids, request context.
  add(
    "Middleware, every request: trace id + span id, request context",
    "app, request",
    N,
    time(() => {
      for (let i = 0; i < N; i++) {
        runWithContext({ traceId: newTraceId(), spanId: newSpanId() }, () => {});
      }
    }),
  );

  // 2. captureException on the request path: no stack, no hashing — a context read and a push.
  const ring = new RingBuffer(N * 4096);
  const engine = createCaptureEngine({
    ring,
    sampler: createSampler({ error: 1, log: 1, span: 1 }),
    counters: createDropCounters(),
  });
  const context = { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7" };
  add(
    "`captureException` — the request-path part",
    "app, request",
    N,
    time(() => {
      runWithContext(context, () => {
        for (const e of errors) engine.captureException(e);
      });
    }),
  );
  const raws = ring.drain();

  // 3–6. Folding: what a fold pass does per error, step by step.
  add(
    "Read `error.stack` (V8 turns the stack into text)",
    "app, fold pass",
    N,
    time(() => {
      for (const e of errors) void e.stack;
    }),
  );
  const distinct = [...new Map(errors.map((e) => [e.name, e])).values()];
  add(
    "Parse the stack into frames — once per new stack",
    "app, fold pass",
    distinct.length,
    time(() => {
      for (const e of distinct) parseStack(e.stack);
    }),
  );
  add(
    "Fingerprint it (SHA-256) — once per new stack",
    "app, fold pass",
    distinct.length,
    time(() => {
      for (const e of distinct)
        computeFingerprint({
          errorType: e.name,
          frames: parseStack(e.stack),
          service: SERVICE.name,
        });
    }),
    "includes the parse above",
  );
  const cache = new StackCache(SERVICE.name);
  for (const e of distinct) cache.lookup(e.name, e.stack);
  add(
    "Stack-cache lookup — every repeat of a known stack",
    "app, fold pass",
    N,
    time(() => {
      for (const e of errors) cache.lookup(e.name, e.stack);
    }),
  );
  const table = new FoldTable(10_000);
  const deps = {
    foldTable: table,
    stackCache: cache,
    seenFingerprints: new Set(),
    newFingerprintsThisFlush: new Set(),
    serviceContext: SERVICE,
  };
  add(
    "Fold it: look up, count it, keep it as a candidate example",
    "app, fold pass",
    N,
    time(() => {
      for (const raw of raws) processCapture(raw, deps);
    }),
    "includes the cache lookup",
  );

  // 7–9. The flush.
  let drained;
  add(
    "Build the kept example events (redact, ids, timestamps)",
    "app, flush",
    1,
    time(() => {
      drained = table.drain();
    }),
    `${drained.exemplars.length.toLocaleString("en-US")} events for ${drained.deltas.length.toLocaleString("en-US")} issues`,
  );
  let payload;
  add(
    "Encode the batch (JSON)",
    "app, flush",
    REPEAT,
    await timeRepeated(() => {
      payload = encodeEnvelope(
        buildEnvelope({
          deltas: drained.deltas,
          exemplars: drained.exemplars,
          meta: createDropCounters(),
          sdkVersion: "bench",
          newFingerprints: deps.newFingerprintsThisFlush,
        }),
      );
    }),
    `${(payload.length / 1024).toFixed(1)} KB`,
  );

  const backend = await sink();
  add(
    "Send it straight to the backend over HTTP (direct mode)",
    "app, flush",
    REPEAT,
    await timeRepeated(() => new HttpTransport({ url: backend.url, apiKey: "sk" }).send(payload)),
    "local network, no TLS",
  );

  const dir = mkdtempSync(join(tmpdir(), "bb-stages-"));
  const socketPath =
    platform() === "win32" ? `\\\\.\\pipe\\bb-stages-${process.pid}` : join(dir, "agent.sock");
  const agent = new UdsServer({
    socketPath,
    httpClient: { send: async () => undefined },
    flushIntervalMs: 3_600_000,
  });
  await agent.start();
  add(
    "…or write it to the Agent's Unix socket (Agent mode)",
    "app, flush",
    REPEAT,
    await timeRepeated(() => new UdsTransport({ socketPath }).send(payload)),
  );
  await agent.stop();
  rmSync(dir, { recursive: true, force: true });

  // 10–13. The Agent, in its own process.
  let items;
  add(
    "Agent: decode the batch",
    "Agent",
    REPEAT,
    await timeRepeated(() => {
      items = decodeEnvelopeItems(payload);
    }),
  );
  const folds = items.filter((it) => it.type === "fold");
  let merged;
  add(
    "Agent: merge with other apps' batches",
    "Agent",
    REPEAT,
    await timeRepeated(() => {
      merged = mergeFoldDeltas(folds.map((f) => f.payload));
    }),
  );
  let outgoing;
  add(
    "Agent: build and encode the outgoing batch",
    "Agent",
    REPEAT,
    await timeRepeated(() => {
      outgoing = encodeEnvelope(
        buildOutgoingEnvelope({
          mergedFolds: merged,
          foldPriorityByFingerprint: new Map(folds.map((f) => [f.payload.fingerprint, f.priority])),
          exemplars: items
            .filter((it) => it.type === "exemplar")
            .map((it) => ({ priority: it.priority, payload: it.payload })),
          meta: items.filter((it) => it.type === "meta").map((it) => it.payload),
          agentVersion: "bench",
        }),
      );
    }),
  );
  let compressed;
  add(
    "Agent: compress it (zstd)",
    "Agent",
    REPEAT,
    await timeRepeated(() => {
      compressed = zstdCompressSync(outgoing);
    }),
    `${(outgoing.length / 1024).toFixed(1)} KB → ${(compressed.length / 1024).toFixed(1)} KB`,
  );
  add(
    "Agent: send it to the backend over HTTP",
    "Agent",
    REPEAT,
    await timeRepeated(() =>
      new HttpTransport({ url: backend.url, apiKey: "sk" }).send(compressed),
    ),
    "local network, no TLS",
  );
  await new Promise((resolve) => backend.server.close(resolve));
  return rows;
}

/**
 * The same 50,000 errors through OpenTelemetry, set up as service.mjs sets it up: a server span
 * per request with HTTP attributes, made active (AsyncLocalStorage), the error recorded on it,
 * ended into the BatchSpanProcessor, exported over OTLP/protobuf in batches of 512.
 */
async function measureOtel(kinds) {
  const { context, trace, SpanKind, SpanStatusCode } = await import("@opentelemetry/api");
  const { AsyncLocalStorageContextManager } = await import("@opentelemetry/context-async-hooks");
  const { TracerProvider, BatchSpanProcessor, InMemorySpanExporter } =
    await import("@opentelemetry/sdk-trace");
  const { OTLPTraceExporter } = await import("@opentelemetry/exporter-trace-otlp-proto");
  const fromExporter = createRequire(
    createRequire(import.meta.url).resolve("@opentelemetry/exporter-trace-otlp-proto"),
  );
  const { ProtobufTraceSerializer } = fromExporter("@opentelemetry/otlp-transformer");
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());

  const kindOf = (i) => (kinds === 1 ? 0 : i % kinds);
  const rows = [];
  const add = (
    step,
    where,
    runs,
    totalMs,
    note = "",
    howOften = `× ${runs.toLocaleString("en-US")}`,
  ) => rows.push({ step, where, each: totalMs / runs, howOften, totalMs, note });

  // Ending a span only queues it: a queue big enough for all of them, and no export until asked.
  const memory = new InMemorySpanExporter();
  const provider = new TracerProvider({
    spanProcessors: [
      new BatchSpanProcessor({
        exporter: memory,
        maxQueueSize: N + 1,
        maxExportBatchSize: N + 1,
        scheduledDelayMillis: 3_600_000,
      }),
    ],
  });
  const tracer = provider.getTracer("orders-api", "1.0.0");
  const startSpan = (i) =>
    tracer.startSpan("GET /orders/:id", {
      kind: SpanKind.SERVER,
      attributes: {
        "http.request.method": "GET",
        "url.path": `/orders/${i}`,
        "url.scheme": "http",
        "http.route": "/orders/:id",
        "server.address": "127.0.0.1",
        "network.peer.address": "127.0.0.1",
        "user_agent.original": "node",
      },
    });
  for (let i = 0; i < 2000; i++) {
    const span = startSpan(i);
    span.recordException(makeError(i, kindOf(i)));
    span.end();
  }
  await provider.forceFlush();
  memory.reset();

  let errors;
  add(
    "Create the error (`new Error`) — the app's own cost",
    "app, request",
    N,
    time(() => {
      errors = Array.from({ length: N }, (_, i) => makeError(i, kindOf(i)));
    }),
  );
  const spans = new Array(N);
  add(
    "Every request: start a span with HTTP attributes, make it active",
    "app, request",
    N,
    time(() => {
      for (let i = 0; i < N; i++) {
        const span = startSpan(i);
        context.with(trace.setSpan(context.active(), span), () => {});
        spans[i] = span;
      }
    }),
  );
  add(
    "`recordException` + status ERROR (reads `error.stack`)",
    "app, request",
    N,
    time(() => {
      for (let i = 0; i < N; i++) {
        spans[i].recordException(errors[i]);
        spans[i].setStatus({ code: SpanStatusCode.ERROR, message: errors[i].message });
      }
    }),
    "includes V8 turning the stack into text",
  );
  add(
    "End the span (into the export queue)",
    "app, request",
    N,
    time(() => {
      for (const span of spans) {
        span.setAttribute("http.response.status_code", 500);
        span.end();
      }
    }),
  );
  await provider.forceFlush();
  const finished = memory.getFinishedSpans();
  const batches = [];
  for (let i = 0; i < finished.length; i += 512) batches.push(finished.slice(i, i + 512));
  let bytesOut = 0;
  const serializeMs = time(() => {
    for (const batch of batches) bytesOut += ProtobufTraceSerializer.serializeRequest(batch).length;
  });
  add(
    "Serialize spans to OTLP protobuf (batches of 512)",
    "app, export",
    batches.length,
    serializeMs,
    `${(bytesOut / 2 ** 20).toFixed(1)} MB`,
    `× ${batches.length} batches`,
  );
  const backend = await sink();
  const exporter = new OTLPTraceExporter({ url: backend.url });
  await new Promise((resolve) => exporter.export(batches[0], resolve)); // warm-up
  gc();
  const t = performance.now();
  for (const batch of batches) await new Promise((resolve) => exporter.export(batch, resolve));
  add(
    "Serialize and send each batch over HTTP (the exporter)",
    "app, export",
    batches.length,
    performance.now() - t,
    "local network, no TLS; includes the row above",
    `× ${batches.length} batches`,
  );
  await exporter.shutdown();
  await new Promise((resolve) => backend.server.close(resolve));
  await provider.shutdown();
  return rows;
}

/**
 * Request logs: one access-log line per request, as `logRequests: true` writes it, from capture
 * to the Agent handing the lines to the network. Log lines are never folded: each one is built,
 * encoded and sent.
 */
async function measureLogs() {
  const rows = [];
  const add = (
    step,
    where,
    runs,
    totalMs,
    note = "",
    howOften = `× ${runs.toLocaleString("en-US")}`,
  ) => rows.push({ step, where, each: totalMs / runs, howOften, totalMs, note });

  const logRing = new RingBuffer(N * 4096);
  const engine = createCaptureEngine({
    ring: new RingBuffer(1024 * 1024),
    logRing,
    sampler: createSampler({ error: 1, log: 1, span: 1 }),
    counters: createDropCounters(),
  });
  const writeLine = (i) => {
    const durationMs = Math.round((0.4 + (i % 7) / 10) * 10) / 10;
    const path = `/orders/${i}`;
    engine.captureLog("info", `GET ${path} 200 ${durationMs}ms`, {
      method: "GET",
      path,
      status: 200,
      durationMs,
    });
  };
  for (let i = 0; i < 2000; i++) writeLine(i);
  logRing.drain().forEach((raw) => {
    buildLogEntry(raw, SERVICE);
    encodeLogLine(raw, SERVICE_JSON);
  });

  const context = { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7" };
  add(
    "Write the line and capture it (`captureLog`)",
    "app, request",
    N,
    time(() => {
      runWithContext(context, () => {
        for (let i = 0; i < N; i++) writeLine(i);
      });
    }),
  );
  const raws = logRing.drain();
  // Each line is encoded once, in a fold pass, into its finished wire line; a batch is a join.
  let encoded;
  add(
    "Encode each line once (sanitize, redact, id, timestamp), and measure it",
    "app, fold pass",
    N,
    time(() => {
      encoded = raws.map((raw) => {
        const line = encodeLogLine(raw, SERVICE_JSON) + "\n";
        return { line, bytes: Buffer.byteLength(line, "utf8") };
      });
    }),
  );
  let joined;
  add(
    "Join each batch of 512 KB",
    "app, send",
    Math.max(1, Math.ceil(encoded.reduce((sum, e) => sum + e.bytes, 0) / (512 * 1024))),
    time(() => {
      joined = [];
      let current = [];
      let bytes = 0;
      for (const { line, bytes: b } of encoded) {
        if (current.length > 0 && bytes + b > 512 * 1024) {
          joined.push(Buffer.from(current.join(""), "utf8"));
          current = [];
          bytes = 0;
        }
        current.push(line);
        bytes += b;
      }
      if (current.length > 0) joined.push(Buffer.from(current.join(""), "utf8"));
    }),
    `${(joined.reduce((s, p) => s + p.length, 0) / 2 ** 20).toFixed(1)} MB`,
    `× ${joined.length} batches`,
  );
  const payloads = joined;

  const backend = await sink();
  const http = new HttpTransport({ url: backend.url, apiKey: "sk" });
  await http.send(payloads[0]);
  gc();
  let t = performance.now();
  for (const p of payloads) await http.send(p);
  add(
    "Send the batches over HTTP (direct mode)",
    "app, flush",
    payloads.length,
    performance.now() - t,
    "local network, no TLS",
    `× ${payloads.length} batches`,
  );

  const dir = mkdtempSync(join(tmpdir(), "bb-stages-"));
  const socketPath =
    platform() === "win32" ? `\\\\.\\pipe\\bb-logs-${process.pid}` : join(dir, "agent.sock");
  const agent = new UdsServer({
    socketPath,
    httpClient: { send: async () => undefined },
    flushIntervalMs: 3_600_000,
  });
  await agent.start();
  const uds = new UdsTransport({ socketPath });
  await uds.send(payloads[0]);
  gc();
  t = performance.now();
  for (const p of payloads) await uds.send(p);
  add(
    "…or write them to the Agent's socket (Agent mode)",
    "app, flush",
    payloads.length,
    performance.now() - t,
    "",
    `× ${payloads.length} batches`,
  );
  await agent.stop();
  rmSync(dir, { recursive: true, force: true });

  let items;
  add(
    "Agent: decode the batches",
    "Agent",
    payloads.length,
    time(() => {
      items = payloads.flatMap((p) => decodeEnvelopeItems(p));
    }),
    "",
    `× ${payloads.length} batches`,
  );
  const logItems = items.filter((it) => it.type === "log");
  add(
    "Agent: size each line for its log cap (`JSON.stringify`)",
    "Agent",
    logItems.length,
    time(() => {
      for (const it of logItems) Buffer.byteLength(JSON.stringify(it.payload), "utf8");
    }),
  );
  let outgoing;
  add(
    "Agent: build and encode the outgoing batch",
    "Agent",
    1,
    time(() => {
      outgoing = encodeEnvelope(
        buildOutgoingEnvelope({
          mergedFolds: [],
          foldPriorityByFingerprint: new Map(),
          exemplars: [],
          meta: [],
          agentVersion: "bench",
          logs: logItems.map((it) => ({ priority: it.priority, payload: it.payload })),
        }),
      );
    }),
    "",
    "once",
  );
  let compressed;
  add(
    "Agent: compress it (zstd)",
    "Agent",
    1,
    time(() => {
      compressed = zstdCompressSync(outgoing);
    }),
    `${(outgoing.length / 2 ** 20).toFixed(1)} MB → ${(compressed.length / 2 ** 20).toFixed(2)} MB`,
    "once",
  );
  await new Promise((resolve) => backend.server.close(resolve));
  return rows;
}

const fmt = (msec) => (msec >= 1 ? `${msec.toFixed(1)} ms` : `${(msec * 1000).toFixed(0)} µs`);
const fmtEach = (msec) => (msec >= 1 ? `${msec.toFixed(2)} ms` : `${(msec * 1000).toFixed(2)} µs`);

const lines = [
  "# Where the time goes",
  "",
  `${N.toLocaleString("en-US")} errors, each step timed on its own. **Machine:** ${cpus()[0]?.model.trim()}, ${cpus().length} cores · ${platform()} · Node ${process.versions.node}`,
];
for (const [label, kinds] of [
  ["one error, repeated", 1],
  ["5,000 different errors", 5000],
]) {
  const rows = await measure(kinds);
  lines.push(
    "",
    `### BugBuster, ${N.toLocaleString("en-US")} errors: ${label}`,
    "",
    "| Step | Runs in | How often | Each | Total for these errors | Note |",
    "|---|---|---:|---:|---:|---|",
  );
  for (const r of rows)
    lines.push(
      `| ${r.step} | ${r.where} | ${r.howOften} | ${fmtEach(r.each)} | ${fmt(r.totalMs)} | ${r.note} |`,
    );
}
for (const [label, kinds] of [
  ["one error, repeated", 1],
  ["5,000 different errors", 5000],
]) {
  const rows = await measureOtel(kinds);
  lines.push(
    "",
    `### OpenTelemetry, ${N.toLocaleString("en-US")} errors: ${label}`,
    "",
    "| Step | Runs in | How often | Each | Total for these errors | Note |",
    "|---|---|---:|---:|---:|---|",
  );
  for (const r of rows)
    lines.push(
      `| ${r.step} | ${r.where} | ${r.howOften} | ${fmtEach(r.each)} | ${fmt(r.totalMs)} | ${r.note} |`,
    );
}
{
  const rows = await measureLogs();
  lines.push(
    "",
    `### BugBuster request logs: ${N.toLocaleString("en-US")} requests, one line each`,
    "",
    "| Step | Runs in | How often | Each | Total for these lines | Note |",
    "|---|---|---:|---:|---:|---|",
  );
  for (const r of rows)
    lines.push(
      `| ${r.step} | ${r.where} | ${r.howOften} | ${fmtEach(r.each)} | ${fmt(r.totalMs)} | ${r.note} |`,
    );
}
console.log(lines.join("\n"));
if (args.out) writeFileSync(join(here, args.out), lines.join("\n") + "\n");
