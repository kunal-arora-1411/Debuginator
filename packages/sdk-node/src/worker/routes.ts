import {
  latencyBucket,
  MAX_ROUTES_PER_WINDOW,
  ROUTE_OVERFLOW,
  ROUTE_SLOWEST_KEPT,
  UNMATCHED_ROUTE,
  type LogLevel,
  type RouteDelta,
  type RouteKept,
  type ServiceContext,
} from "@bugbusterhq/types";
import type { BugBusterContext } from "../context.js";

/** One finished request, as the Express integration reports it when request logs are grouped. */
export interface RequestRecord {
  method: string;
  /** The route template ("/orders/:id"), or UNMATCHED_ROUTE. Never the raw path. */
  route: string;
  /** The path without its query string, for the request's own log line if it is kept. */
  path: string;
  status: number;
  durationMs: number;
  requestId?: string;
  context?: BugBusterContext;
  timestampMs: number;
  /**
   * Its full line was already written (it failed or was slow), so it must not also be picked as
   * one of the route's examples — that would send the same line twice.
   */
  logged: boolean;
}

/** A request whose full line goes out at the end of the window, and why. */
export interface RouteExample {
  record: RequestRecord;
  kept: RouteKept;
}

interface RouteEntry {
  method: string;
  route: string;
  windowStartMs: number;
  count: number;
  statusCounts: Map<number, number>;
  buckets: Map<number, number>;
  sumMs: number;
  maxMs: number;
  first?: RequestRecord;
  last?: RequestRecord;
  /** The route's slowest example candidates this window, slowest first, at most ROUTE_SLOWEST_KEPT. */
  slowest: RequestRecord[];
}

/**
 * Request logs, grouped: per route and per window, a count, status codes and a latency histogram,
 * plus a few requests kept as examples. The request-log counterpart of the fold table — counting a
 * request costs a map lookup and a few increments, where writing its log line costs encoding and
 * sending ~400 bytes.
 *
 * Bounded like the fold table: past MAX_ROUTES_PER_WINDOW distinct routes in one window, new
 * routes are counted together under ROUTE_OVERFLOW.
 */
export class RouteTable {
  private entries = new Map<string, RouteEntry>();

  constructor(private readonly maxRoutes = MAX_ROUTES_PER_WINDOW) {}

  get size(): number {
    return this.entries.size;
  }

  record(r: RequestRecord): void {
    let key = `${r.method} ${r.route}`;
    let entry = this.entries.get(key);
    if (entry === undefined) {
      const overflow = this.entries.size >= this.maxRoutes;
      if (overflow) {
        key = `* ${ROUTE_OVERFLOW}`;
        entry = this.entries.get(key);
      }
      if (entry === undefined) {
        entry = {
          method: overflow ? "*" : r.method,
          route: overflow ? ROUTE_OVERFLOW : r.route,
          windowStartMs: r.timestampMs,
          count: 0,
          statusCounts: new Map(),
          buckets: new Map(),
          sumMs: 0,
          maxMs: 0,
          slowest: [],
        };
        this.entries.set(key, entry);
      }
    }

    entry.count++;
    entry.statusCounts.set(r.status, (entry.statusCounts.get(r.status) ?? 0) + 1);
    const bucket = latencyBucket(r.durationMs);
    entry.buckets.set(bucket, (entry.buckets.get(bucket) ?? 0) + 1);
    entry.sumMs += r.durationMs;
    if (r.durationMs > entry.maxMs) entry.maxMs = r.durationMs;

    if (r.logged) return;
    entry.first ??= r;
    entry.last = r;
    const slowest = entry.slowest;
    if (
      slowest.length < ROUTE_SLOWEST_KEPT ||
      r.durationMs > slowest[slowest.length - 1]!.durationMs
    ) {
      let at = slowest.length;
      while (at > 0 && slowest[at - 1]!.durationMs < r.durationMs) at--;
      slowest.splice(at, 0, r);
      if (slowest.length > ROUTE_SLOWEST_KEPT) slowest.pop();
    }
  }

  /** The window's deltas and examples; the table starts a new window empty. */
  drain(service: ServiceContext): { deltas: RouteDelta[]; examples: RouteExample[] } {
    const deltas: RouteDelta[] = [];
    const examples: RouteExample[] = [];
    const windowEnd = new Date().toISOString();
    for (const entry of this.entries.values()) {
      deltas.push({
        service,
        method: entry.method,
        route: entry.route,
        windowStart: new Date(entry.windowStartMs).toISOString(),
        windowEnd,
        count: entry.count,
        statusCounts: Object.fromEntries(
          [...entry.statusCounts].map(([status, n]) => [String(status), n]),
        ),
        latency: {
          buckets: Object.fromEntries([...entry.buckets].map(([b, n]) => [String(b), n])),
          sumMs: entry.sumMs,
          maxMs: entry.maxMs,
        },
      });
      // Each request at most once, in the first role that applies: slowest, then first, then last.
      const picked = new Set<RequestRecord>();
      const pick = (record: RequestRecord | undefined, kept: RouteKept) => {
        if (record === undefined || picked.has(record)) return;
        picked.add(record);
        examples.push({ record, kept });
      };
      for (const record of entry.slowest) pick(record, "slowest");
      pick(entry.first, "first");
      pick(entry.last, "last");
    }
    this.entries.clear();
    return { deltas, examples };
  }
}

/** The level a request's log line is written at: 5xx error, 4xx warn, anything else info. */
export function statusToLevel(status: number): LogLevel {
  if (status >= 500) return "error";
  if (status >= 400) return "warn";
  return "info";
}

/**
 * A request's access-log line — the same message and fields whether it is written as the request
 * finishes or picked as an example when the window ends, so the two read alike in the Logs view.
 * `kept` says why a grouped request's line was kept; per-line request logs have none.
 */
export function requestLogLine(
  r: Pick<RequestRecord, "method" | "route" | "path" | "status" | "durationMs" | "requestId">,
  kept?: RouteKept,
): { level: LogLevel; message: string; fields: Record<string, unknown> } {
  const fields: Record<string, unknown> = {
    method: r.method,
    path: r.path,
    status: r.status,
    durationMs: r.durationMs,
  };
  if (r.route !== UNMATCHED_ROUTE) fields.route = r.route;
  if (r.requestId !== undefined) fields.requestId = r.requestId;
  if (kept !== undefined) fields.kept = kept;
  return {
    level: statusToLevel(r.status),
    message: `${r.method} ${r.path} ${r.status} ${r.durationMs}ms`,
    fields,
  };
}
