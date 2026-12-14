import { describe, expect, it } from "vitest";
import { latencyBucket, type RouteDelta } from "@bugbusterhq/types";
import { toRouteIncrements } from "../../src/db/collections/routes.js";
import { parseRouteQuery, parseRouteSeriesQuery } from "../../src/build-server.js";

const NOW = new Date("2026-11-12T10:30:45.000Z");

function delta(partial: Partial<RouteDelta> = {}): RouteDelta {
  return {
    service: { name: "orders-api", version: "1.0.0", environment: "production" },
    method: "GET",
    route: "/orders/:id",
    windowStart: "2026-11-12T10:30:05.000Z",
    windowEnd: "2026-11-12T10:30:10.000Z",
    count: 2,
    statusCounts: { "200": 2 },
    latency: { buckets: { [String(latencyBucket(10))]: 2 }, sumMs: 20, maxMs: 11 },
    ...partial,
  };
}

describe("toRouteIncrements", () => {
  it("adds deltas of the same route and minute into one increment, keeping the larger max", () => {
    const { increments, rejected } = toRouteIncrements(
      [
        delta(),
        delta({
          windowStart: "2026-11-12T10:30:50.000Z",
          count: 1,
          statusCounts: { "503": 1 },
          latency: { buckets: { "20": 1 }, sumMs: 30, maxMs: 30 },
        }),
      ],
      NOW,
    );
    expect(rejected).toBe(0);
    expect(increments).toHaveLength(1);
    const [only] = increments;
    expect(only!.key.minute.toISOString()).toBe("2026-11-12T10:30:00.000Z");
    expect(only!.inc).toEqual({
      count: 3,
      "latency.sumMs": 50,
      "statusCounts.200": 2,
      "statusCounts.503": 1,
      [`latency.buckets.${latencyBucket(10)}`]: 2,
      "latency.buckets.20": 1,
    });
    expect(only!.maxMs).toBe(30);
  });

  it("keeps different minutes, services, environments and methods apart", () => {
    const { increments } = toRouteIncrements(
      [
        delta(),
        delta({ windowStart: "2026-11-12T10:31:00.000Z" }),
        delta({ service: { name: "billing", version: "1", environment: "production" } }),
        delta({ service: { name: "orders-api", version: "1", environment: "staging" } }),
        delta({ method: "POST" }),
      ],
      NOW,
    );
    expect(increments).toHaveLength(5);
  });

  it("rejects a delta whose status codes or buckets cannot be field names", () => {
    const { increments, rejected } = toRouteIncrements(
      [
        delta({ statusCounts: { $where: 1 } }),
        delta({ statusCounts: { "2.0": 1 } }),
        delta({ latency: { buckets: { "1e9": 1 }, sumMs: 1, maxMs: 1 } }),
        delta({ latency: { buckets: { "-99": 1 }, sumMs: 1, maxMs: 1 } }),
        delta(),
      ],
      NOW,
    );
    expect(rejected).toBe(4);
    expect(increments).toHaveLength(1);
  });

  it("files a delta from a clock far in the future under the server's minute", () => {
    const { increments } = toRouteIncrements(
      [delta({ windowStart: "2030-01-01T00:00:00.000Z" })],
      NOW,
    );
    expect(increments[0]!.key.minute.toISOString()).toBe("2026-11-12T10:30:00.000Z");
  });

  it("bounds the route and method it stores", () => {
    const { increments } = toRouteIncrements(
      [delta({ route: "/" + "a".repeat(2000), method: "X".repeat(100) })],
      NOW,
    );
    expect(increments[0]!.key.route).toHaveLength(512);
    expect(increments[0]!.key.method).toHaveLength(16);
  });
});

describe("parseRouteQuery / parseRouteSeriesQuery", () => {
  it("accepts the same filters as /logs and caps the limit", () => {
    const parsed = parseRouteQuery({
      service: "orders-api",
      environment: "production",
      from: "2026-11-12T10:00:00Z",
      to: "2026-11-12T11:00:00Z",
      limit: "5000",
    });
    expect(parsed).toEqual({
      query: {
        service: "orders-api",
        environment: "production",
        from: new Date("2026-11-12T10:00:00Z"),
        to: new Date("2026-11-12T11:00:00Z"),
        limit: 1000,
      },
    });
    expect(parseRouteQuery({})).toMatchObject({ query: { limit: 100 } });
  });

  it("refuses a malformed or inverted range", () => {
    expect(parseRouteQuery({ from: "yesterday" })).toEqual({ error: "invalid from" });
    expect(parseRouteQuery({ from: "2026-11-12T11:00:00Z", to: "2026-11-12T10:00:00Z" })).toEqual({
      error: "from must not be after to",
    });
  });

  it("a series names one route completely", () => {
    expect(parseRouteSeriesQuery({ service: "a", environment: "b", method: "GET" })).toEqual({
      error: "route is required",
    });
    expect(
      parseRouteSeriesQuery({ service: "a", environment: "b", method: "GET", route: "/x" }),
    ).toEqual({ query: { service: "a", environment: "b", method: "GET", route: "/x" } });
  });
});
