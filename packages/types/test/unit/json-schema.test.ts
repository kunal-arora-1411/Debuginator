import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { JSON_SCHEMA_FILE, toJsonSchema } from "../../scripts/json-schema.js";
import { EnvelopeItemSchema } from "../../src/index.js";

const committed: unknown = JSON.parse(readFileSync(JSON_SCHEMA_FILE, "utf8"));

describe("the JSON Schema for SDKs in other languages", () => {
  it("is up to date (if not: `pnpm build && pnpm --filter @bugbusterhq/types schema`)", () => {
    expect(committed).toEqual(toJsonSchema(EnvelopeItemSchema));
  });

  it("only allows times the Zod schemas allow: UTC, ending in Z", () => {
    const times = findSchemas(committed, (schema) => schema.format === "date-time");
    expect(times.length).toBeGreaterThan(0);
    for (const time of times) expect(time.pattern).toBe("Z$");
  });
});

type Schema = Record<string, unknown>;

/** Every schema nested anywhere inside `value` that passes `test`. */
function findSchemas(value: unknown, test: (schema: Schema) => boolean): Schema[] {
  if (typeof value !== "object" || value === null) return [];
  const nested = Object.values(value).flatMap((child) => findSchemas(child, test));
  return test(value as Schema) ? [value as Schema, ...nested] : nested;
}
