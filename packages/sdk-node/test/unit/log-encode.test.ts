/**
 * The one-pass log line encoder must write exactly what the old path wrote — the envelope item
 * `encodeEnvelope` would produce for `buildLogEntry(raw)` — so the Agent and the backend see no
 * difference. And the shortcuts that make it cheap (the redaction pre-check, the per-key cache)
 * must never change what is redacted.
 */
import { describe, expect, it } from "vitest";
import type { ServiceContext } from "@bugbusterhq/types";
import { buildLogEntry, encodeLogLine, withService } from "../../src/worker/log.js";
import { priorityForLog } from "../../src/worker/serialize.js";
import { redactString } from "../../src/worker/redact.js";
import { REDACTED_VALUE, sanitizeFields } from "../../src/worker/sanitize-fields.js";
import type { RawCapture } from "../../src/raw-capture.js";

const SERVICE: ServiceContext = { name: "orders-api", version: "2.3.1", environment: "staging" };
const SERVICE_JSON = JSON.stringify(SERVICE);

/** What the old path wrote for `raw`, with the encoder's log id (ids are random per call). */
function oldLine(raw: RawCapture, logId: string): string {
  const entry = { ...buildLogEntry(raw, SERVICE), logId };
  const ordered = {
    logId: entry.logId,
    timestamp: entry.timestamp,
    level: entry.level,
    message: entry.message,
    ...(entry.fields !== undefined ? { fields: entry.fields } : {}),
    ...(entry.trace !== undefined ? { trace: entry.trace } : {}),
    service: entry.service,
  };
  return JSON.stringify({ type: "log", priority: priorityForLog(entry.level), payload: ordered });
}

function circular(): Record<string, unknown> {
  const a: Record<string, unknown> = { name: "a" };
  a.self = a;
  return a;
}

const CASES: [string, RawCapture][] = [
  ["a plain line", { kind: "log", level: "info", message: "order placed", timestampMs: 1 }],
  [
    "a request log with fields and trace",
    {
      kind: "log",
      level: "info",
      message: "GET /orders/42 200 1.3ms",
      fields: { method: "GET", path: "/orders/42", status: 200, durationMs: 1.3 },
      context: { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7" },
      timestampMs: 1731400000123,
    },
  ],
  ["every level", { kind: "log", level: "debug", message: "d", timestampMs: 5 } as RawCapture],
  ["warn", { kind: "log", level: "warn", message: "w", timestampMs: 5 }],
  ["error", { kind: "log", level: "error", message: "e", timestampMs: 5 }],
  ["no level (defaults to info)", { kind: "log", message: "x", timestampMs: 5 }],
  [
    "quotes, newlines, unicode and control characters in the message",
    { kind: "log", level: "info", message: 'say "hi"\n\tthen\u0001 ✓ 日本 😀', timestampMs: 9 },
  ],
  [
    "secrets in message and fields",
    {
      kind: "log",
      level: "warn",
      message: "login for jane@example.com with Bearer abc.def",
      fields: { password: "hunter2", note: "token xyz", card: "4111 1111 1111 1111", userId: 7 },
      timestampMs: 9,
    },
  ],
  [
    "awkward field values",
    {
      kind: "log",
      level: "info",
      message: "m",
      fields: {
        big: 10n,
        when: new Date(0),
        nan: Number.NaN,
        nested: { deep: { deeper: { deepest: { gone: 1 } } } },
        list: Array.from({ length: 60 }, (_, i) => i),
        loop: circular(),
        err: new Error("inner"),
        fn: () => 1,
        "a.b": 1,
        $set: 2,
      },
      timestampMs: 9,
    },
  ],
  [
    "fields with nothing to send",
    { kind: "log", level: "info", message: "m", fields: {}, timestampMs: 9 },
  ],
  [
    "a span-less context",
    {
      kind: "log",
      level: "info",
      message: "m",
      context: { traceId: "t" } as never,
      timestampMs: 9,
    },
  ],
];

describe("encodeLogLine", () => {
  it.each(CASES)("writes exactly the old path's line: %s", (_name, raw) => {
    const line = encodeLogLine(raw, SERVICE_JSON);
    const logId = (JSON.parse(line) as { payload: { logId: string } }).payload.logId;
    expect(line).toBe(oldLine(raw, logId));
  });

  it.each(CASES)("leaves service out, and withService puts it back exactly: %s", (_name, raw) => {
    const without = encodeLogLine(raw) + "\n";
    expect(JSON.parse(without).payload.service).toBeUndefined();
    const logId = (JSON.parse(without) as { payload: { logId: string } }).payload.logId;
    expect(withService(without, SERVICE_JSON)).toBe(oldLine(raw, logId) + "\n");
  });

  it("gives every line its own, increasing id", () => {
    const ids = Array.from({ length: 50 }, () => {
      const line = encodeLogLine({ kind: "log", message: "m", timestampMs: 1 }, SERVICE_JSON);
      return (JSON.parse(line) as { payload: { logId: string } }).payload.logId;
    });
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(50);
  });
});

describe("redactString's pre-check", () => {
  // The three patterns as redact.ts applies them, with no pre-check: the reference.
  const full = (s: string) =>
    s
      .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, "[redacted-email]")
      .replace(/\b(Bearer|token)\s+[A-Za-z0-9\-._~+/]+=*/gi, "[redacted-token]")
      .replace(/\b(?:\d[ -]*?){13,16}\b/g, "[redacted-number]");

  it("changes nothing: the same output as the three patterns, on 50,000 random strings", () => {
    const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJ0123456789 -_./@+:=";
    const seeds = [
      "a.b@example.com",
      "Bearer abc.def-123",
      "TOKEN  q",
      "4111 1111 1111 1111",
      "4111-1111-1111-1111",
      "1234567890123",
      "12 34 56 78 90 12 3",
      "user@@host",
    ];
    let seed = 7;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    for (let i = 0; i < 50_000; i++) {
      let s = Array.from(
        { length: Math.floor(rand() * 60) },
        () => alphabet[Math.floor(rand() * alphabet.length)],
      ).join("");
      if (i % 3 === 0) s += seeds[i % seeds.length];
      expect(redactString(s)).toBe(full(s));
    }
  });

  it("returns the very same string when nothing could match", () => {
    const s = "GET /orders/12345 200 1.3ms";
    expect(redactString(s)).toBe(s);
  });
});

describe("sanitizeFields' key cache", () => {
  it("keeps redacting secret-named keys however often they repeat, and after the cache refills", () => {
    for (let i = 0; i < 3; i++) {
      expect(sanitizeFields({ password: "x", path: "/a" })).toEqual({
        password: REDACTED_VALUE,
        path: "/a",
      });
    }
    for (let i = 0; i < 2_500; i++) sanitizeFields({ [`key${i}`]: 1 }); // more names than it holds
    expect(sanitizeFields({ apiKey: "x", "a.b": 1 })).toEqual({ apiKey: REDACTED_VALUE, a_b: 1 });
  });
});
