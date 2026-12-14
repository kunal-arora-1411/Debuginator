import { z } from "zod";
import { ServiceContextSchema } from "./event.js";

/**
 * Request logs, grouped (opt-in: `logRequests: { group: true }` in the SDK's Express
 * integration). Instead of a log line for every request, the SDK keeps, per route and per window,
 * a count, the status codes and a latency histogram, and sends full lines only for the requests
 * worth reading: every failed one (5xx, or one that reported an error), every slow one, and a few
 * examples per route (the first, the last and the slowest). It is what folding does for errors,
 * applied to the request log.
 *
 * A RouteDelta carries raw, mergeable ingredients — counts and histogram buckets, never
 * percentiles — so the Agent can add the deltas of every app on a host, and the backend can add
 * them across windows, and percentiles computed at the end are still right.
 */

/**
 * Latency histogram buckets, exponential: bucket `i` holds durations in (2^((i-1)/4), 2^(i/4)]
 * milliseconds — each about 19% wider than the last, so a percentile read from them is within
 * about 9% of the true value, at any scale from microseconds to minutes. Buckets add exactly when
 * merged. (The same idea as OpenTelemetry's exponential histogram at scale 2.)
 */
export const LATENCY_BUCKETS_PER_DOUBLING = 4;
/** Durations at or under ~0.01 ms all land in this bucket. */
export const MIN_LATENCY_BUCKET = -27;

/** The bucket a duration (ms) falls in. */
export function latencyBucket(ms: number): number {
  if (!(ms > 0)) return MIN_LATENCY_BUCKET;
  return Math.max(MIN_LATENCY_BUCKET, Math.ceil(Math.log2(ms) * LATENCY_BUCKETS_PER_DOUBLING));
}

/** A representative duration (ms) for a bucket: the geometric middle of its bounds. */
export function latencyBucketValueMs(bucket: number): number {
  return 2 ** ((bucket - 0.5) / LATENCY_BUCKETS_PER_DOUBLING);
}

/**
 * The `p`-th percentile (0 < p <= 1) of a histogram, in ms: the representative value of the
 * bucket holding it, never above `maxMs`. Undefined for an empty histogram.
 */
export function latencyPercentileMs(
  buckets: Readonly<Record<string, number>>,
  p: number,
  maxMs?: number,
): number | undefined {
  const entries = Object.entries(buckets)
    .map(([bucket, count]) => [Number(bucket), count] as const)
    .filter(([, count]) => count > 0)
    .sort((a, b) => a[0] - b[0]);
  const total = entries.reduce((sum, [, count]) => sum + count, 0);
  if (total === 0) return undefined;
  const rank = Math.max(1, Math.ceil(p * total));
  let seen = 0;
  for (const [bucket, count] of entries) {
    seen += count;
    if (seen >= rank) {
      const value = latencyBucketValueMs(bucket);
      return maxMs !== undefined ? Math.min(value, maxMs) : value;
    }
  }
  return undefined;
}

export const RouteLatencySchema = z.object({
  /** Request count per bucket (see latencyBucket), keyed by the bucket number as a string. */
  buckets: z.record(z.string(), z.number().int().positive()),
  sumMs: z.number().nonnegative(),
  maxMs: z.number().nonnegative(),
});
export type RouteLatency = z.infer<typeof RouteLatencySchema>;

export const RouteDeltaSchema = z.object({
  service: ServiceContextSchema,
  method: z.string().min(1),
  /**
   * The route template ("/orders/:id"), never the raw path: raw paths would make every order id
   * its own route. "<unmatched>" for requests no route matched; ROUTE_OVERFLOW past the per-window
   * cap on distinct routes.
   */
  route: z.string().min(1),
  windowStart: z.string().datetime(),
  windowEnd: z.string().datetime(),
  count: z.number().int().positive(),
  /** Requests per HTTP status code, keyed by the code as a string ("200", "404"). */
  statusCounts: z.record(z.string(), z.number().int().positive()),
  latency: RouteLatencySchema,
});
export type RouteDelta = z.infer<typeof RouteDeltaSchema>;

/** Routes tracked per process per window; past it, new routes are counted under ROUTE_OVERFLOW. */
export const MAX_ROUTES_PER_WINDOW = 1_000;
export const ROUTE_OVERFLOW = "<other>";
export const UNMATCHED_ROUTE = "<unmatched>";

/** A request at least this slow (ms) always keeps its full log line. */
export const DEFAULT_SLOW_REQUEST_MS = 1_000;
/** How many of each route's slowest requests keep their full lines, per window. */
export const ROUTE_SLOWEST_KEPT = 3;

/**
 * Why a grouped request's full line was kept, in its log line's `fields.kept`: it failed, it was
 * slow, or it is one of its route's examples for the window.
 */
export const RouteKeptSchema = z.enum(["error", "slow", "first", "last", "slowest"]);
export type RouteKept = z.infer<typeof RouteKeptSchema>;
