import type { RouteDelta } from "@bugbusterhq/types";

/**
 * Cross-process merge for grouped request logs, as mergeFoldDeltas is for errors: several apps
 * (or several processes of one app) on this host each count their own requests per route; the
 * Agent adds their counts for the same service, environment, method and route into one record
 * before the single hop to the backend. Everything in a RouteDelta adds exactly — counts, status
 * counts, histogram buckets, latency sums — so the merged record is as exact as the parts.
 */
export function mergeRouteDeltas(deltas: readonly RouteDelta[]): RouteDelta[] {
  const merged = new Map<string, RouteDelta>();
  for (const delta of deltas) {
    const key = JSON.stringify([
      delta.service.name,
      delta.service.environment,
      delta.service.version,
      delta.method,
      delta.route,
    ]);
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, {
        ...delta,
        statusCounts: { ...delta.statusCounts },
        latency: { ...delta.latency, buckets: { ...delta.latency.buckets } },
      });
      continue;
    }
    existing.count += delta.count;
    for (const [status, n] of Object.entries(delta.statusCounts)) {
      existing.statusCounts[status] = (existing.statusCounts[status] ?? 0) + n;
    }
    for (const [bucket, n] of Object.entries(delta.latency.buckets)) {
      existing.latency.buckets[bucket] = (existing.latency.buckets[bucket] ?? 0) + n;
    }
    existing.latency.sumMs += delta.latency.sumMs;
    existing.latency.maxMs = Math.max(existing.latency.maxMs, delta.latency.maxMs);
    if (delta.windowStart < existing.windowStart) existing.windowStart = delta.windowStart;
    if (delta.windowEnd > existing.windowEnd) existing.windowEnd = delta.windowEnd;
  }
  return [...merged.values()];
}
