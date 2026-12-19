import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { platform } from "node:process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { zstdDecompressSync } from "node:zlib";
import { decodeEnvelopeItems, encodeEnvelope, SUPPRESSION_WINDOW_MS } from "@bugbusterhq/types";
import type { Envelope } from "@bugbusterhq/types";
import { UdsServer } from "../../src/uds-server.js";
import { AgentHttpClient } from "../../src/http-client.js";

// Windows has no filesystem-path AF_UNIX convention the way POSIX does; named pipes are the
// portable equivalent Node exposes identically through the same `net` API.
function freshSocketPath(): string {
  const id = `bugbuster-test-${process.pid}-${Math.random().toString(36).slice(2)}`;
  return platform === "win32" ? `\\\\.\\pipe\\${id}` : join(tmpdir(), `${id}.sock`);
}

function foldEnvelope(fingerprint: string, count: number, userIds: string[]): Envelope {
  return {
    sentAt: new Date().toISOString(),
    sdkVersion: "0.0.0",
    items: [
      {
        type: "fold",
        priority: 3,
        payload: {
          fingerprint,
          windowStart: new Date(0).toISOString(),
          windowEnd: new Date().toISOString(),
          count,
          userIds,
          endpointCounts: {},
          durationSamplesMs: [],
          exemplars: [],
        },
      },
    ],
  };
}

let httpServer: Server;
let httpPort: number;
let receivedBodies: Buffer[];
/** How long the backend takes to answer; Infinity: it never does. */
let respondAfterMs: number;

beforeEach(async () => {
  receivedBodies = [];
  respondAfterMs = 0;
  httpServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (respondAfterMs === Infinity) return;
      setTimeout(() => {
        receivedBodies.push(Buffer.concat(chunks));
        res.writeHead(202).end();
      }, respondAfterMs);
    });
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  httpPort = (httpServer.address() as { port: number }).port;
});

afterEach(async () => {
  httpServer.closeAllConnections();
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

describe("UdsServer — cross-process fold merge (the Agent's reason to exist)", () => {
  it("merges two SDK clients reporting the same fingerprint into one combined record forwarded to the backend", async () => {
    const socketPath = freshSocketPath();
    const httpClient = new AgentHttpClient({
      url: `http://127.0.0.1:${httpPort}/ingest`,
      apiKey: "test-key",
    });
    const server = new UdsServer({ socketPath, httpClient, flushIntervalMs: 60_000 });
    await server.start();

    try {
      // Two "services" on the same host, each with their own SDK connection.
      await sendOverUds(socketPath, foldEnvelope("fp_shared", 40, ["u1", "u2"]));
      await sendOverUds(socketPath, foldEnvelope("fp_shared", 60, ["u2", "u3"]));

      await server.flush();

      expect(receivedBodies).toHaveLength(1); // exactly one outbound request, not two
      // The zstd-compressed body isn't decoded here — we only need to confirm the Agent
      // attempted exactly one send for the merged window, which the higher-level
      // merge-fold-deltas unit tests already prove combines the counts correctly.
      expect(receivedBodies[0]?.length).toBeGreaterThan(0);
    } finally {
      await server.stop();
    }
  });
});

describe("UdsServer — stop() loses nothing it holds", () => {
  const agent = (extra: Partial<ConstructorParameters<typeof UdsServer>[0]> = {}) =>
    new UdsServer({
      socketPath: freshSocketPath(),
      httpClient: new AgentHttpClient({ url: `http://127.0.0.1:${httpPort}/ingest`, apiKey: "k" }),
      flushIntervalMs: 60_000, // only stop() and explicit flushes send
      ...extra,
    });

  it("sends what it holds before stopping", async () => {
    const server = agent();
    await server.start();
    await sendOverUds(server.socketPath, foldEnvelope("fp_a", 3, []));
    await server.stop(); // no flush() first: before, this batch was lost
    expect(receivedBodies).toHaveLength(1);
  });

  it("waits for a flush that is still sending", async () => {
    respondAfterMs = 300;
    const server = agent();
    await server.start();
    await sendOverUds(server.socketPath, foldEnvelope("fp_a", 3, []));
    void server.flush(); // the periodic flush, mid-send when stop() is called
    await new Promise((resolve) => setTimeout(resolve, 50));
    await server.stop();
    expect(receivedBodies).toHaveLength(1);
  });

  it("returns within stopTimeoutMs when the backend never answers", async () => {
    respondAfterMs = Infinity;
    const server = agent({ stopTimeoutMs: 400 });
    await server.start();
    await sendOverUds(server.socketPath, foldEnvelope("fp_a", 3, []));
    const started = Date.now();
    await server.stop();
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("UdsServer — one kept connection per SDK (protocol 2)", () => {
  /** A stand-in for a current SDK: says hello, then writes batches without ending. */
  async function currentSdk(socketPath: string) {
    const socket = connect(socketPath);
    socket.setEncoding("utf8");
    const received: { type: string; payload: unknown }[] = [];
    let partial = "";
    socket.on("data", (chunk: string) => {
      const parts = (partial + chunk).split("\n");
      partial = parts.pop() ?? "";
      for (const line of parts) received.push(JSON.parse(line));
    });
    await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
    socket.write(`${JSON.stringify({ type: "hello", payload: { protocol: 2 } })}\n`);
    return { socket, received };
  }
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
  };
  const agent = (extra: Partial<ConstructorParameters<typeof UdsServer>[0]> = {}) =>
    new UdsServer({
      socketPath: freshSocketPath(),
      httpClient: new AgentHttpClient({ url: `http://127.0.0.1:${httpPort}/ingest`, apiKey: "k" }),
      flushIntervalMs: 60_000,
      ...extra,
    });

  it("answers the hello and reads batch after batch on the same connection", async () => {
    const server = agent();
    await server.start();
    try {
      const sdk = await currentSdk(server.socketPath);
      await until(() => sdk.received.length > 0);
      expect(sdk.received[0]).toEqual({ type: "hello", payload: { protocol: 2 } });
      for (const fp of ["fp_a", "fp_b"]) sdk.socket.write(encodeEnvelope(foldEnvelope(fp, 1, [])));
      await new Promise((r) => setTimeout(r, 50));
      await server.flush(); // the connection is still open: nothing waited for it to end
      expect(receivedBodies).toHaveLength(1);
      sdk.socket.destroy();
    } finally {
      await server.stop();
    }
  });

  it("passes the backend's instructions down, but not its pause", async () => {
    const directives = {
      sample: { error: 1, log: 0.5, span: 1 },
      suppress: ["fp_0123456789abcdef"],
    };
    httpServer.removeAllListeners("request");
    httpServer.on("request", (req, res) => {
      req.resume();
      req.on("end", () => {
        receivedBodies.push(Buffer.alloc(0));
        res.setHeader("X-BB-Sample-Directive", JSON.stringify(directives.sample));
        res.setHeader("X-BB-Suppress-Fingerprints", JSON.stringify(directives.suppress));
        res.setHeader("X-BB-Retry-After", "30");
        res.writeHead(202).end();
      });
    });
    const server = agent();
    await server.start();
    try {
      const sdk = await currentSdk(server.socketPath);
      sdk.socket.write(encodeEnvelope(foldEnvelope("fp_a", 1, [])));
      await new Promise((r) => setTimeout(r, 50));
      await server.flush();
      await until(() => sdk.received.some((l) => l.type === "directives"));
      const sent = sdk.received.find((l) => l.type === "directives")!.payload as Record<
        string,
        unknown
      >;
      expect(sent.sample).toEqual(directives.sample);
      expect(sent.suppressFingerprints).toEqual(directives.suppress);
      expect(sent.retryAfterSeconds).toBeUndefined(); // the pause is the Agent's to honor

      // A connection that arrives later is told at once, after its hello.
      const late = await currentSdk(server.socketPath);
      await until(() => late.received.some((l) => l.type === "directives"));
      expect(late.received.map((l) => l.type)).toEqual(["hello", "directives"]);
      sdk.socket.destroy();
      late.socket.destroy();
    } finally {
      await server.stop();
    }
  });

  it("fills each connection's service back into the lines that leave it out", async () => {
    const server = agent();
    await server.start();
    try {
      const line = (message: string, service?: object) =>
        `${JSON.stringify({
          type: "log",
          priority: 1,
          payload: {
            logId: `id-${message}`,
            timestamp: new Date().toISOString(),
            level: "info",
            message,
            ...(service ? { service } : {}),
          },
        })}\n`;
      const serviceItem = (name: string) =>
        `${JSON.stringify({ type: "service", priority: 9, payload: { name, version: "1", environment: "prod" } })}\n`;

      const orders = await currentSdk(server.socketPath);
      const billing = await currentSdk(server.socketPath);
      const stray = await currentSdk(server.socketPath);
      orders.socket.write(serviceItem("orders") + line("o1") + line("o2"));
      billing.socket.write(serviceItem("billing") + line("b1"));
      stray.socket.write(line("no service anywhere")); // nothing to take it from
      await new Promise((r) => setTimeout(r, 100));
      await server.flush();

      const items = decodeEnvelopeItems(zstdDecompressSync(receivedBodies[0]!));
      const serviceOf = Object.fromEntries(
        items
          .filter((i) => i.type === "log")
          .map((i) => [i.payload.message, i.payload.service?.name]),
      );
      expect(serviceOf).toEqual({ o1: "orders", o2: "orders", b1: "billing" });
      for (const sdk of [orders, billing, stray]) sdk.socket.destroy();
    } finally {
      await server.stop();
    }
  });

  it("stop() ends kept connections, and still sends what they wrote", async () => {
    const server = agent();
    await server.start();
    const sdk = await currentSdk(server.socketPath);
    sdk.socket.write(encodeEnvelope(foldEnvelope("fp_a", 1, [])));
    await new Promise((r) => setTimeout(r, 50));
    const closed = new Promise((resolve) => sdk.socket.once("close", resolve));
    await server.stop();
    await closed; // the SDK's connection was ended by the Agent, not left hanging
    expect(receivedBodies).toHaveLength(1);
  });
});

describe("UdsServer — suppressed fingerprints", () => {
  const SUPPRESSED = "fp_0123456789abcdef";
  const line = (item: object) => `${JSON.stringify(item)}\n`;
  const fold = (fingerprint: string, eventIds: string[]) =>
    line({
      type: "fold",
      priority: 3,
      payload: {
        fingerprint,
        windowStart: new Date(0).toISOString(),
        windowEnd: new Date().toISOString(),
        count: eventIds.length,
        userIds: [],
        endpointCounts: {},
        durationSamplesMs: [],
        exemplars: eventIds,
      },
    });
  const exemplar = (fingerprint: string, eventId: string) =>
    line({ type: "exemplar", priority: 2, payload: { eventId, fingerprint } });
  /** One error of each kind, as an SDK sends them: counts first, then examples. */
  const twoErrors = (suffix: string) =>
    fold(SUPPRESSED, [`ev_s${suffix}`]) +
    fold("fp_other", [`ev_o${suffix}`]) +
    exemplar(SUPPRESSED, `ev_s${suffix}`) +
    exemplar("fp_other", `ev_o${suffix}`);

  /** What the Agent forwarded in each request after the first, which brings the instructions. */
  const forwarded = () =>
    receivedBodies
      .slice(1)
      .map((body) => decodeEnvelopeItems(zstdDecompressSync(body)))
      .map((items) => ({
        folds: items.filter((i) => i.type === "fold").map((i) => i.payload.fingerprint),
        examples: items.filter((i) => i.type === "exemplar").map((i) => i.payload.eventId),
      }));

  let server: UdsServer;
  beforeEach(async () => {
    httpServer.removeAllListeners("request");
    httpServer.on("request", (req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        receivedBodies.push(Buffer.concat(chunks));
        res.setHeader("X-BB-Suppress-Fingerprints", JSON.stringify([SUPPRESSED]));
        res.writeHead(202).end();
      });
    });
    server = new UdsServer({
      socketPath: freshSocketPath(),
      httpClient: new AgentHttpClient({ url: `http://127.0.0.1:${httpPort}/ingest`, apiKey: "k" }),
      flushIntervalMs: 60_000,
    });
    await server.start();
    await sendLinesOverUds(server.socketPath, fold("fp_first", []));
    await server.flush(); // the backend answers with the fingerprint to suppress
  });
  afterEach(async () => {
    vi.useRealTimers();
    await server.stop();
  });

  it("drops the examples of a suppressed error, and keeps its count", async () => {
    await sendLinesOverUds(server.socketPath, twoErrors("1"));
    await server.flush();
    expect(forwarded()).toEqual([{ folds: [SUPPRESSED, "fp_other"], examples: ["ev_o1"] }]);
  });

  it("leaves an SDK that said hello to suppress for itself", async () => {
    const socket = connect(server.socketPath);
    await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
    socket.write(line({ type: "hello", payload: { protocol: 2 } }) + twoErrors("1"));
    await new Promise((r) => setTimeout(r, 50));
    await server.flush();
    expect(forwarded()).toEqual([
      { folds: [SUPPRESSED, "fp_other"], examples: ["ev_s1", "ev_o1"] },
    ]);
    socket.destroy();
  });

  it("tells SDKs that said hello again before their suppression runs out", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const socket = connect(server.socketPath);
    socket.setEncoding("utf8");
    let received = "";
    socket.on("data", (chunk: string) => (received += chunk));
    await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
    socket.write(line({ type: "hello", payload: { protocol: 2 } }));
    const directivesLines = () => received.split("\n").filter((l) => l.includes('"directives"'));
    const answer = async () => {
      socket.write(fold("fp_other", []));
      await new Promise((r) => setTimeout(r, 50));
      await server.flush();
      await new Promise((r) => setTimeout(r, 50));
    };

    await answer();
    expect(directivesLines()).toHaveLength(1); // with the hello: the backend has answered once
    await answer();
    expect(directivesLines()).toHaveLength(1); // unchanged, and the SDK's window is still long

    vi.setSystemTime(Date.now() + SUPPRESSION_WINDOW_MS / 2);
    await answer();
    expect(directivesLines()).toHaveLength(2); // halfway: told again
    socket.destroy();
  });

  it("sends examples again once the suppression has run out", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + SUPPRESSION_WINDOW_MS + 1);
    await sendLinesOverUds(server.socketPath, twoErrors("1"));
    await server.flush();
    expect(forwarded()[0]?.examples).toEqual(["ev_s1", "ev_o1"]);
  });
});

function sendLinesOverUds(socketPath: string, lines: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath, () => {
      socket.end(lines);
    });
    socket.on("close", () => resolve());
    socket.on("error", reject);
  });
}

function sendOverUds(socketPath: string, envelope: Envelope): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath, () => {
      socket.end(encodeEnvelope(envelope));
    });
    socket.on("close", () => resolve());
    socket.on("error", reject);
  });
}
