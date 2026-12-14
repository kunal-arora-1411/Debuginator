import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { platform } from "node:process";
import { afterEach, describe, expect, it } from "vitest";
import { isAgentSocketAvailable, UdsTransport } from "../../src/transport/uds-transport.js";

function freshSocketPath(): string {
  const id = `bugbuster-sdk-test-${process.pid}-${Math.random().toString(36).slice(2)}`;
  return platform === "win32" ? `\\\\.\\pipe\\${id}` : join(tmpdir(), `${id}.sock`);
}

let server: Server | undefined;
/** Server-side ends of every connection, so a connection the SDK keeps open cannot hold close(). */
const serverSockets: Socket[] = [];

afterEach(async () => {
  for (const socket of serverSockets.splice(0)) socket.destroy();
  if (server) await new Promise<void>((resolve) => server?.close(() => resolve()));
  server = undefined;
});

describe("UdsTransport", () => {
  it("delivers a valid batch's exact bytes to a real local Agent-like listener", async () => {
    const socketPath = freshSocketPath();
    const received: Buffer[] = [];
    server = createServer((socket) => {
      const chunks: Buffer[] = [];
      socket.on("data", (c: Buffer) => chunks.push(c));
      socket.on("end", () => received.push(Buffer.concat(chunks)));
    });
    await new Promise<void>((resolve) => server?.listen(socketPath, resolve));

    // This listener is an older Agent (protocol 1): it reads each connection to its end and never
    // answers. The SDK's hello gets no reply, so it sends the batch on a connection of its own.
    const transport = new UdsTransport({ socketPath, helloTimeoutMs: 100 });
    const result = await transport.send(Buffer.from("hello agent"));

    expect(result).toBeUndefined(); // an older Agent sends no instructions back
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(received.map(String)).toContain("hello agent");
    // The only other thing it saw is the hello, which an older Agent ignores as an unknown item.
    for (const body of received.map(String).filter((b) => b !== "hello agent")) {
      expect(JSON.parse(body.trim()).type).toBe("hello");
    }
  });

  it("rejects when no Agent is listening at the configured path", async () => {
    const transport = new UdsTransport({ socketPath: freshSocketPath() }); // nothing listens here
    await expect(transport.send(Buffer.from("x"))).rejects.toBeTruthy();
  });
});

describe("isAgentSocketAvailable", () => {
  it("returns false for a POSIX socket path that does not exist", () => {
    if (platform === "win32") return; // named pipes aren't filesystem-visible; skip on Windows
    expect(isAgentSocketAvailable(freshSocketPath())).toBe(false);
  });
});

describe("UdsTransport with a current Agent (one kept connection)", () => {
  /** A stand-in for a current Agent: answers the hello, records every line, can send lines back. */
  async function currentAgent() {
    const socketPath = freshSocketPath();
    const lines: string[] = [];
    const connections: Socket[] = [];
    server = createServer((socket) => {
      connections.push(socket);
      serverSockets.push(socket);
      socket.setEncoding("utf8");
      let partial = "";
      socket.on("data", (chunk: string) => {
        const parts = (partial + chunk).split("\n");
        partial = parts.pop() ?? "";
        for (const line of parts) {
          if (JSON.parse(line).type === "hello") {
            socket.write(`${JSON.stringify({ type: "hello", payload: { protocol: 2 } })}\n`);
          } else lines.push(line);
        }
      });
      socket.on("error", () => {});
    });
    await new Promise<void>((resolve) => server?.listen(socketPath, resolve));
    return { socketPath, lines, connections };
  }
  const item = (n: number) => Buffer.from(`${JSON.stringify({ type: "log", n })}\n`);
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
  };

  it("writes every batch on one connection, in order", async () => {
    const agent = await currentAgent();
    const transport = new UdsTransport({ socketPath: agent.socketPath });
    for (let n = 0; n < 5; n++) await transport.send(item(n));
    await until(() => agent.lines.length === 5);
    expect(agent.lines.map((l) => JSON.parse(l).n)).toEqual([0, 1, 2, 3, 4]);
    expect(agent.connections).toHaveLength(1);
  });

  it("hands back the instructions the Agent sends, once", async () => {
    const agent = await currentAgent();
    const transport = new UdsTransport({ socketPath: agent.socketPath });
    expect(await transport.send(item(0))).toBeUndefined();
    const directives = {
      sample: { error: 1, log: 0.25, span: 1 },
      suppressFingerprints: ["fp_0123456789abcdef"],
      configVersion: 3,
    };
    agent.connections[0]!.write(`${JSON.stringify({ type: "directives", payload: directives })}\n`);
    await new Promise((r) => setTimeout(r, 50));
    expect(await transport.send(item(1))).toEqual(directives);
    expect(await transport.send(item(2))).toBeUndefined(); // nothing new since
  });

  it("reconnects after the Agent drops the connection", async () => {
    const agent = await currentAgent();
    const transport = new UdsTransport({ socketPath: agent.socketPath });
    await transport.send(item(0));
    agent.connections[0]!.destroy();
    await new Promise((r) => setTimeout(r, 50));
    await transport.send(item(1)).catch(() => transport.send(item(1))); // at most one lost write
    await until(() => agent.lines.some((l) => JSON.parse(l).n === 1));
    expect(agent.connections).toHaveLength(2);
    expect(agent.lines.map((l) => JSON.parse(l).n)).toContain(1);
  });

  // Unix sockets only: a Windows named pipe has no half-close, so ending the SDK's side closes the
  // pipe at once and there is nothing for close() to wait for.
  it.skipIf(platform === "win32")(
    "close() resolves only once the Agent has read everything sent before it",
    async () => {
      const agent = await currentAgent();
      const transport = new UdsTransport({ socketPath: agent.socketPath });
      await transport.send(item(0)); // opens the connection and says hello
      // A busy Agent: what is written next sits unread in the socket until it catches up.
      agent.connections[0]!.pause();
      setTimeout(() => agent.connections[0]!.resume(), 100);
      for (let n = 1; n < 20; n++) await transport.send(item(n));

      await transport.close();
      // No waiting here: once close() has resolved, the Agent must already have every line.
      expect(agent.lines.map((l) => JSON.parse(l).n)).toEqual([...Array(20).keys()]);
    },
  );

  it.skipIf(platform === "win32")(
    "close() stops waiting after its time limit if the Agent never closes its side",
    async () => {
      const socketPath = freshSocketPath();
      // allowHalfOpen: the Agent stand-in never ends its side when the SDK ends its own.
      server = createServer({ allowHalfOpen: true }, (socket) => {
        serverSockets.push(socket);
        socket.once("data", () => {
          socket.write(`${JSON.stringify({ type: "hello", payload: { protocol: 2 } })}\n`);
        });
        socket.on("error", () => {});
      });
      await new Promise<void>((resolve) => server?.listen(socketPath, resolve));
      const transport = new UdsTransport({ socketPath });
      await transport.send(item(0));

      const started = Date.now();
      await transport.close(150);
      expect(Date.now() - started).toBeGreaterThanOrEqual(100);
      expect(Date.now() - started).toBeLessThan(2_000);
    },
  );

  it("gives up on a batch the Agent does not take in time, instead of waiting forever", async () => {
    const socketPath = freshSocketPath();
    server = createServer((socket) => {
      serverSockets.push(socket);
      socket.once("data", () => {
        socket.write(`${JSON.stringify({ type: "hello", payload: { protocol: 2 } })}\n`);
        socket.pause(); // a stalled Agent: reads nothing more
      });
      socket.on("error", () => {});
    });
    await new Promise<void>((resolve) => server?.listen(socketPath, resolve));
    const transport = new UdsTransport({ socketPath, writeTimeoutMs: 200 });
    await expect(transport.send(Buffer.alloc(64 * 1024 * 1024, 120))).rejects.toBeTruthy();
  });
});
