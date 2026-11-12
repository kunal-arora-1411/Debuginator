import { MongoMemoryServer } from "mongodb-memory-server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { Collection, MongoNetworkError } from "mongodb";
import {
  encodeEnvelope,
  latencyBucket,
  latencyBucketValueMs,
  type EnvelopeItem,
  type LogEntry,
  type RouteDelta,
} from "@bugbusterhq/types";
import { ControlDb } from "../../src/db/control.js";
import { buildServer } from "../../src/build-server.js";
import { TenantDbResolver } from "../../src/db/tenant.js";
import { orgStorageReport } from "../../src/db/storage-report.js";
import type { RouteSummary } from "../../src/db/collections/routes.js";
import { _resetOrgCacheForTests } from "../../src/ingest/edge.js";

let mongo: MongoMemoryServer;
let controlDb: ControlDb;
let app: FastifyInstance;

const ORG_A = { orgId: "org_ra", name: "Acme", dbName: "bugbuster_org_routes_a", apiKey: "key-ra" };
const ORG_B = { orgId: "org_rb", name: "Beta", dbName: "bugbuster_org_routes_b", apiKey: "key-rb" };

const MINUTE = 60_000;
/** The start of the previous whole minute: deltas placed in it land in one known document. */
const lastMinute = () => Math.floor(Date.now() / MINUTE) * MINUTE - MINUTE;
const iso = (ms: number) => new Date(ms).toISOString();

/** A histogram of `ms` durations, each once, the way the SDK builds one. */
function histogram(durations: number[]): RouteDelta["latency"] {
  const buckets: Record<string, number> = {};
  for (const ms of durations) {
    const b = String(latencyBucket(ms));
    buckets[b] = (buckets[b] ?? 0) + 1;
  }
  return {
    buckets,
    sumMs: durations.reduce((a, b) => a + b, 0),
    maxMs: Math.max(...durations),
  };
}

function route(partial: Partial<RouteDelta> & { at?: number } = {}): RouteDelta {
  const { at = lastMinute() + 5_000, ...rest } = partial;
  return {
    service: { name: "orders-api", version: "1.0.0", environment: "production" },
    method: "GET",
    route: "/orders/:id",
    windowStart: iso(at),
    windowEnd: iso(at + 5_000),
    count: 1,
    statusCounts: { "200": 1 },
    latency: histogram([10]),
    ...rest,
  };
}

const routeItem = (payload: unknown): EnvelopeItem =>
  ({ type: "route", priority: 3, payload }) as EnvelopeItem;

async function ingest(apiKey: string, items: EnvelopeItem[]) {
  return app.inject({
    method: "POST",
    url: "/ingest",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/x-ndjson" },
    payload: encodeEnvelope({ sentAt: iso(Date.now()), sdkVersion: "0.0.0", items }),
  });
}

async function getRoutes(apiKey: string, qs = "") {
  const res = await app.inject({
    method: "GET",
    url: `/routes${qs}`,
    headers: { authorization: `Bearer ${apiKey}` },
  });
  return {
    status: res.statusCode,
    body: res.json() as { routes: RouteSummary[]; truncated: boolean; error?: string },
  };
}

const routesColl = (dbName: string) => controlDb.getClient().db(dbName).collection("routes");

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  controlDb = new ControlDb(mongo.getUri());
  await controlDb.connect();
  await controlDb.createOrg(ORG_A);
  await controlDb.createOrg(ORG_B);
  app = buildServer(
    {
      port: 0,
      controlDbUri: mongo.getUri(),
      ingestMaxBodyBytes: 4 * 1024 * 1024,
      logRetentionDays: 7,
    },
    controlDb,
  );
  await app.ready();
});

beforeEach(async () => {
  _resetOrgCacheForTests();
  for (const org of [ORG_A, ORG_B]) {
    await routesColl(org.dbName).deleteMany({});
    await controlDb.getClient().db(org.dbName).collection("issues").deleteMany({});
    await controlDb.getClient().db(org.dbName).collection("logs").deleteMany({});
  }
});

afterAll(async () => {
  await app.close();
  await controlDb.close();
  await mongo.stop();
});

describe("route items on POST /ingest", () => {
  it("adds two deltas for the same route and minute into one document", async () => {
    const minute = lastMinute();
    // Two separate envelopes, as two flushes of one SDK (or two hosts) would send them.
    expect(
      (
        await ingest(ORG_A.apiKey, [
          routeItem(
            route({
              at: minute + 5_000,
              count: 2,
              statusCounts: { "200": 2 },
              latency: histogram([10, 12]),
            }),
          ),
        ])
      ).statusCode,
    ).toBe(202);
    expect(
      (
        await ingest(ORG_A.apiKey, [
          routeItem(
            route({
              at: minute + 40_000,
              count: 1,
              statusCounts: { "503": 1 },
              latency: histogram([900]),
            }),
          ),
        ])
      ).statusCode,
    ).toBe(202);

    const docs = await routesColl(ORG_A.dbName).find().toArray();
    expect(docs).toHaveLength(1);
    const doc = docs[0]!;
    expect(doc.minute).toEqual(new Date(minute));
    expect(doc.count).toBe(3);
    expect(doc.statusCounts).toEqual({ "200": 2, "503": 1 });
    expect(doc.latency.sumMs).toBe(922);
    expect(doc.latency.maxMs).toBe(900);
    expect(doc.latency.buckets).toEqual({
      [String(latencyBucket(10))]: 1,
      [String(latencyBucket(12))]: 1,
      [String(latencyBucket(900))]: 1,
    });
    expect(doc.receivedAt).toBeInstanceOf(Date);
  });

  it("keeps two services (and two environments) of the same route apart", async () => {
    await ingest(ORG_A.apiKey, [
      routeItem(route()),
      routeItem(
        route({ service: { name: "billing", version: "2.0.0", environment: "production" } }),
      ),
      routeItem(
        route({ service: { name: "orders-api", version: "1.0.0", environment: "staging" } }),
      ),
    ]);
    const docs = await routesColl(ORG_A.dbName)
      .find({}, { projection: { _id: 0, service: 1 } })
      .sort({ "service.name": 1, "service.environment": 1 })
      .toArray();
    expect(docs.map((d) => d.service)).toEqual([
      { name: "billing", environment: "production" },
      { name: "orders-api", environment: "production" },
      { name: "orders-api", environment: "staging" },
    ]);
  });

  it("drops an invalid route item on its own; the rest of the envelope lands", async () => {
    const line: LogEntry = {
      logId: `route-log-${Date.now()}`,
      timestamp: iso(Date.now()),
      level: "info",
      message: "GET /orders/1 200 10ms",
      fields: { kept: "first", route: "/orders/:id" },
      service: { name: "orders-api", version: "1.0.0", environment: "production" },
    };
    const res = await ingest(ORG_A.apiKey, [
      routeItem({ ...route(), count: -1 }),
      routeItem({ ...route(), statusCounts: { $set: 1 } }),
      routeItem(route({ route: "/health" })),
      { type: "log", priority: 1, payload: line },
    ]);
    expect(res.statusCode).toBe(202);
    const docs = await routesColl(ORG_A.dbName).find().toArray();
    expect(docs.map((d) => d.route)).toEqual(["/health"]);
    expect(await controlDb.getClient().db(ORG_A.dbName).collection("logs").countDocuments()).toBe(
      1,
    );
  });

  it("a failed route write fails the request BEFORE any fold is applied, so the retry counts once", async () => {
    const items: EnvelopeItem[] = [
      {
        type: "fold",
        priority: 9,
        payload: {
          fingerprint: "fp-route-order",
          windowStart: iso(0),
          windowEnd: iso(Date.now()),
          count: 2,
          userIds: [],
          endpointCounts: {},
          durationSamplesMs: [],
          exemplars: [],
        },
      },
      routeItem(route({ count: 4, statusCounts: { "200": 4 }, latency: histogram([1, 2, 3, 4]) })),
    ];
    const issueCount = async () =>
      (
        await controlDb
          .getClient()
          .db(ORG_A.dbName)
          .collection("issues")
          .findOne({ fingerprint: "fp-route-order" })
      )?.count;

    const bulkWrite = vi
      .spyOn(Collection.prototype, "bulkWrite")
      .mockRejectedValueOnce(new MongoNetworkError("socket hang up"));
    try {
      expect((await ingest(ORG_A.apiKey, items)).statusCode).toBe(500);
      expect(await issueCount()).toBeUndefined();
    } finally {
      bulkWrite.mockRestore();
    }

    expect((await ingest(ORG_A.apiKey, items)).statusCode).toBe(202);
    expect(await issueCount()).toBe(2);
    expect((await routesColl(ORG_A.dbName).findOne())?.count).toBe(4);
  });

  it("concurrent first writes of the same minute end in one document with every request counted", async () => {
    const sends = Array.from({ length: 8 }, () => ingest(ORG_A.apiKey, [routeItem(route())]));
    expect((await Promise.all(sends)).map((r) => r.statusCode)).toEqual(Array(8).fill(202));
    const docs = await routesColl(ORG_A.dbName).find().toArray();
    expect(docs).toHaveLength(1);
    expect(docs[0]!.count).toBe(8);
  });
});

describe("GET /routes", () => {
  it("adds minutes up and computes percentiles, status counts and the 5xx rate at query time", async () => {
    const minute = lastMinute();
    // 100 requests over two minutes: 50 at 10 ms, 45 at 100 ms, 4 at 500 ms, 1 at 2000 ms.
    const durations = [
      ...Array<number>(50).fill(10),
      ...Array<number>(45).fill(100),
      ...Array<number>(4).fill(500),
      2000,
    ];
    const first = durations.slice(0, 60);
    const second = durations.slice(60);
    await ingest(ORG_A.apiKey, [
      routeItem(
        route({
          at: minute - MINUTE + 1_000,
          count: 60,
          statusCounts: { "200": 60 },
          latency: histogram(first),
        }),
      ),
      routeItem(
        route({
          at: minute + 1_000,
          count: 40,
          statusCounts: { "200": 35, "404": 2, "503": 3 },
          latency: histogram(second),
        }),
      ),
    ]);

    const { status, body } = await getRoutes(ORG_A.apiKey);
    expect(status).toBe(200);
    expect(body.truncated).toBe(false);
    expect(body.routes).toHaveLength(1);
    const r = body.routes[0]!;
    expect(r).toMatchObject({
      service: "orders-api",
      environment: "production",
      method: "GET",
      route: "/orders/:id",
      requests: 100,
      statusCounts: { "200": 95, "404": 2, "503": 3 },
      serverErrors: 3,
      errorRate: 0.03,
    });
    const at = (ms: number) => latencyBucketValueMs(latencyBucket(ms));
    expect(r.latencyMs.p50).toBeCloseTo(at(10), 1);
    expect(r.latencyMs.p95).toBeCloseTo(at(100), 1);
    expect(r.latencyMs.p99).toBeCloseTo(at(500), 1);
    expect(r.latencyMs.max).toBe(2000);
    expect(r.latencyMs.avg).toBe(durations.reduce((a, b) => a + b, 0) / 100);
    // Every percentile is within the histogram's ~9% of the true value.
    expect(Math.abs(r.latencyMs.p50! - 10) / 10).toBeLessThan(0.1);
    expect(Math.abs(r.latencyMs.p95! - 100) / 100).toBeLessThan(0.1);
  });

  it("sorts by requests, most first, and limits", async () => {
    await ingest(ORG_A.apiKey, [
      routeItem(route({ route: "/a", count: 5, statusCounts: { "200": 5 } })),
      routeItem(route({ route: "/b", count: 50, statusCounts: { "200": 50 } })),
      routeItem(route({ route: "/c", count: 20, statusCounts: { "200": 20 } })),
      routeItem(route({ route: "/c", method: "POST", count: 1, statusCounts: { "201": 1 } })),
    ]);
    const all = await getRoutes(ORG_A.apiKey);
    expect(all.body.routes.map((r) => `${r.method} ${r.route} ${r.requests}`)).toEqual([
      "GET /b 50",
      "GET /c 20",
      "GET /a 5",
      "POST /c 1",
    ]);
    const top = await getRoutes(ORG_A.apiKey, "?limit=2");
    expect(top.body.routes.map((r) => r.route)).toEqual(["/b", "/c"]);
    expect(top.body.truncated).toBe(true);
  });

  it("filters by service, environment and time range", async () => {
    const minute = lastMinute();
    await ingest(ORG_A.apiKey, [
      routeItem(route()),
      routeItem(route({ at: minute - 120 * MINUTE })), // two hours ago
      routeItem(route({ service: { name: "billing", version: "1", environment: "production" } })),
      routeItem(route({ service: { name: "orders-api", version: "1", environment: "staging" } })),
    ]);
    const svc = await getRoutes(ORG_A.apiKey, "?service=billing");
    expect(svc.body.routes.map((r) => r.service)).toEqual(["billing"]);

    const env = await getRoutes(ORG_A.apiKey, "?environment=staging");
    expect(env.body.routes.map((r) => r.environment)).toEqual(["staging"]);

    const recent = await getRoutes(
      ORG_A.apiKey,
      `?service=orders-api&environment=production&from=${iso(minute - 30 * MINUTE)}`,
    );
    expect(recent.body.routes.map((r) => r.requests)).toEqual([1]);
    const everything = await getRoutes(ORG_A.apiKey, "?service=orders-api&environment=production");
    expect(everything.body.routes.map((r) => r.requests)).toEqual([2]);

    // `from` is rounded down to its minute: a document is counted whole or not at all.
    const midMinute = await getRoutes(
      ORG_A.apiKey,
      `?service=billing&from=${iso(minute + 30_000)}`,
    );
    expect(midMinute.body.routes.map((r) => r.requests)).toEqual([1]);
  });

  it("is a 400 for a malformed range and a 401 without a key", async () => {
    expect((await getRoutes(ORG_A.apiKey, "?from=nope")).status).toBe(400);
    expect(
      (await getRoutes(ORG_A.apiKey, `?from=${iso(Date.now())}&to=${iso(Date.now() - MINUTE)}`))
        .status,
    ).toBe(400);
    expect((await app.inject({ method: "GET", url: "/routes" })).statusCode).toBe(401);
  });

  it("an org never sees another org's routes", async () => {
    await ingest(ORG_A.apiKey, [routeItem(route({ route: "/only-a" }))]);
    await ingest(ORG_B.apiKey, [routeItem(route({ route: "/only-b" }))]);

    expect((await getRoutes(ORG_A.apiKey)).body.routes.map((r) => r.route)).toEqual(["/only-a"]);
    expect((await getRoutes(ORG_B.apiKey)).body.routes.map((r) => r.route)).toEqual(["/only-b"]);
    // Naming the other org's route in the series query finds nothing either.
    const res = await app.inject({
      method: "GET",
      url: "/routes/series?service=orders-api&environment=production&method=GET&route=/only-a",
      headers: { authorization: `Bearer ${ORG_B.apiKey}` },
    });
    expect(res.json()).toEqual({ stepSeconds: 60, points: [] });
  });
});

describe("GET /routes/series", () => {
  it("returns every step of the range, zero where the route had no requests", async () => {
    const minute = lastMinute();
    await ingest(ORG_A.apiKey, [
      routeItem(
        route({
          at: minute - 2 * MINUTE,
          count: 3,
          statusCounts: { "200": 2, "500": 1 },
          latency: histogram([5, 5, 50]),
        }),
      ),
      routeItem(
        route({ at: minute, count: 1, statusCounts: { "200": 1 }, latency: histogram([20]) }),
      ),
    ]);
    const qs = new URLSearchParams({
      service: "orders-api",
      environment: "production",
      method: "GET",
      route: "/orders/:id",
      from: iso(minute - 2 * MINUTE),
      to: iso(minute),
    });
    const res = await app.inject({
      method: "GET",
      url: `/routes/series?${qs}`,
      headers: { authorization: `Bearer ${ORG_A.apiKey}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      stepSeconds: number;
      points: { t: string; requests: number; serverErrors: number; p95Ms: number | null }[];
    };
    expect(body.stepSeconds).toBe(60);
    expect(body.points.map((p) => [p.t, p.requests, p.serverErrors])).toEqual([
      [iso(minute - 2 * MINUTE), 3, 1],
      [iso(minute - MINUTE), 0, 0],
      [iso(minute), 1, 0],
    ]);
    expect(body.points[1]!.p95Ms).toBeNull();
    expect(body.points[0]!.p95Ms).toBeCloseTo(latencyBucketValueMs(latencyBucket(50)), 1);
  });

  it("uses wider steps for a long range, so a sparkline stays small", async () => {
    const minute = lastMinute();
    await ingest(ORG_A.apiKey, [routeItem(route({ at: minute }))]);
    const qs = new URLSearchParams({
      service: "orders-api",
      environment: "production",
      method: "GET",
      route: "/orders/:id",
      from: iso(minute - 24 * 60 * MINUTE),
      to: iso(minute),
    });
    const res = await app.inject({
      method: "GET",
      url: `/routes/series?${qs}`,
      headers: { authorization: `Bearer ${ORG_A.apiKey}` },
    });
    const body = res.json() as { stepSeconds: number; points: { requests: number }[] };
    expect(body.points.length).toBeLessThanOrEqual(120);
    expect(body.stepSeconds).toBe(13 * 60);
    expect(body.points.reduce((s, p) => s + p.requests, 0)).toBe(1);
  });

  it("is a 400 when the route is not named completely", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/routes/series?service=orders-api&environment=production&method=GET",
      headers: { authorization: `Bearer ${ORG_A.apiKey}` },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "route is required" });
  });
});

describe("routes storage", () => {
  const ttl = async (dbName: string) =>
    (await routesColl(dbName).listIndexes().toArray()).find((i) => i.name === "receivedAt_ttl")
      ?.expireAfterSeconds;

  it("expires with the org's log retention, and follows a change to it", async () => {
    const dbName = "bugbuster_org_routes_ttl";
    await new TenantDbResolver(controlDb.getClient(), { logRetentionDays: 7 }).forOrgDb(dbName);
    expect(await ttl(dbName)).toBe(7 * 86400);

    const tenants = new TenantDbResolver(controlDb.getClient(), { logRetentionDays: 7 });
    await tenants.applyLogRetention(dbName, { logRetentionDays: 30 });
    expect(await ttl(dbName)).toBe(30 * 86400);
    await tenants.applyLogRetention(dbName, { logRetentionDays: 0 });
    expect(await ttl(dbName)).toBeUndefined();
  });

  it("is listed in the storage report", async () => {
    await ingest(ORG_A.apiKey, [routeItem(route())]);
    const report = await orgStorageReport(controlDb.getClient().db(ORG_A.dbName), ORG_A, 7);
    expect(report.collections.routes.documents).toBe(1);
    expect(report.collections.routes.indexBytes).toBeGreaterThan(0);
  });
});
