import { z } from "zod";
import { DirectivesSchema } from "./headers.js";

/**
 * The SDK <-> Agent connection (ingest-pipeline.md §6). Both directions are newline-delimited
 * JSON, one item per line, so neither side needs batch boundaries: the SDK writes envelope items
 * (codec.ts) as it has them, the Agent writes control lines back.
 *
 * Protocol 1 (SDKs and Agents before this): one connection per batch — the SDK writes a batch and
 * closes, the Agent reads it at end-of-stream; nothing goes back.
 *
 * Protocol 2: the SDK opens with a `hello` line, and a protocol-2 Agent answers with its own. An
 * SDK that gets the answer keeps the connection open and writes batch after batch on it; one that
 * gets none in time is talking to a protocol-1 Agent (which reads the hello as an unknown item and
 * ignores it) and goes on with one connection per batch. The Agent writes to a connection only
 * after its hello: a protocol-1 SDK never reads from its socket, and a reply it never read would
 * keep its connection from ever closing. So every pairing works. Over a kept connection the Agent
 * passes the backend's instructions down as `directives` lines: which sampling rates to apply and
 * which fingerprints are suppressed.
 *
 * The backend's "pause sending" instruction (retryAfterSeconds) is never passed down: it is meant
 * for whoever sends to the backend, which is the Agent, and the Agent absorbs a pause itself (disk
 * spool, circuit breaker). Pausing every app on the host would only fill their buffers.
 */
export const AGENT_PROTOCOL = 2;

export const AgentControlLineSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), payload: z.object({ protocol: z.number().int() }) }),
  z.object({ type: z.literal("directives"), payload: DirectivesSchema }),
]);
export type AgentControlLine = z.infer<typeof AgentControlLineSchema>;

/** One control line, newline-terminated, as the Agent writes it. */
export function encodeControlLine(line: AgentControlLine): string {
  return `${JSON.stringify(line)}\n`;
}

/**
 * The longest single line either side accepts (chars). Far above any real item — a log line is
 * capped at 8 KB of message and 16 KB of fields — so only a broken or hostile peer reaches it,
 * and its connection is dropped rather than buffered without bound.
 */
export const MAX_PROTOCOL_LINE_CHARS = 16 * 1024 * 1024;
