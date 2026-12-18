import { MAX_CAUSES_PER_DELTA, type BugBusterEvent, type FoldDelta } from "@bugbusterhq/types";

/**
 * The in-process fold table (ingest-pipeline.md §4). Groups occurrences by fingerprint within a
 * flush window and emits the RAW ingredients (`FoldDelta`) the backend needs to merge into the
 * persisted aggregate — not pre-computed percentiles or cardinality, which are only correct once
 * merged across every process that observed the fingerprint (§4.2's exact-for-v1 fields live in
 * @bugbusterhq/types `Issue`, not here).
 */

export interface FoldRecordInput {
  fingerprint: string;
  isNewFingerprint: boolean; // true only the first time this table has ever seen this fingerprint
  userId?: string;
  endpoint?: string;
  durationMs?: number;
  release?: string;
  /** The issue another service failed with earlier in this occurrence's request, if any. */
  causedBy?: string;
  /**
   * This occurrence's event, a candidate example. Pass a LazyEvent (see lazyEvent) to build it only
   * if the occurrence is kept: at most MAX_EXEMPLARS_PER_ISSUE per issue per window are, so in a
   * storm almost none of the per-occurrence work of building one (redaction, ids, timestamps) runs.
   */
  event: BugBusterEvent | LazyEvent;
}

/** An occurrence's event, built on first use. `event()` returns the same object every call. */
export interface LazyEvent {
  readonly lazy: true;
  readonly timestampMs: number;
  /** The service the occurrence came from, needed before the event is built. */
  readonly service: string;
  event(): BugBusterEvent;
}

export function lazyEvent(
  timestampMs: number,
  service: string,
  build: () => BugBusterEvent,
): LazyEvent {
  let built: BugBusterEvent | undefined;
  return { lazy: true, timestampMs, service, event: () => (built ??= build()) };
}

type EventSource = BugBusterEvent | LazyEvent;

function isLazy(source: EventSource): source is LazyEvent {
  return (source as LazyEvent).lazy === true;
}

function materialize(source: EventSource): BugBusterEvent {
  return isLazy(source) ? source.event() : source;
}

interface FoldEntry {
  windowStartMs: number;
  count: number;
  userIds: Set<string>;
  endpointCounts: Map<string, number>;
  durationSamplesMs: number[];
  releases: Set<string>;
  service: string;
  firstEvent: EventSource;
  lastEvent: EventSource;
  slowestEvent: EventSource;
  slowestMs: number;
  novelStackEvent?: EventSource;
  perReleaseEvent: Map<string, EventSource>;
  /** cause fingerprint -> occurrences in this window that followed it (root-cause-graph.md §3). */
  causedBy: Map<string, number>;
}

const MAX_EXEMPLARS_PER_ISSUE = 6;
const COARSENED_KEY = "__coarsened__";

export class FoldTable {
  private entries = new Map<string, FoldEntry>();

  constructor(private readonly maxLiveFingerprints: number) {}

  get liveFingerprintCount(): number {
    return this.entries.size;
  }

  record(input: FoldRecordInput): void {
    let key = input.fingerprint;

    // Cardinality cap (ingest-pipeline.md §4.5): a genuinely new fingerprint arriving once the
    // table is already at capacity is coarsened into a shared overflow bucket rather than
    // growing the table unbounded. Existing fingerprints already tracked keep updating normally.
    if (!this.entries.has(key) && this.entries.size >= this.maxLiveFingerprints) {
      key = COARSENED_KEY;
    }

    const existing = this.entries.get(key);
    if (!existing) {
      const source = input.event;
      this.entries.set(key, {
        windowStartMs: isLazy(source) ? source.timestampMs : Date.parse(source.timestamp),
        count: 1,
        userIds: new Set(input.userId ? [input.userId] : []),
        endpointCounts: new Map(input.endpoint ? [[input.endpoint, 1]] : []),
        durationSamplesMs: input.durationMs !== undefined ? [input.durationMs] : [],
        releases: new Set(input.release ? [input.release] : []),
        service: isLazy(source) ? source.service : source.service.name,
        firstEvent: input.event,
        lastEvent: input.event,
        slowestEvent: input.event,
        slowestMs: input.durationMs ?? -Infinity,
        novelStackEvent: input.isNewFingerprint ? input.event : undefined,
        perReleaseEvent: new Map(input.release ? [[input.release, input.event]] : []),
        causedBy: new Map(input.causedBy ? [[input.causedBy, 1]] : []),
      });
      return;
    }

    existing.count++;
    if (input.causedBy) countCause(existing.causedBy, input.causedBy);
    if (input.userId) existing.userIds.add(input.userId);
    if (input.endpoint) {
      existing.endpointCounts.set(
        input.endpoint,
        (existing.endpointCounts.get(input.endpoint) ?? 0) + 1,
      );
    }
    if (input.durationMs !== undefined) {
      existing.durationSamplesMs.push(input.durationMs);
      if (input.durationMs > existing.slowestMs) {
        existing.slowestMs = input.durationMs;
        existing.slowestEvent = input.event;
      }
    }
    if (input.release) {
      existing.releases.add(input.release);
      if (!existing.perReleaseEvent.has(input.release)) {
        existing.perReleaseEvent.set(input.release, input.event);
      }
    }
    existing.lastEvent = input.event;
  }

  /**
   * Selects exemplars for one entry, priority-ordered, capped at MAX_EXEMPLARS_PER_ISSUE. Only the
   * candidates looked at here are ever built.
   */
  private selectExemplars(entry: FoldEntry): BugBusterEvent[] {
    const seen = new Set<string>();
    const selected: BugBusterEvent[] = [];
    const push = (source: EventSource | undefined) => {
      if (!source || selected.length >= MAX_EXEMPLARS_PER_ISSUE) return;
      const evt = materialize(source);
      if (seen.has(evt.eventId)) return;
      seen.add(evt.eventId);
      selected.push(evt);
    };
    push(entry.novelStackEvent);
    push(entry.firstEvent);
    push(entry.lastEvent);
    push(entry.slowestEvent);
    for (const evt of entry.perReleaseEvent.values()) push(evt);
    return selected;
  }

  /** Drains the current window into wire-ready deltas + the exemplar payloads they reference. */
  drain(): { deltas: FoldDelta[]; exemplars: BugBusterEvent[] } {
    const deltas: FoldDelta[] = [];
    const exemplars: BugBusterEvent[] = [];
    const windowEnd = new Date().toISOString();

    for (const [key, entry] of this.entries) {
      const selectedExemplars = this.selectExemplars(entry);
      exemplars.push(
        ...selectedExemplars.map((evt) => ({ ...evt, exemplarRole: roleFor(evt, entry) })),
      );

      deltas.push({
        fingerprint: key,
        windowStart: new Date(entry.windowStartMs).toISOString(),
        windowEnd,
        count: entry.count,
        userIds: [...entry.userIds],
        endpointCounts: Object.fromEntries(entry.endpointCounts),
        durationSamplesMs: entry.durationSamplesMs,
        release: [...entry.releases][0],
        service: entry.service,
        exemplars: selectedExemplars.map((e) => e.eventId),
        ...(entry.causedBy.size > 0 ? { causedBy: Object.fromEntries(entry.causedBy) } : {}),
      });
    }

    this.entries.clear();
    return { deltas, exemplars };
  }
}

/** Bounded like the table itself: past MAX_CAUSES_PER_DELTA distinct causes, new ones are not kept. */
function countCause(causes: Map<string, number>, cause: string): void {
  const current = causes.get(cause);
  if (current !== undefined) causes.set(cause, current + 1);
  else if (causes.size < MAX_CAUSES_PER_DELTA) causes.set(cause, 1);
}

/** `entry`'s slots that `evt` came from are already built (selectExemplars), so this builds nothing. */
function roleFor(evt: BugBusterEvent, entry: FoldEntry): BugBusterEvent["exemplarRole"] {
  const is = (source: EventSource | undefined) =>
    source !== undefined && materialize(source).eventId === evt.eventId;
  if (is(entry.novelStackEvent)) return "one-novel-stack";
  if (is(entry.firstEvent)) return "first";
  if (is(entry.lastEvent)) return "last";
  if (is(entry.slowestEvent)) return "slowest";
  return "one-per-release";
}

export { COARSENED_KEY, MAX_EXEMPLARS_PER_ISSUE };
