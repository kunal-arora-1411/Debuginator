/**
 * Request logs, grouped per route (`logRequests: { group: true }`): every request counted, with
 * its status and latency, and full lines only for the ones worth reading.
 */
import { createServer, type Server } from "node:http";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  decodeEnvelopeItems,
  latencyBucket,
  latencyPercentileMs,
  ROUTE_OVERFLOW,
  ROUTE_SLOWEST_KEPT,
  type EnvelopeItem,
  type LogEntry,
  type RouteDelta,
} from "@bugbusterhq/types";
import { init } from "../../src/index.js";
import { createExpressIntegration } from "../../src/integrations/express.js";
import { RouteTable, type RequestRecord } from "../../src/worker/routes.js";

const SERVICE = { name: "orders-api", version: "1", environment: "test" };

function record(overrides: Partial<RequestRecord> = {}): RequestRecord {
  return {
    method: "GET",
    route: "/orders/:id",
    path: "/orders/1",
    status: 200,
    durationMs: 1,
    timestampMs: Date.now(),
    logged: false,
    ...overrides,
  };
}

describe("the latency histogram", () => {
  it("puts larger durations in higher buckets, each about 19% wide", () => {
    expect(latencyBucket(2)).toBeGreaterThan(latencyBucket(1));
    expect(latencyBucket(1.18)).toBe(latencyBucket(1.0001));
    expect(latencyBucket(0)).toBe(latencyBucket(-5));
  });

  it("reads percentiles within 10% of the true value", () => {
    const buckets: Record<string, number> = {};
    const durations = Array.from({ length: 10_000 }, (_, i) => 1 + i / 10); // 1..1001 ms
    for (const ms of durations) {
      const b = String(latencyBucket(ms));
      buckets[b] = (buckets[b] ?? 0) + 1;
    }
    for (const p of [0.5, 0.95, 0.99]) {
      const truth = durations[Math.ceil(p * durations.length) - 1]!;
      const read = latencyPercentileMs(buckets, p)!;
      expect(Math.abs(read - truth) / truth).toBeLessThan(0.1);
    }
    expect(latencyPercentileMs({}, 0.5)).toBeUndefined();
  });
});

describe("RouteTable", () => {
  it("counts each route's requests, statuses and latency", () => {
    const table = new RouteTable();
    for (let i = 0; i < 100; i++) table.record(record({ durationMs: 10 }));
    table.record(record({ status: 404 }));
    table.record(record({ method: "POST", route: "/orders" }));
    const { deltas } = table.drain(SERVICE);
    const get = deltas.find((d) => d.method === "GET")!;
    expect(get.count).toBe(101);
    expect(get.statusCounts).toEqual({ "200": 100, "404": 1 });
    expect(get.latency.sumMs).toBe(1001);
    expect(get.latency.maxMs).toBe(10);
    expect(Object.values(get.latency.buckets).reduce((a, b) => a + b, 0)).toBe(101);
    expect(deltas.find((d) => d.method === "POST")!.count).toBe(1);
    expect(table.drain(SERVICE).deltas).toEqual([]); // a new window starts empty
  });

  it("keeps the slowest few, the first and the last as examples, each request once", () => {
    const table = new RouteTable();
    const records = [5, 1, 9, 3, 7, 2].map((durationMs) => record({ durationMs }));
    for (const r of records) table.record(r);
    const { examples } = table.drain(SERVICE);
    const slowest = examples.filter((e) => e.kept === "slowest").map((e) => e.record.durationMs);
    expect(slowest).toEqual([9, 7, 5].slice(0, ROUTE_SLOWEST_KEPT));
    expect(examples.find((e) => e.kept === "first")).toBeUndefined(); // the first (5) is a slowest
    expect(examples.find((e) => e.kept === "last")?.record.durationMs).toBe(2);
    expect(new Set(examples.map((e) => e.record)).size).toBe(examples.length);
  });

  it("never picks a request whose line was already written as an example", () => {
    const table = new RouteTable();
    table.record(record({ durationMs: 999, status: 500, logged: true }));
    table.record(record({ durationMs: 1 }));
    const { deltas, examples } = table.drain(SERVICE);
    expect(deltas[0]!.count).toBe(2);
    expect(examples.map((e) => e.record.durationMs)).toEqual([1]);
  });

  it("counts routes past its cap together, so a flood of distinct routes stays bounded", () => {
    const table = new RouteTable(3);
    for (let i = 0; i < 10; i++) table.record(record({ route: `/r${i}` }));
    const { deltas } = table.drain(SERVICE);
    expect(deltas).toHaveLength(4);
    expect(deltas.find((d) => d.route === ROUTE_OVERFLOW)!.count).toBe(7);
  });
});

describe("init() + Express integration, request logs grouped", () => {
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

  function setup(logRequests: object, extra: Record<string, unknown> = {}) {
    const client = init({
      project: "orders-api",
      apiKey: "sk_test",
      backendUrl: `http://127.0.0.1:${port}/ingest`,
      agentSocketPath: "/nonexistent/bugbuster.sock",
      flushMaxDelayMs: 60_000,
      logFlushDelayMs: 60_000,
      ...extra,
    });
    const bb = createExpressIntegration(client, { logRequests: logRequests as never });
    /** One request through the middleware, answered with `status`, optionally after `delayMs`. */
    const request = async (
      status: number,
      opts: { path?: string; route?: string; delayMs?: number; traceparent?: string } = {},
    ) => {
      const res = new EventEmitter() as EventEmitter & { statusCode: number };
      res.statusCode = status;
      const req = {
        method: "GET",
        originalUrl: opts.path ?? "/orders/1",
        headers: opts.traceparent ? { traceparent: opts.traceparent } : {},
        ...(opts.route !== null ? { route: { path: opts.route ?? "/orders/:id" } } : {}),
      };
      bb.requestHandler(req as never, res as never, () => {});
      if (opts.delayMs) await new Promise((resolve) => setTimeout(resolve, opts.delayMs));
      res.emit("finish");
    };
    const items = () => posts.flat();
    const routes = () =>
      items()
        .filter((i) => i.type === "route")
        .map((i) => i.payload as RouteDelta);
    const lines = () =>
      items()
        .filter((i) => i.type === "log")
        .map((i) => i.payload as LogEntry);
    return { client, request, routes, lines };
  }

  it("counts every request and sends only a few full lines", async () => {
    const { client, request, routes, lines } = setup({ group: true });
    for (let i = 0; i < 1_000; i++) await request(200, { path: `/orders/${i}` });
    for (let i = 0; i < 3; i++) await request(500);
    await client.shutdown();

    const [route] = routes();
    expect(routes()).toHaveLength(1);
    expect(route).toMatchObject({ method: "GET", route: "/orders/:id", count: 1_003 });
    expect(route!.statusCounts).toEqual({ "200": 1_000, "500": 3 });
    expect(route!.service.name).toBe("orders-api");

    const kept = lines().map((l) => l.fields?.kept);
    expect(kept.filter((k) => k === "error")).toHaveLength(3); // every failure, in full
    expect(lines().length).toBeLessThanOrEqual(3 + ROUTE_SLOWEST_KEPT + 2); // + examples
    expect(kept.filter((k) => k === "slowest")).toHaveLength(ROUTE_SLOWEST_KEPT);
  });

  it("keeps the full line of every request slower than slowMs", async () => {
    const { client, request, lines } = setup({ group: true, slowMs: 40 });
    for (let i = 0; i < 20; i++) await request(200);
    await request(200, { path: "/orders/slow", delayMs: 60 });
    await client.shutdown();
    const slow = lines().filter((l) => l.fields?.kept === "slow");
    expect(slow.map((l) => l.fields?.path)).toEqual(["/orders/slow"]);
  });

  it("writes example lines exactly like per-request lines, with the request's own trace and time", async () => {
    const { client, request, lines } = setup({ group: true });
    const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const before = Date.now();
    await request(200, { path: "/orders/7", traceparent });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await client.shutdown();
    const [line] = lines();
    expect(line!.message).toMatch(/^GET \/orders\/7 200 [\d.]+ms$/);
    expect(line!.fields).toMatchObject({
      method: "GET",
      path: "/orders/7",
      status: 200,
      route: "/orders/:id",
    });
    expect(line!.trace?.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(Date.parse(line!.timestamp)).toBeLessThan(before + 15); // when the request finished
  });

  it("groups requests no route matched under <unmatched>, without a route field", async () => {
    const { client, request, routes, lines } = setup({ group: true });
    await request(404, { path: "/nope", route: null as never });
    await client.shutdown();
    expect(routes()[0]!.route).toBe("<unmatched>");
    expect(lines()[0]!.fields?.route).toBeUndefined();
  });

  it("obeys minLogLevel for example lines, but still counts the requests", async () => {
    const { client, request, routes, lines } = setup({ group: true }, { minLogLevel: "warn" });
    for (let i = 0; i < 10; i++) await request(200);
    await request(500);
    await client.shutdown();
    expect(routes()[0]!.count).toBe(11);
    expect(lines().map((l) => l.fields?.kept)).toEqual(["error"]);
  });

  it("without group, still writes a line per request", async () => {
    const { client, request, routes, lines } = setup({});
    for (let i = 0; i < 5; i++) await request(200);
    await client.shutdown();
    expect(routes()).toHaveLength(0);
    expect(lines()).toHaveLength(5);
  });

  it("falls back to a line per request for a client that cannot count requests", () => {
    const logged: string[] = [];
    const bb = createExpressIntegration(
      {
        captureException() {},
        captureMessage() {},
        captureLog(_level, message) {
          logged.push(message);
        },
      },
      { logRequests: { group: true } },
    );
    const res = new EventEmitter() as EventEmitter & { statusCode: number };
    res.statusCode = 200;
    bb.requestHandler({ method: "GET", url: "/a", headers: {} } as never, res as never, () => {});
    res.emit("finish");
    expect(logged).toHaveLength(1);
  });
});
