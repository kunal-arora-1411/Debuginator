import { MongoBulkWriteError, type AnyBulkWriteOperation, type Collection, type Db } from "mongodb";
import { latencyPercentileMs, MIN_LATENCY_BUCKET, type RouteDelta } from "@bugbusterhq/types";
import { ensureTtlIndex } from "../retention.js";

/**
 * The `routes` collection — grouped request logs (packages/types/src/route.ts). One document per
 * (service name, environment, method, route, UTC minute): the SDK sends a RouteDelta per route per
 * ~5 s window, and every delta that falls in the same minute is added into the same document.
 *
 * Only mergeable ingredients are stored — counts, status counts, histogram buckets, a sum and a
 * max — so any time range can be answered by adding minutes together, and percentiles are computed
 * at query time from the added buckets. A stored percentile could never be combined with another.
 *
 * Like `logs`, two clocks: `minute` is when the requests happened (the app's clock, what queries
 * filter on) and `receivedAt` is when this backend last added to the document (our clock, what the
 * retention TTL expires on — see logs.ts for why only our clock can be trusted for that).
 */
export interface RouteDocument {
  service: { name: string; environment: string };
  method: string;
  route: string;
  minute: Date;
  receivedAt: Date;
  count: number;
  statusCounts: Record<string, number>;
  latency: { buckets: Record<string, number>; sumMs: number; maxMs: number };
}

const COLLECTION = "routes";
const MS_PER_MINUTE = 60_000;
const DUPLICATE_KEY_ERROR_CODE = 11000;
/** A client clock this far ahead of ours is treated as wrong; the delta is filed under our time. */
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
/**
 * The route and method become part of a document's identity and are served back, so both are
 * bounded here even though the SDK only sends templates ("/orders/:id") and real methods.
 */
const MAX_ROUTE_CHARS = 512;
const MAX_METHOD_CHARS = 16;
/** Status codes and bucket numbers become field names (`statusCounts.200`), so both are checked. */
const STATUS_KEY = /^[1-9]\d{2}$/;
const BUCKET_KEY = /^-?\d{1,3}$/;
/** Bucket 200 is 2^50 ms, about 35,000 years: anything above it is not a real duration. */
const MAX_LATENCY_BUCKET = 200;
const QUERY_MAX_TIME_MS = 8000;

function routesCollection(db: Db): Collection<RouteDocument> {
  return db.collection<RouteDocument>(COLLECTION);
}

/**
 * Index design:
 *  - `(service.name, service.environment, method, route, minute)` unique: the identity of a
 *    document, so the ingest upsert finds it in one lookup and two concurrent upserts of the same
 *    minute cannot create two documents. It also serves the one-route series query.
 *  - `minute`, `(service.name, minute)`, `(service.environment, minute)`: the Routes view's time
 *    range, alone or with the service or environment filter — the same shapes as the logs indexes.
 *  - `receivedAt` TTL: retention, the org's log retention (grouped request logs are request logs).
 */
export async function ensureRoutesIndexes(db: Db, opts: { retentionDays: number }): Promise<void> {
  const routes = routesCollection(db);
  await Promise.all([
    routes.createIndex(
      { "service.name": 1, "service.environment": 1, method: 1, route: 1, minute: 1 },
      { unique: true },
    ),
    routes.createIndex({ minute: -1 }),
    routes.createIndex({ "service.name": 1, minute: -1 }),
    routes.createIndex({ "service.environment": 1, minute: -1 }),
  ]);
  await ensureRoutesRetentionIndex(db, opts.retentionDays);
}

export async function ensureRoutesRetentionIndex(db: Db, retentionDays: number): Promise<void> {
  await ensureTtlIndex(db, COLLECTION, retentionDays);
}

/* ------------------------------------------------------------------------------------------ */
/* Ingest                                                                                      */
/* ------------------------------------------------------------------------------------------ */

/** What one document receives: the additions, and the largest duration seen. */
interface RouteIncrement {
  key: {
    "service.name": string;
    "service.environment": string;
    method: string;
    route: string;
    minute: Date;
  };
  inc: Record<string, number>;
  maxMs: number;
}

/**
 * Checks what the schema cannot: the keys that will become field names. A delta with a status key
 * that is not a 3-digit code, or a bucket outside any real duration, is rejected whole — its
 * counts no longer add up to anything trustworthy.
 */
function isStorable(delta: RouteDelta): boolean {
  if (!Object.keys(delta.statusCounts).every((k) => STATUS_KEY.test(k))) return false;
  return Object.keys(delta.latency.buckets).every((k) => {
    if (!BUCKET_KEY.test(k)) return false;
    const n = Number(k);
    return n >= MIN_LATENCY_BUCKET && n <= MAX_LATENCY_BUCKET;
  });
}

function minuteOf(windowStart: string, receivedAt: Date): Date {
  let t = Date.parse(windowStart);
  if (t > receivedAt.getTime() + MAX_CLOCK_SKEW_MS) t = receivedAt.getTime();
  return new Date(Math.floor(t / MS_PER_MINUTE) * MS_PER_MINUTE);
}

/**
 * Turns deltas into one increment per document. Several deltas for the same route and minute (the
 * ~5 s windows of one minute, or several hosts in one Agent batch) are added here first, so a
 * batch costs one write per document rather than one per delta.
 */
export function toRouteIncrements(
  deltas: readonly RouteDelta[],
  receivedAt: Date,
): { increments: RouteIncrement[]; rejected: number } {
  const byKey = new Map<string, RouteIncrement>();
  let rejected = 0;
  for (const delta of deltas) {
    if (!isStorable(delta)) {
      rejected++;
      continue;
    }
    const key = {
      "service.name": delta.service.name,
      "service.environment": delta.service.environment,
      method: delta.method.slice(0, MAX_METHOD_CHARS),
      route: delta.route.slice(0, MAX_ROUTE_CHARS),
      minute: minuteOf(delta.windowStart, receivedAt),
    };
    const id = JSON.stringify([
      key["service.name"],
      key["service.environment"],
      key.method,
      key.route,
      key.minute.getTime(),
    ]);
    let entry = byKey.get(id);
    if (!entry) {
      entry = { key, inc: {}, maxMs: 0 };
      byKey.set(id, entry);
    }
    const add = (path: string, n: number) => {
      entry.inc[path] = (entry.inc[path] ?? 0) + n;
    };
    add("count", delta.count);
    add("latency.sumMs", delta.latency.sumMs);
    for (const [code, n] of Object.entries(delta.statusCounts)) add(`statusCounts.${code}`, n);
    for (const [bucket, n] of Object.entries(delta.latency.buckets)) {
      add(`latency.buckets.${bucket}`, n);
    }
    entry.maxMs = Math.max(entry.maxMs, delta.latency.maxMs);
  }
  return { increments: [...byKey.values()], rejected };
}

export interface ApplyRoutesResult {
  /** Documents created or added to. */
  applied: number;
  /** Deltas whose status codes or buckets could not be stored. */
  rejected: number;
}

/**
 * Adds a batch of route deltas, in one unordered bulk write: `$inc` the counts, status counts,
 * buckets and sum; `$max` the max; upsert the document for the minute.
 *
 * Not idempotent, like a fold: an increment applied twice counts twice, and a RouteDelta carries
 * no id to recognize a resent one by (a content hash would not do: two hosts' health checks in the
 * same window produce identical deltas, and dropping one would undercount every quiet route). The
 * processor deals with that by ordering, as it does for folds — see processor.ts.
 *
 * Two concurrent upserts of a new minute can both try to insert; the unique index lets one win and
 * the other fails with a duplicate key. The document exists by then, so the failed operations are
 * run once more, as plain updates of it — otherwise those requests would be lost.
 */
export async function applyRouteDeltas(
  db: Db,
  deltas: readonly RouteDelta[],
  receivedAt = new Date(),
): Promise<ApplyRoutesResult> {
  const { increments, rejected } = toRouteIncrements(deltas, receivedAt);
  if (increments.length === 0) return { applied: 0, rejected };

  const ops: AnyBulkWriteOperation<RouteDocument>[] = increments.map((i) => ({
    updateOne: {
      filter: i.key,
      update: {
        $inc: i.inc,
        $max: { "latency.maxMs": i.maxMs },
        $set: { receivedAt },
      },
      upsert: true,
    },
  }));

  try {
    await routesCollection(db).bulkWrite(ops, { ordered: false });
  } catch (err) {
    if (!(err instanceof MongoBulkWriteError)) throw err;
    const raw = err.writeErrors;
    const errors = Array.isArray(raw) ? raw : raw ? [raw] : [];
    if (errors.length === 0 || !errors.every((e) => e.code === DUPLICATE_KEY_ERROR_CODE)) throw err;
    await routesCollection(db).bulkWrite(
      errors.map((e) => ops[e.index]!),
      { ordered: false },
    );
  }
  return { applied: increments.length, rejected };
}

/* ------------------------------------------------------------------------------------------ */
/* Querying                                                                                    */
/* ------------------------------------------------------------------------------------------ */

export interface RouteQuery {
  service?: string;
  environment?: string;
  /** Rounded down to its minute: a minute document is counted whole or not at all. */
  from?: Date;
  to?: Date;
  limit: number;
}

export interface RouteLatencySummary {
  p50: number | null;
  p95: number | null;
  p99: number | null;
  max: number | null;
  avg: number | null;
}

export interface RouteSummary {
  service: string;
  environment: string;
  method: string;
  route: string;
  requests: number;
  /** Requests per HTTP status code ("200", "503"). */
  statusCounts: Record<string, number>;
  /** Requests answered with a 5xx. */
  serverErrors: number;
  /** serverErrors / requests, 0 to 1. */
  errorRate: number;
  /** Milliseconds. Percentiles are read from the histogram: within about 9% of the true value. */
  latencyMs: RouteLatencySummary;
}

export interface RoutesPage {
  routes: RouteSummary[];
  /** True when more routes matched than `limit`; the least-requested ones were left out. */
  truncated: boolean;
}

function floorToMinute(d: Date): Date {
  return new Date(Math.floor(d.getTime() / MS_PER_MINUTE) * MS_PER_MINUTE);
}

function routeFilter(query: Omit<RouteQuery, "limit">): Record<string, unknown> {
  const filter: Record<string, unknown> = {};
  if (query.service !== undefined) filter["service.name"] = query.service;
  if (query.environment !== undefined) filter["service.environment"] = query.environment;
  if (query.from || query.to) {
    filter.minute = {
      ...(query.from ? { $gte: floorToMinute(query.from) } : {}),
      ...(query.to ? { $lte: query.to } : {}),
    };
  }
  return filter;
}

/** Rounds a duration to 0.01 ms: the histogram is not more precise than that anyway. */
const roundMs = (ms: number | undefined | null) =>
  ms === undefined || ms === null ? null : Math.round(ms * 100) / 100;

function summarize(
  requests: number,
  statusCounts: Record<string, number>,
  buckets: Record<string, number>,
  sumMs: number,
  maxMs: number | null,
): Omit<RouteSummary, "service" | "environment" | "method" | "route"> {
  const serverErrors = Object.entries(statusCounts)
    .filter(([code]) => code.startsWith("5"))
    .reduce((sum, [, n]) => sum + n, 0);
  const max = maxMs ?? undefined;
  return {
    requests,
    statusCounts,
    serverErrors,
    errorRate: requests > 0 ? serverErrors / requests : 0,
    latencyMs: {
      p50: roundMs(latencyPercentileMs(buckets, 0.5, max)),
      p95: roundMs(latencyPercentileMs(buckets, 0.95, max)),
      p99: roundMs(latencyPercentileMs(buckets, 0.99, max)),
      max: roundMs(maxMs),
      avg: requests > 0 ? roundMs(sumMs / requests) : null,
    },
  };
}

interface GroupedRoute {
  _id: { s: string; e: string; m: string; r: string };
  requests: number;
  sumMs: number;
  maxMs: number | null;
  parts: { k: string; v: number }[];
}

/**
 * Every route in the range with its totals, most requested first.
 *
 * The status counts and buckets are objects with keys that vary per document, which `$group`
 * cannot add directly. So each document is unrolled into parts — one carrying its count, sum and
 * max (key ""), one per status code ("s200") and one per bucket ("b12") — the parts are added per
 * route and key, and then folded back into one row per route. The database does the adding, so
 * only one row per route crosses the wire, however many minutes the range holds.
 */
export async function queryRoutes(db: Db, query: RouteQuery): Promise<RoutesPage> {
  const unroll = (field: string, prefix: string) => ({
    $map: {
      input: { $objectToArray: { $ifNull: [field, {}] } },
      as: "p",
      in: { k: { $concat: [prefix, "$$p.k"] }, v: "$$p.v" },
    },
  });
  const rows = await routesCollection(db)
    .aggregate<GroupedRoute>(
      [
        { $match: routeFilter(query) },
        {
          $project: {
            _id: 0,
            key: { s: "$service.name", e: "$service.environment", m: "$method", r: "$route" },
            parts: {
              $concatArrays: [
                [{ k: "", c: "$count", sum: "$latency.sumMs", max: "$latency.maxMs" }],
                unroll("$statusCounts", "s"),
                unroll("$latency.buckets", "b"),
              ],
            },
          },
        },
        { $unwind: "$parts" },
        {
          $group: {
            _id: { key: "$key", k: "$parts.k" },
            v: { $sum: "$parts.v" },
            c: { $sum: "$parts.c" },
            sum: { $sum: "$parts.sum" },
            max: { $max: "$parts.max" },
          },
        },
        {
          $group: {
            _id: "$_id.key",
            requests: { $sum: "$c" },
            sumMs: { $sum: "$sum" },
            maxMs: { $max: "$max" },
            parts: { $push: { k: "$_id.k", v: "$v" } },
          },
        },
        // Ties broken by name, so equal routes come back in the same order every time.
        { $sort: { requests: -1, "_id.s": 1, "_id.e": 1, "_id.r": 1, "_id.m": 1 } },
        { $limit: query.limit + 1 },
      ],
      { maxTimeMS: QUERY_MAX_TIME_MS, allowDiskUse: true },
    )
    .toArray();

  const truncated = rows.length > query.limit;
  return {
    truncated,
    routes: rows.slice(0, query.limit).map((row) => {
      const statusCounts: Record<string, number> = {};
      const buckets: Record<string, number> = {};
      for (const { k, v } of row.parts) {
        if (k.startsWith("s")) statusCounts[k.slice(1)] = v;
        else if (k.startsWith("b")) buckets[k.slice(1)] = v;
      }
      return {
        service: row._id.s,
        environment: row._id.e,
        method: row._id.m,
        route: row._id.r,
        ...summarize(row.requests, statusCounts, buckets, row.sumMs, row.maxMs),
      };
    }),
  };
}

export interface RouteSeriesQuery {
  service: string;
  environment: string;
  method: string;
  route: string;
  from?: Date;
  to?: Date;
}

export interface RouteSeriesPoint {
  /** Start of the step. */
  t: string;
  requests: number;
  serverErrors: number;
  p95Ms: number | null;
}

export interface RouteSeries {
  stepSeconds: number;
  points: RouteSeriesPoint[];
}

/** At most this many points: enough for a sparkline, small enough for any range. */
export const MAX_SERIES_POINTS = 120;

/**
 * One route over time, for a sparkline: requests, 5xx and p95 per step. The step is a whole number
 * of minutes chosen so the range fits in MAX_SERIES_POINTS, and every step is present (zero when
 * the route had no requests), so a gap in traffic shows as a gap rather than being skipped over.
 * Reads one route's minute documents through the unique index; a 7-day range is about 10,000 of
 * them, small enough to add up here.
 */
export async function queryRouteSeries(db: Db, query: RouteSeriesQuery): Promise<RouteSeries> {
  const docs = await routesCollection(db)
    .find(
      { ...routeFilter(query), method: query.method, route: query.route },
      { projection: { _id: 0, minute: 1, statusCounts: 1, latency: 1, count: 1 } },
    )
    .sort({ minute: 1 })
    .maxTimeMS(QUERY_MAX_TIME_MS)
    .toArray();

  const first = docs[0];
  const last = docs[docs.length - 1];
  if (!first || !last) return { stepSeconds: 60, points: [] };

  const start = floorToMinute(query.from ?? first.minute).getTime();
  const end = floorToMinute(query.to ?? last.minute).getTime();
  const minutes = Math.floor((end - start) / MS_PER_MINUTE) + 1;
  const stepMinutes = Math.max(1, Math.ceil(minutes / MAX_SERIES_POINTS));
  const stepMs = stepMinutes * MS_PER_MINUTE;
  const count = Math.ceil(minutes / stepMinutes);

  const steps = Array.from({ length: count }, () => ({
    requests: 0,
    serverErrors: 0,
    buckets: {} as Record<string, number>,
    maxMs: 0,
  }));
  for (const doc of docs) {
    const step = steps[Math.floor((doc.minute.getTime() - start) / stepMs)];
    if (!step) continue;
    step.requests += doc.count ?? 0;
    for (const [code, n] of Object.entries(doc.statusCounts ?? {})) {
      if (code.startsWith("5")) step.serverErrors += n;
    }
    for (const [bucket, n] of Object.entries(doc.latency?.buckets ?? {})) {
      step.buckets[bucket] = (step.buckets[bucket] ?? 0) + n;
    }
    step.maxMs = Math.max(step.maxMs, doc.latency?.maxMs ?? 0);
  }

  return {
    stepSeconds: stepMinutes * 60,
    points: steps.map((s, i) => ({
      t: new Date(start + i * stepMs).toISOString(),
      requests: s.requests,
      serverErrors: s.serverErrors,
      p95Ms: roundMs(latencyPercentileMs(s.buckets, 0.95, s.maxMs)),
    })),
  };
}
