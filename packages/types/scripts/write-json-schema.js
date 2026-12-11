/**
 * Writes the committed JSON Schema. test/unit/json-schema.test.ts fails when that copy is stale.
 *
 * Usage: pnpm --filter @bugbusterhq/types schema   (after `pnpm build`)
 */
import { writeFileSync } from "node:fs";
import { EnvelopeItemSchema } from "../dist/index.js";
import { JSON_SCHEMA_FILE, toJsonSchema } from "./json-schema.js";

writeFileSync(JSON_SCHEMA_FILE, JSON.stringify(toJsonSchema(EnvelopeItemSchema), null, 2) + "\n");
