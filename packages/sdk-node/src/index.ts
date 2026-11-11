import { createRequire } from "node:module";
import type { Envelope, LogEntry, ServiceContext } from "@bugbusterhq/types";
import { SdkConfigSchema, type SdkConfig } from "@bugbusterhq/types";
import { RingBuffer } from "./ring-buffer.js";
import { createSampler } from "./sampler.js";
import { createDropCounters } from "./drop-counters.js";
import { createCaptureEngine, type CaptureEngine } from "./capture.js";
import type { RawCapture } from "./raw-capture.js";
import { FoldTable } from "./worker/fold.js";
import { fingerprintOfError, processCapture } from "./worker/pipeline.js";
import { StackCache } from "./worker/stack-cache.js";
import { buildLogEntry } from "./worker/log.js";
import { buildEnvelope, encodeEnvelope, splitLogsIntoBatches } from "./worker/serialize.js";
import { createLogApi, type LogApi } from "./logger.js";
import { HttpTransport } from "./transport/http-transport.js";
import { isAgentSocketAvailable, UdsTransport } from "./transport/uds-transport.js";
import type { Transport } from "./transport/transport.js";
import { SuppressionState, applyDirectives } from "./directives.js";

export type { CaptureEngine } from "./capture.js";
export { RingBuffer } from "./ring-buffer.js";
export { runWithContext, getCurrentContext, type BugBusterContext } from "./context.js";
export {
  instrumentFetch,
  newSpanId,
  newTraceId,
  noteDownstreamResponse,
  traceFromHeaders,
  traceHeaders,
  type InstrumentFetchOptions,
  type ResponseHeadersLike,
} from "./trace-propagation.js";
export { FoldTable } from "./worker/fold.js";
export { computeFingerprint, computeCoarsenedFingerprint } from "./worker/fingerprint.js";
export { HttpTransport } from "./transport/http-transport.js";
export { UdsTransport, isAgentSocketAvailable } from "./transport/uds-transport.js";
export type { Transport } from "./transport/transport.js";
export {
  createExpressIntegration,
  type BugBusterExpressIntegration,
  type ExpressIntegrationOptions,
  type ExpressRequestLike,
} from "./integrations/express.js";
export { createLogApi, type LogApi, type LogFields } from "./logger.js";
export { createLogStream, type LogStreamOptions } from "./integrations/log-stream.js";

/**
 * The longest one fold pass holds the event loop. Errors are folded a slice at a time as they
 * arrive, never a whole flush window at once, so a storm of tens of thousands of errors does not
 * freeze the host application for the length of that work.
 */
const FOLD_SLICE_MS = 3;
/**
 * The longest a fold pass runs while the ring is more than half full: errors are arriving faster
 * than short passes fold them, and a slightly longer pause now beats dropping errors later.
 */
const FOLD_SLICE_UNDER_PRESSURE_MS = 10;
/** How many captures a fold pass takes between clock checks. */
const FOLD_CHUNK = 16;

// Read from this package's own package.json (one level up from both src/ and dist/) so the version
// the backend sees can never drift from the version that was published.
const SDK_VERSION: string = (
  createRequire(import.meta.url)("../package.json") as { version: string }
).version;

export interface BugBusterClient extends CaptureEngine {
  /**
   * `client.log.info("order placed", { orderId })` — application logs, stored line-by-line and
   * searchable in the dashboard's Logs view. Sugar over `captureLog`.
   */
  log: LogApi;
  /**
   * The fingerprint `error` is grouped under in this service — what an X-BB-Cause response
   * header carries (docs/architecture/root-cause-graph.md). Undefined if it can't be computed.
   */
  fingerprintOf(error: Error): string | undefined;
  /** Forces an immediate flush of everything currently held, bounded by shutdownFlushTimeoutMs. */
  shutdown(): Promise<void>;
}

export function init(rawConfig: unknown): BugBusterClient {
  const config: SdkConfig = SdkConfigSchema.parse(rawConfig);

  const ring = new RingBuffer<RawCapture>(config.ringBufferBytes);
  // Logs get their own buffer: they are far more frequent than exceptions, and sharing one ring
  // would let a burst of `info` lines evict the next real exception (see CaptureEngineDeps.logRing).
  const logRing = new RingBuffer<RawCapture>(config.logBufferBytes);
  const sampler = createSampler({ error: 1, log: 1, span: 1 });
  const counters = createDropCounters();
  const foldTable = new FoldTable(config.maxLiveFingerprints);
  const seenFingerprints = new Set<string>();
  const suppression = new SuppressionState();
  // Errors fingerprinted early, to name them in a response header; the flush reuses the result.
  const fingerprintCache = new WeakMap<Error, string>();
  // Fingerprint and top frame per stack: a repeated error is parsed and hashed once.
  const stackCache = new StackCache(config.project);
  // Fingerprints first seen since the last flush drained the fold table.
  let newFingerprintsThisWindow = new Set<string>();
  // Log lines that reached the error ring — only if an engine was built without a logRing.
  let strayLogs: LogEntry[] = [];

  const serviceContext: ServiceContext = {
    name: config.project,
    version: config.release ?? "0.0.0",
    environment: config.environment,
  };

  // Dual-mode requirement (ingest-pipeline.md §6.3): prefer the Agent whenever one is actually
  // running on this host — that's the required v1 path for backend services. HttpTransport is
  // the fallback: real for browser/mobile/serverless, a dev/test convenience everywhere else
  // before an Agent is deployed. Checked once at init(), not per-flush — an Agent appearing or
  // disappearing mid-process is not a case v1 handles (a restart picks up the change).
  const transport: Transport = isAgentSocketAvailable(config.agentSocketPath)
    ? new UdsTransport({ socketPath: config.agentSocketPath })
    : new HttpTransport({
        url: config.backendUrl ?? "http://localhost:0/ingest",
        apiKey: config.apiKey,
      });

  /**
   * Errors are folded soon after they are captured, a short slice at a time, rather than held in
   * the ring until the flush. The ring then only ever holds the errors of the last few moments, so
   * its byte cap is reached only if errors keep arriving faster than they can be folded; and no
   * single pass freezes the app for long. Memory is bounded by the fold table (distinct
   * fingerprints, capped by maxLiveFingerprints), not by how many times an error repeats.
   */
  function foldOne(raw: RawCapture): void {
    if (raw.kind === "log") {
      strayLogs.push(buildLogEntry(raw, serviceContext));
      return;
    }
    processCapture(raw, {
      foldTable,
      fingerprintCache,
      stackCache,
      seenFingerprints,
      newFingerprintsThisFlush: newFingerprintsThisWindow,
      serviceContext,
    });
  }

  /** Folds captures for one slice of time, at most `max` of them. Returns how many it folded. */
  function foldSlice(max: number): number {
    const budgetMs =
      ring.usedBytes * 2 > ring.capacityBytes ? FOLD_SLICE_UNDER_PRESSURE_MS : FOLD_SLICE_MS;
    const deadline = performance.now() + budgetMs;
    let folded = 0;
    while (folded < max && ring.length > 0) {
      for (const raw of ring.take(Math.min(FOLD_CHUNK, max - folded))) {
        foldOne(raw);
        folded++;
      }
      if (performance.now() >= deadline) break;
    }
    return folded;
  }

  let foldScheduled = false;
  function scheduleFold(): void {
    if (foldScheduled) return;
    foldScheduled = true;
    // Unref'd, like the flush timer: folding must never be what keeps the process alive.
    setImmediate(foldPass).unref();
  }
  function foldPass(): void {
    foldScheduled = false;
    try {
      foldSlice(Infinity);
    } catch {
      // Never throw into the event loop from the SDK (ingest-pipeline.md §3.1 rule 1).
    }
    if (ring.length > 0) scheduleFold();
  }

  /**
   * Folds what is in the ring now, yielding between slices. Errors captured meanwhile are left for
   * the next window, so a storm that never lets up cannot keep a flush from sending.
   */
  async function foldBacklog(): Promise<void> {
    let remaining = ring.length;
    while (remaining > 0 && ring.length > 0) {
      remaining -= foldSlice(remaining);
      if (remaining > 0 && ring.length > 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
  }

  const engine = createCaptureEngine({
    ring,
    logRing,
    sampler,
    counters,
    minLogLevel: config.minLogLevel,
    onCapture: scheduleFold,
  });
  let retryAfterUntilMs = 0;

  /** Sends one envelope; applies any directives. Returns false if the transport failed. */
  async function sendEnvelope(envelope: Envelope): Promise<boolean> {
    try {
      const directives = await transport.send(encodeEnvelope(envelope));
      if (directives) {
        applyDirectives(directives, sampler, suppression);
        if (directives.retryAfterSeconds !== undefined) {
          retryAfterUntilMs = Date.now() + directives.retryAfterSeconds * 1000;
        }
      }
      return true;
    } catch {
      // Transport failure: the batch is lost, but the app is unaffected and drops stay counted
      // going forward (ingest-pipeline.md §3.4/§7.2) — never throw out of the flush loop.
      return false;
    }
  }

  // One flush at a time. Without this, shutdown()'s flush could find the buffers already drained
  // by a periodic flush that was still sending, finish at once, and let the process exit with
  // that batch in flight — lost, and not counted anywhere.
  let flushing: Promise<void> = Promise.resolve();
  let flushBusy = false;
  function flush(): Promise<void> {
    const run = async () => {
      flushBusy = true;
      try {
        await flushOnce();
      } finally {
        flushBusy = false;
      }
    };
    flushing = flushing.then(run, run);
    return flushing;
  }

  async function flushOnce(): Promise<void> {
    // X-BB-Retry-After (§7.1): honor a server-requested pause before attempting to send again.
    // Capture/fold keep running underneath — only the network send is withheld, and the ring's
    // own byte cap is what protects memory if the pause outlasts the buffer. Folding goes on
    // during the pause, so errors are counted in the fold table rather than piling up in the ring.
    if (Date.now() < retryAfterUntilMs) return;

    // Most errors were folded as they arrived; this folds whatever is still waiting.
    await foldBacklog();

    const logs = strayLogs;
    strayLogs = [];
    // Logs skip the fold table entirely: a log line is its own record (packages/types/src/log.ts).
    for (const raw of logRing.drain()) {
      logs.push(buildLogEntry(raw, serviceContext));
    }

    // Drained together, synchronously, so a fold pass cannot land between the two.
    const newFingerprintsThisFlush = newFingerprintsThisWindow;
    newFingerprintsThisWindow = new Set();
    const { deltas, exemplars } = foldTable.drain();
    if (deltas.length === 0 && logs.length === 0) return;

    // One flush window of a busy service can serialize to more than the backend's request-size
    // limit; a single oversize POST is rejected whole (413), losing every line in it — errors
    // included. So logs go out in bounded batches; the error path (folds, exemplars, drop
    // counters) always rides in the FIRST envelope, with the first batch of logs.
    const [firstLogs = [], ...remainingBatches] = splitLogsIntoBatches(
      logs,
      config.flushMaxBatchBytes,
    );

    // Every log line this flush does not manage to send is COUNTED rather than lost silently
    // (§3.4 — "drop counters are sacred"). The count lands in the counters, so it is reported by
    // the next flush that gets through.
    const countUnsent = (batches: readonly LogEntry[][]): void => {
      for (const batch of batches) counters.droppedQuota += batch.length;
    };

    // The drop counters ride in the first envelope ONLY: the Agent and backend sum every meta
    // record they receive, so repeating them on each follow-up batch would report N x the drops.
    const sentMeta = { ...counters };
    const first = buildEnvelope({
      deltas,
      exemplars,
      meta: sentMeta,
      sdkVersion: SDK_VERSION,
      newFingerprints: newFingerprintsThisFlush,
      isSuppressed: (fp) => suppression.isSuppressed(fp),
      logs: firstLogs,
    });
    if (!(await sendEnvelope(first))) {
      countUnsent([firstLogs, ...remainingBatches]);
      return;
    }
    counters.consume(sentMeta);

    for (let i = 0; i < remainingBatches.length; i++) {
      const batch = remainingBatches[i] ?? [];
      // The backend asked us to pause mid-flush: stop sending.
      if (Date.now() < retryAfterUntilMs) {
        countUnsent(remainingBatches.slice(i));
        return;
      }
      const envelope = buildEnvelope({
        deltas: [],
        exemplars: [],
        sdkVersion: SDK_VERSION,
        newFingerprints: newFingerprintsThisFlush,
        logs: batch,
      });
      if (!(await sendEnvelope(envelope))) {
        countUnsent(remainingBatches.slice(i));
        return;
      }
    }
  }

  // Unref'd: this timer must never be the reason the host process fails to exit
  // (ingest-pipeline.md §3.1 rule 6).
  // A tick that finds a flush still running skips: the next one picks up whatever arrived.
  const timer = setInterval(() => {
    if (!flushBusy) void flush();
  }, config.flushMaxDelayMs);
  timer.unref();

  return {
    ...engine,
    log: createLogApi(engine.captureLog),
    fingerprintOf(error) {
      try {
        return fingerprintOfError(error, serviceContext.name, fingerprintCache, stackCache);
      } catch {
        return undefined;
      }
    },
    async shutdown() {
      clearInterval(timer);
      // flush() queues behind a flush already in progress, so this waits for that one's send too.
      await Promise.race([
        flush(),
        new Promise<void>((resolve) => setTimeout(resolve, config.shutdownFlushTimeoutMs)),
      ]);
    },
  };
}
