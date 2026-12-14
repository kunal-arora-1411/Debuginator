import type { BugBusterEvent } from "@bugbusterhq/types";
import { computeFingerprint } from "./fingerprint.js";
import { parseStack } from "./stack.js";

/** What one stack works out to: the fingerprint it groups under, and its top frame. */
export interface StackInfo {
  fingerprint: string;
  source: BugBusterEvent["source"];
}

/**
 * Remembers, per stack, the fingerprint and top frame worked out from it, so an error thrown from
 * the same place again costs a map lookup instead of a stack parse and a SHA-256. In a storm of
 * one repeated error, that is every occurrence after the first.
 *
 * The key is the error's type plus everything after the stack's first line — exactly the input
 * parseStack reads (it skips the first line), so two errors with the same key always get the same
 * fingerprint. The first line is left out because it carries the message, which usually differs
 * per occurrence (an order id, a user id) and never enters the fingerprint.
 *
 * Capped in bytes, like every buffer in the SDK (ingest-pipeline.md §3.1): past the cap the oldest
 * entries go first. A storm of more distinct stacks than fit simply misses the cache, which costs
 * what every error cost before the cache existed.
 */
export class StackCache {
  private entries = new Map<string, { info: StackInfo; bytes: number }>();
  private used = 0;

  constructor(
    private readonly service: string,
    readonly capacityBytes = DEFAULT_STACK_CACHE_BYTES,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  get usedBytes(): number {
    return this.used;
  }

  /** The fingerprint and top frame for an error of type `errorType` with this `stack`. */
  lookup(errorType: string, stack: string | undefined): StackInfo {
    const newline = stack === undefined ? -1 : stack.indexOf("\n");
    const key = newline === -1 ? `${errorType}\n` : `${errorType}\n${stack!.slice(newline + 1)}`;
    const hit = this.entries.get(key);
    if (hit !== undefined) return hit.info;

    const frames = parseStack(stack);
    const top = frames[0];
    const info: StackInfo = {
      fingerprint: computeFingerprint({ errorType, frames, service: this.service }),
      source: top
        ? { function: top.function, file: top.file, line: top.line }
        : { function: "<unknown>", file: "<unknown>", line: 0 },
    };

    // UTF-16: two bytes a character for the key, plus a flat allowance for the entry itself.
    const bytes = key.length * 2 + ENTRY_OVERHEAD_BYTES;
    if (bytes > this.capacityBytes) return info;
    this.entries.set(key, { info, bytes });
    this.used += bytes;
    for (const [oldKey, old] of this.entries) {
      if (this.used <= this.capacityBytes) break;
      this.entries.delete(oldKey);
      this.used -= old.bytes;
    }
    return info;
  }
}

/** Room for a few thousand typical stacks (1–2 KB each). */
export const DEFAULT_STACK_CACHE_BYTES = 4 * 1024 * 1024;
const ENTRY_OVERHEAD_BYTES = 200;
