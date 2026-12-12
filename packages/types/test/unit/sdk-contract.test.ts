import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { EnvelopeItemSchema } from "../../src/index.js";

/**
 * Samples of what the SDKs written in other languages send. The backend trusts errors without
 * validating them, so this is where a mismatch is caught. See sdks/contract/README.md.
 */
const contract = new URL("../../../../sdks/contract/", import.meta.url);

describe.each(readdirSync(contract).filter((file) => file.endsWith(".ndjson")))("%s", (file) => {
  const lines = readFileSync(new URL(file, contract), "utf8").split("\n").filter(Boolean);

  it("has a fold and an exemplar", () => {
    const types = lines.map((line) => (JSON.parse(line) as { type: string }).type);
    expect(types).toContain("fold");
    expect(types).toContain("exemplar");
  });

  it.each(lines)("matches the schema: %.80s", (line) => {
    const item: unknown = JSON.parse(line);
    // toEqual as well as parse: a misspelt optional field is silently left out, not rejected.
    expect(EnvelopeItemSchema.parse(item)).toEqual(item);
  });
});
