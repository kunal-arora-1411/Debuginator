/**
 * An error storm: tens of thousands of errors, most of them the same few. The SDK must count every
 * one without dropping it at default settings, without freezing the app while it folds them, and
 * without doing per-occurrence work that only a handful of example events need.
 * (bench/storm measures the same three things against OpenTelemetry.)
 */
import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  decodeEnvelopeItems,
  type DropCounters,
  type EnvelopeItem,
  type FoldDelta,
} from "@bugbusterhq/types";
import { init } from "../../src/index.js";
import { computeFingerprint } from "../../src/worker/fingerprint.js";
import { parseStack } from "../../src/worker/stack.js";
import { StackCache } from "../../src/worker/stack-cache.js";
import { FoldTable, lazyEvent, MAX_EXEMPLARS_PER_ISSUE } from "../../src/worker/fold.js";
import { processCapture } from "../../src/worker/pipeline.js";
import type { RawCapture } from "../../src/raw-capture.js";

/** Every call throws from this one line, so all its errors share a stack. */
function dbTimeout(order: number): Error {
  const error = new Error(`Server selection timed out (order o_${order})`);
  error.name = "MongoServerSelectionError";
  return error;
}
function otherFailure(): Error {
  return new TypeError("cannot read properties of undefined");
}

const SERVICE = "orders-api";

describe("StackCache", () => {
  it("gives a repeated error the fingerprint a full parse would, from one cache entry", () => {
    const cache = new StackCache(SERVICE);
    const fingerprints = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const error = dbTimeout(i); // one throw site and one caller, so one stack
      const fromScratch = computeFingerprint({
        errorType: error.name,
        frames: parseStack(error.stack),
        service: SERVICE,
      });
      expect(cache.lookup(error.name, error.stack).fingerprint).toBe(fromScratch);
      fingerprints.add(fromScratch);
    }
    expect(fingerprints.size).toBe(1);
    expect(cache.size).toBe(1); // the message differs every time; the key leaves it out
  });

  it("keeps different throw sites and different error types apart", () => {
    const cache = new StackCache(SERVICE);
    const a = dbTimeout(1);
    const b = otherFailure();
    const fa = cache.lookup(a.name, a.stack).fingerprint;
    expect(cache.lookup(b.name, b.stack).fingerprint).not.toBe(fa);
    expect(cache.lookup("OtherError", a.stack).fingerprint).not.toBe(fa);
    expect(cache.size).toBe(3);
  });

  it("is exact for a multi-line message, whose extra lines parseStack also reads", () => {
    const cache = new StackCache(SERVICE);
    for (const message of ["line one\n    at fake (fake.js:1:1)", "line one\nline two"]) {
      const error = new Error(message);
      const expected = computeFingerprint({
        errorType: error.name,
        frames: parseStack(error.stack),
        service: SERVICE,
      });
      expect(cache.lookup(error.name, error.stack).fingerprint).toBe(expected);
    }
  });

  it("stays under its byte cap, dropping the oldest entries first", () => {
    const cache = new StackCache(SERVICE, 4096);
    const stackFor = (i: number) => `Error: x\n    at fn${i} (/app/src/file${i}.js:${i}:1)`;
    for (let i = 0; i < 500; i++) cache.lookup("Error", stackFor(i));
    expect(cache.usedBytes).toBeLessThanOrEqual(4096);
    expect(cache.size).toBeGreaterThan(0);
    expect(cache.size).toBeLessThan(500);
    // Evicted or not, a lookup is always right.
    expect(cache.lookup("Error", stackFor(0)).fingerprint).toBe(
      computeFingerprint({ errorType: "Error", frames: parseStack(stackFor(0)), service: SERVICE }),
    );
  });
});

describe("FoldTable with lazily built events", () => {
  it("counts every occurrence but builds only the events it keeps as examples", () => {
    const table = new FoldTable(100);
    let built = 0;
    for (let i = 0; i < 10_000; i++) {
      table.record({
        fingerprint: "fp_a",
        isNewFingerprint: i === 0,
        event: lazyEvent(Date.now(), SERVICE, () => {
          built++;
          return {
            eventId: `evt_${i}`,
            fingerprint: "fp_a",
            exemplarRole: "first",
            timestamp: new Date().toISOString(),
            type: "exception",
            trace: { traceId: "t", spanId: "s" },
            service: { name: SERVICE, version: "1", environment: "test" },
            source: { function: "f", file: "f.ts", line: 1 },
          };
        }),
      });
    }
    expect(built).toBe(0); // nothing is built while counting
    const { deltas, exemplars } = table.drain();
    expect(deltas[0]!.count).toBe(10_000);
    expect(deltas[0]!.service).toBe(SERVICE);
    expect(built).toBeLessThanOrEqual(MAX_EXEMPLARS_PER_ISSUE);
    expect(exemplars.map((e) => e.eventId)).toEqual(["evt_0", "evt_9999"]); // first, last
    expect(deltas[0]!.exemplars).toEqual(["evt_0", "evt_9999"]);
  });

  it("still redacts the example events it builds", () => {
    const table = new FoldTable(100);
    const raw: RawCapture = {
      kind: "exception",
      error: new Error("no account for jane@example.com"),
      timestampMs: Date.now(),
    };
    processCapture(raw, {
      foldTable: table,
      stackCache: new StackCache(SERVICE),
      seenFingerprints: new Set(),
      newFingerprintsThisFlush: new Set(),
      serviceContext: { name: SERVICE, version: "1", environment: "test" },
    });
    const [example] = table.drain().exemplars;
    expect(example!.error!.message).toBe("no account for [redacted-email]");
  });
});

describe("init() under an error storm", () => {
  let server: Server;
  let port: number;
  let posts: EnvelopeItem[][];

  beforeEach(async () => {
    posts = [];
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        posts.push(decodeEnvelopeItems(Buffer.concat(chunks)));
        res.writeHead(202).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function client(extra: Record<string, unknown> = {}) {
    return init({
      project: SERVICE,
      apiKey: "sk_test",
      backendUrl: `http://127.0.0.1:${port}/ingest`,
      agentSocketPath: "/nonexistent/bugbuster.sock",
      flushMaxDelayMs: 60_000, // only shutdown() flushes
      shutdownFlushTimeoutMs: 10_000,
      ...extra,
    });
  }

  const items = (type: string) =>
    posts
      .flat()
      .filter((item) => item.type === type)
      .map((item) => item.payload);
  const folded = () => (items("fold") as FoldDelta[]).reduce((sum, d) => sum + d.count, 0);
  const dropped = () =>
    (items("meta") as DropCounters[]).reduce((sum, m) => sum + m.droppedBufferFull, 0);
  const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

  // Reading an error's stack costs ~10x more under vitest (source mapping) than in a plain Node
  // process, so these storms are smaller than bench/storm's, and the time limits looser.

  it("counts a storm many times larger than the buffer, dropping nothing", async () => {
    // Room for 1,000 held errors; 20,000 arrive, 50 per turn of the event loop, as from a server.
    // (With room for only 200, a machine saturated by parallel test runs occasionally let the
    // backlog reach the cap: the SDK then drops and counts, as designed, and this test failed.)
    const bb = client({ ringBufferBytes: 1_000 * 2048 });
    for (let turn = 0; turn < 400; turn++) {
      for (let i = 0; i < 50; i++) bb.captureException(dbTimeout(turn * 50 + i));
      await nextTurn();
    }
    await bb.shutdown();
    expect(folded()).toBe(20_000);
    expect(dropped()).toBe(0);
    expect(items("fold")).toHaveLength(1); // one error, one record
    expect(items("exemplar").length).toBeLessThanOrEqual(MAX_EXEMPLARS_PER_ISSUE);
  }, 20_000);

  it("folds a large backlog a slice at a time, never freezing the event loop for long", async () => {
    // 10,000 errors captured in one go: the whole backlog is waiting when folding starts.
    const bb = client({ ringBufferBytes: 10_000 * 2048 });
    for (let i = 0; i < 10_000; i++) bb.captureException(i % 10 ? dbTimeout(i) : otherFailure());

    let longestGapMs = 0;
    let turns = 0;
    let last = performance.now();
    let spinning = true;
    const spin = () => {
      if (!spinning) return;
      const now = performance.now();
      longestGapMs = Math.max(longestGapMs, now - last);
      last = now;
      turns++;
      setImmediate(spin);
    };
    setImmediate(spin);
    await bb.shutdown();
    spinning = false;

    expect(folded()).toBe(10_000);
    expect(items("fold")).toHaveLength(2);
    // Folding all 10,000 at once blocked the loop for most of a second here; in slices, other
    // work runs every few milliseconds. The bound is loose because a saturated machine (parallel
    // test runs, CI) can pause the whole process, which shows up here as a gap too.
    expect(turns).toBeGreaterThan(10);
    expect(longestGapMs).toBeLessThan(250);
  }, 20_000);

  it("still flushes while errors keep arriving faster than they are folded", async () => {
    const bb = client({ ringBufferBytes: 1_000_000 * 2048 });
    let producing = true;
    let order = 0;
    const produce = () => {
      if (!producing) return;
      for (let i = 0; i < 500; i++) bb.captureException(dbTimeout(order++));
      setImmediate(produce);
    };
    produce();
    await nextTurn();
    await bb.shutdown(); // folds what was waiting when it started, then sends
    producing = false;
    expect(posts.length).toBeGreaterThan(0);
    expect(folded()).toBeGreaterThan(0);
  }, 20_000);
});
