import { connect, type Socket } from "node:net";
import { existsSync } from "node:fs";
import {
  AGENT_PROTOCOL,
  AgentControlLineSchema,
  MAX_PROTOCOL_LINE_CHARS,
  type Directives,
} from "@bugbusterhq/types";
import type { Transport } from "./transport.js";
import { TransportError } from "./transport.js";

/**
 * The required v1 backend path (ingest-pipeline.md §6): write to the Agent's Unix domain socket
 * (or Windows named pipe — Node's `net` module exposes both through the same API). No TLS, no
 * compression, no retries, no circuit breaker — all of that is the Agent's job.
 *
 * One connection, kept open (agent-protocol.ts, protocol 2): the SDK says hello, and once the
 * Agent answers, every batch is written on the same connection — no connect per batch — and the
 * Agent passes the backend's sampling and suppression instructions back on it. `send()` returns
 * the newest instructions received since the previous send, so they are applied as they are in
 * direct mode. An Agent that does not answer the hello in time is an older one (protocol 1): the
 * SDK then writes each batch on a connection of its own and closes it, as it always did.
 */
export interface UdsTransportOptions {
  socketPath: string;
  /** How long to wait for the Agent's hello before treating it as an older Agent (default 1 s). */
  helloTimeoutMs?: number;
  /** How long a batch may take to be accepted before the connection is dropped (default 10 s). */
  writeTimeoutMs?: number;
}

/**
 * KNOWN v1 GAP, Windows-specific: named pipes aren't regular filesystem entries `existsSync` can
 * see, so any `\\.\pipe\...`-shaped path is unconditionally reported available — there is no
 * synchronous way to actually probe a Windows pipe (a real check needs an async connect attempt,
 * and `init()` is deliberately synchronous). Two consequences: (1) `init()` always picks
 * UdsTransport on Windows once a pipe-shaped path is configured, even if nothing is listening yet
 * at startup; (2) if a Windows Agent that WAS running crashes mid-process, this function still
 * reports it available on every subsequent flush — the SDK keeps selecting UdsTransport, whose
 * sends then fail and get silently dropped (§3.4/§7.2's "never throw out of the flush loop"),
 * rather than ever falling back to HttpTransport. On POSIX this function is a correct, real check
 * (UDS paths genuinely are filesystem entries). Fixing the Windows case for real needs either an
 * async re-probe on a failure streak or making transport selection re-evaluated per-flush instead
 * of once at init() — not built speculatively here; flagged instead.
 */
export function isAgentSocketAvailable(socketPath: string): boolean {
  if (socketPath.startsWith("\\\\.\\pipe\\")) return true;
  return existsSync(socketPath);
}

export class UdsTransport implements Transport {
  private socket?: Socket;
  private opening?: Promise<Socket | undefined>;
  /** The Agent did not answer the hello: one connection per batch from now on. */
  private oneConnectionPerBatch = false;
  /** The newest instructions from the Agent not yet handed out by send(). */
  private directives?: Directives;
  private writesInFlight = 0;

  constructor(private readonly options: UdsTransportOptions) {}

  async send(payload: Buffer): Promise<Directives | undefined> {
    if (!this.oneConnectionPerBatch) {
      const socket = await this.open();
      if (socket) {
        await this.write(socket, payload);
        const directives = this.directives;
        this.directives = undefined;
        return directives;
      }
    }
    await sendOnOwnConnection(this.options.socketPath, payload);
    return undefined;
  }

  /** The kept connection, opened (and greeted) if there is none; undefined for an older Agent. */
  private open(): Promise<Socket | undefined> {
    if (this.socket && !this.socket.destroyed && this.socket.writable) {
      return Promise.resolve(this.socket);
    }
    this.opening ??= new Promise<Socket | undefined>((resolve, reject) => {
      const socket = connect(this.options.socketPath);
      socket.setEncoding("utf8");
      let settled = false;
      const settle = (result: Socket | undefined, error?: TransportError) => {
        if (settled) return;
        settled = true;
        clearTimeout(helloTimer);
        this.opening = undefined;
        if (error) reject(error);
        else resolve(result);
      };
      const helloTimer = setTimeout(() => {
        // No answer: an older Agent. It reads what this connection wrote (only the hello, which it
        // ignores) once the connection ends.
        this.oneConnectionPerBatch = true;
        socket.end();
        socket.unref();
        settle(undefined);
      }, this.options.helloTimeoutMs ?? 1_000);

      let partial = "";
      socket.on("data", (chunk: string) => {
        let start = 0;
        for (let nl = chunk.indexOf("\n"); nl !== -1; nl = chunk.indexOf("\n", start)) {
          const line = partial + chunk.slice(start, nl);
          partial = "";
          start = nl + 1;
          if (this.onLine(line)) {
            this.socket = socket;
            this.idle(socket);
            settle(socket);
          }
        }
        partial += chunk.slice(start);
        if (partial.length > MAX_PROTOCOL_LINE_CHARS) socket.destroy();
      });
      socket.on("connect", () => {
        socket.write(
          `${JSON.stringify({ type: "hello", payload: { protocol: AGENT_PROTOCOL } })}\n`,
        );
      });
      socket.on("error", (err) => settle(undefined, new TransportError(err.message, true)));
      socket.on("close", () => {
        if (this.socket === socket) this.socket = undefined;
        settle(undefined, new TransportError("agent closed the connection", true));
      });
    });
    return this.opening;
  }

  /** A current Agent (one that answered the hello) fills each line's service back in. */
  fillsInService(): boolean {
    return this.socket !== undefined && !this.oneConnectionPerBatch;
  }

  /**
   * Ends the kept connection, and resolves once the Agent has read everything written on it: the
   * Agent closes its side only after reading to the end, as with a protocol-1 connection. So a
   * `shutdown()` that resolves means the Agent has the batch, not just the operating system.
   * Gives up after `timeoutMs` (the data is still delivered; this only stops waiting for it).
   */
  close(timeoutMs = 2_000): Promise<void> {
    const socket = this.socket;
    this.socket = undefined;
    if (!socket || socket.destroyed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        socket.unref();
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      timer.unref(); // the socket holds the process open meanwhile, and lets go once it closes
      socket.once("close", done);
      socket.ref(); // an `await shutdown()` at the end of a script must still finish
      socket.end();
    });
  }

  /** Handles one line from the Agent. Returns true for its hello. */
  private onLine(line: string): boolean {
    let parsed;
    try {
      parsed = AgentControlLineSchema.safeParse(JSON.parse(line));
    } catch {
      return false; // never let a malformed line from the Agent throw
    }
    if (!parsed.success) return false;
    if (parsed.data.type === "directives") this.directives = parsed.data.payload;
    return parsed.data.type === "hello";
  }

  /**
   * Writes one batch. Resolves once the batch has been handed to the operating system; a batch the
   * Agent does not take within writeTimeoutMs drops the connection (the next send reconnects).
   * While a write is in flight the connection holds the process open — so an `await shutdown()`
   * finishes its send — and when idle it never does.
   */
  private write(socket: Socket, payload: Buffer): Promise<void> {
    this.writesInFlight++;
    socket.ref();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new TransportError("agent did not accept the batch in time", true));
      }, this.options.writeTimeoutMs ?? 10_000);
      socket.write(payload, (err) => {
        clearTimeout(timer);
        this.writesInFlight--;
        this.idle(socket);
        if (err) reject(new TransportError(err.message, true));
        else resolve();
      });
    });
  }

  private idle(socket: Socket): void {
    if (this.writesInFlight === 0) socket.unref();
  }
}

/** Protocol 1: one connection for one batch, closed once written. */
function sendOnOwnConnection(socketPath: string, payload: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    socket.on("connect", () => socket.end(payload));
    socket.on("close", (hadError) => {
      if (hadError) reject(new TransportError("agent connection closed with an error", true));
      else resolve();
    });
    socket.on("error", (err) => reject(new TransportError(err.message, true)));
  });
}
