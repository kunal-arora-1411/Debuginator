import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { computeFingerprint } from "../../src/worker/fingerprint.js";
import { redactString } from "../../src/worker/redact.js";

/** The rules every SDK shares, whatever its language. See sdks/contract/README.md. */
function readContract<T>(file: string): T[] {
  const url = new URL(`../../../../sdks/contract/${file}`, import.meta.url);
  return JSON.parse(readFileSync(url, "utf8")) as T[];
}

interface FingerprintCase {
  name: string;
  service: string;
  errorType: string;
  frames: { function: string; file: string; line: number; inApp: boolean }[];
  fingerprint: string;
}

describe("the SDK contract", () => {
  it.each(readContract<FingerprintCase>("fingerprints.json"))("fingerprint: $name", (c) => {
    const frames = c.frames.map((frame) => ({ ...frame, column: 1 }));
    expect(computeFingerprint({ service: c.service, errorType: c.errorType, frames })).toBe(
      c.fingerprint,
    );
  });

  it.each(readContract<{ input: string; redacted: string }>("redaction.json"))(
    "redaction: $input",
    (c) => {
      expect(redactString(c.input)).toBe(c.redacted);
    },
  );
});
