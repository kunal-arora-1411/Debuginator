import { describe, expect, it } from "vitest";
import { RingBuffer } from "../../src/ring-buffer.js";

describe("RingBuffer", () => {
  it("claim() on an empty buffer succeeds", () => {
    const ring = new RingBuffer<string>(1024);
    expect(ring.claim("a", 10)).toBe(true);
  });

  it("claim() repeated past byte capacity returns false without throwing or blocking", () => {
    const ring = new RingBuffer<string>(100);
    let accepted = 0;
    for (let i = 0; i < 50; i++) {
      if (ring.claim(`item-${i}`, 10)) accepted++;
    }
    expect(accepted).toBe(10); // exactly capacity/itemSize fit
    expect(ring.claim("overflow", 10)).toBe(false);
  });

  it("rejects a single valid item larger than remaining capacity, counted by the caller as dropped_buffer_full", () => {
    const ring = new RingBuffer<string>(100);
    ring.claim("small", 90);
    expect(ring.claim("too-big-for-remainder", 20)).toBe(false);
    expect(ring.usedBytes).toBe(90); // rejected claim must not partially consume capacity
  });

  it("rejects an item larger than the buffer's total capacity outright", () => {
    const ring = new RingBuffer<string>(50);
    expect(ring.claim("huge", 1000)).toBe(false);
  });

  it("drain() returns items in FIFO insertion order and empties the buffer", () => {
    const ring = new RingBuffer<string>(1000);
    ring.claim("first", 10);
    ring.claim("second", 10);
    ring.claim("third", 10);
    expect(ring.drain()).toEqual(["first", "second", "third"]);
    expect(ring.usedBytes).toBe(0);
    expect(ring.length).toBe(0);
  });

  it("take() hands out the oldest items in order and frees their bytes", () => {
    const ring = new RingBuffer<number>(1000);
    for (let i = 0; i < 10; i++) ring.claim(i, 10);
    expect(ring.take(3)).toEqual([0, 1, 2]);
    expect(ring.length).toBe(7);
    expect(ring.usedBytes).toBe(70);
    expect(ring.take(100)).toEqual([3, 4, 5, 6, 7, 8, 9]);
    expect(ring.length).toBe(0);
    expect(ring.usedBytes).toBe(0);
    expect(ring.take(5)).toEqual([]);
  });

  it("take() frees room for new claims, and drain() returns only what was not taken", () => {
    const ring = new RingBuffer<string>(30);
    ring.claim("a", 10);
    ring.claim("b", 10);
    ring.claim("c", 10);
    expect(ring.claim("d", 10)).toBe(false);
    ring.take(1);
    expect(ring.claim("d", 10)).toBe(true);
    expect(ring.drain()).toEqual(["b", "c", "d"]);
  });

  it("keeps FIFO order across many interleaved claims and takes (compaction included)", () => {
    const ring = new RingBuffer<number>(1_000_000);
    const out: number[] = [];
    let next = 0;
    for (let round = 0; round < 50; round++) {
      for (let i = 0; i < 300; i++) ring.claim(next++, 1);
      out.push(...ring.take(250));
    }
    out.push(...ring.drain());
    expect(out).toEqual(Array.from({ length: next }, (_, i) => i));
  });
});
