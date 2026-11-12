import { describe, expect, it } from "vitest";
import { zstdDecompressSync } from "node:zlib";
import { connect } from "node:net";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { platform } from "node:process";
import {
  decodeEnvelopeItems,
  encodeEnvelope,
  latencyPercentileMs,
  type RouteDelta,
} from "@bugbusterhq/types";
import { mergeRouteDeltas } from "../../src/merge-route-deltas.js";
import { UdsServer } from "../../src/uds-server.js";
import { AgentHttpClient } from "../../src/http-client.js";

function delta(overrides: Partial<RouteDelta> = {}): RouteDelta {
  return {
    service: { name: "orders-api", version: "1", environment: "production" },
    method: "GET",
    route: "/orders/:id",
    windowStart: "2026-11-12T10:00:00.000Z",
    windowEnd: "2026-11-12T10:00:05.000Z",
    count: 10,
    statusCounts: { "200": 9, "500": 1 },
    latency: { buckets: { "4": 9, "12": 1 }, sumMs: 30, maxMs: 7 },
    ...overrides,
  };
}

describe("mergeRouteDeltas — request counts from every app on the host, added", () => {
  it("adds counts, statuses, buckets and sums, keeps the max and the widest window", () => {
    const [merged, ...rest] = mergeRouteDeltas([
      delta(),
      delta({
        windowStart: "2026-11-12T09:59:58.000Z",
        windowEnd: "2026-11-12T10:00:06.000Z",
        count: 5,
        statusCounts: { "200": 4, "404": 1 },
        latency: { buckets: { "4": 3, "20": 2 }, sumMs: 50, maxMs: 30 },
      }),
    ]);
    expect(rest).toHaveLength(0);
    expect(merged).toMatchObject({
      count: 15,
      statusCounts: { "200": 13, "500": 1, "404": 1 },
      latency: { buckets: { "4": 12, "12": 1, "20": 2 }, sumMs: 80, maxMs: 30 },
      windowStart: "2026-11-12T09:59:58.000Z",
      windowEnd: "2026-11-12T10:00:06.000Z",
    });
    expect(latencyPercentileMs(merged!.latency.buckets, 0.99)).toBeGreaterThan(10);
  });

  it("keeps different routes, methods, services and environments apart", () => {
    const merged = mergeRouteDeltas([
      delta(),
      delta({ route: "/orders" }),
      delta({ method: "POST" }),
      delta({ service: { name: "billing", version: "1", environment: "production" } }),
      delta({ service: { name: "orders-api", version: "1", environment: "staging" } }),
    ]);
    expect(merged).toHaveLength(5);
  });

  it("does not change the deltas it was given", () => {
    const a = delta();
    mergeRouteDeltas([a, delta()]);
    expect(a.count).toBe(10);
    expect(a.latency.buckets["4"]).toBe(9);
  });
});

describe("UdsServer forwards grouped request logs", () => {
  it("merges route items from two SDK connections into one record for the backend", async () => {
    const bodies: Buffer[] = [];
    const http: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        bodies.push(Buffer.concat(chunks));
        res.writeHead(202).end();
      });
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const id = `bugbuster-routes-${process.pid}-${Math.random().toString(36).slice(2)}`;
    const socketPath = platform === "win32" ? `\\\\.\\pipe\\${id}` : join(tmpdir(), `${id}.sock`);
    const server = new UdsServer({
      socketPath,
      httpClient: new AgentHttpClient({
        url: `http://127.0.0.1:${(http.address() as { port: number }).port}/ingest`,
        apiKey: "k",
      }),
      flushIntervalMs: 60_000,
    });
    await server.start();
    try {
      for (const count of [10, 5]) {
        const payload = encodeEnvelope({
          sentAt: new Date().toISOString(),
          sdkVersion: "0",
          items: [{ type: "route", priority: 3, payload: delta({ count }) }],
        });
        await new Promise<void>((resolve, reject) => {
          const socket = connect(socketPath, () => socket.end(payload));
          socket.on("close", () => resolve());
          socket.on("error", reject);
        });
      }
      await server.flush();
      const items = decodeEnvelopeItems(zstdDecompressSync(bodies[0]!));
      const routes = items.filter((i) => i.type === "route");
      expect(routes).toHaveLength(1);
      expect((routes[0]!.payload as RouteDelta).count).toBe(15);
    } finally {
      await server.stop();
      http.closeAllConnections(); // the Agent's keep-alive connection would hold close() open
      await new Promise<void>((resolve) => http.close(() => resolve()));
    }
  });
});
