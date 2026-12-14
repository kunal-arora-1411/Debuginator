/**
 * A byte-capped queue standing in for the hot path's ring buffer (ingest-pipeline.md §3.1's
 * "every buffer capped in BYTES, not items" rule, and §3.3's capture primitive).
 *
 * Implementation note: this is an array-backed FIFO with a tracked byte budget, not a literal
 * pre-allocated circular slot array. That's a deliberate v1 simplification — the CONTRACT under
 * test (fixed byte cap, O(1)-ish claim, drop-and-count on overflow, FIFO drain, no unbounded
 * growth) is what the architecture actually depends on; true zero-allocation slot reuse is a
 * later optimization, not a correctness requirement at pilot scale.
 */
export class RingBuffer<T> {
  // A taken slot is cleared (undefined) so the item it held can be collected before compaction.
  private items: Array<{ item: T; bytes: number } | undefined> = [];
  /** Index of the oldest item not yet taken; everything before it has been handed out. */
  private head = 0;
  private used = 0;

  constructor(public readonly capacityBytes: number) {
    if (capacityBytes <= 0) {
      throw new Error("RingBuffer capacityBytes must be positive");
    }
  }

  get usedBytes(): number {
    return this.used;
  }

  get length(): number {
    return this.items.length - this.head;
  }

  /**
   * Attempts to claim space for `item`. Returns false (never throws, never blocks) if the item
   * would exceed the buffer's remaining or total capacity — the caller is responsible for
   * counting the drop (packages/sdk-node/src/capture.ts increments `dropped_buffer_full`).
   */
  claim(item: T, approxBytes: number): boolean {
    if (approxBytes <= 0 || approxBytes > this.capacityBytes) {
      return false;
    }
    if (this.used + approxBytes > this.capacityBytes) {
      return false;
    }
    this.items.push({ item, bytes: approxBytes });
    this.used += approxBytes;
    return true;
  }

  /** Drains every claimed item in FIFO (insertion) order and resets the buffer to empty. */
  drain(): T[] {
    const drained: T[] = [];
    for (let i = this.head; i < this.items.length; i++) drained.push(this.items[i]!.item);
    this.items = [];
    this.head = 0;
    this.used = 0;
    return drained;
  }

  /**
   * Takes up to `max` of the oldest items, in FIFO order, and frees their bytes — so the SDK can
   * fold a backlog a slice at a time instead of all at once. O(taken), amortized.
   */
  take(max: number): T[] {
    return this.takeWhile(max, Infinity);
  }

  /**
   * Takes the oldest items whose claimed bytes add up to at most `maxBytes` — always at least one
   * item if any are held, so an item bigger than `maxBytes` is still handed out, alone.
   */
  takeBytes(maxBytes: number): T[] {
    return this.takeWhile(Infinity, maxBytes);
  }

  private takeWhile(maxItems: number, maxBytes: number): T[] {
    let end = this.head;
    let bytes = 0;
    const limit = Math.min(this.items.length, this.head + Math.max(0, maxItems));
    while (end < limit) {
      const next = this.items[end]!.bytes;
      if (end > this.head && bytes + next > maxBytes) break;
      bytes += next;
      end++;
    }
    const taken: T[] = [];
    for (let i = this.head; i < end; i++) {
      const slot = this.items[i]!;
      taken.push(slot.item);
      this.used -= slot.bytes;
      this.items[i] = undefined;
    }
    this.head = end;
    if (this.head === this.items.length) {
      this.items = [];
      this.head = 0;
    } else if (this.head > 1024 && this.head * 2 > this.items.length) {
      // Compact once the taken prefix is the larger part, so the array never grows without bound.
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
    return taken;
  }
}
