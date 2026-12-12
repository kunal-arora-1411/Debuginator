import { Readable } from "node:stream";
import { createGzip } from "node:zlib";
import type { Db } from "mongodb";
import { DEFAULT_LOG_RETENTION_DAYS } from "@bugbusterhq/types";
import type { ControlDb } from "../db/control.js";

/**
 * Moves expired log lines out of MongoDB into an archive (S3), then deletes them.
 *
 * The unit of work is one org's lines for one UTC hour of `receivedAt` — our clock, the same field
 * the TTL index expires on (see db/collections/logs.ts for why the client's clock is never used).
 * An hour is archived only once all of it is past the org's retention, so:
 *  - nothing new can land in it: ingest stamps lines with the current time, never a past hour;
 *  - its object key is fixed (`<prefix><orgId>/logs/YYYY/MM/DD/YYYY-MM-DDTHH.ndjson.gz`) and its
 *    contents are always the whole hour, so a run that stops between the upload and the delete is
 *    repaired by the next run uploading the same hour again over the same key.
 * Lines are deleted only after the upload has completed. MongoDB itself is the progress record:
 * whatever is still older than the cutoff has not been archived yet.
 */

/** Where archived hours go. The S3 implementation is in s3-sink.ts; tests use an in-memory one. */
export interface ArchiveSink {
  /** Stores `body` under `key`, replacing any object already there. Resolves once it is stored. */
  put(key: string, body: Readable): Promise<void>;
}

export interface ArchiveRunResult {
  /** Orgs that had expired lines. */
  orgs: number;
  /** Hours archived and deleted. */
  hours: number;
  /** Lines archived and deleted. */
  lines: number;
  /** One entry per org that failed; that org is skipped for the rest of the run. */
  errors: { orgId: string; message: string }[];
  /** False when the run stopped at its deadline with expired lines still left. */
  done: boolean;
}

export interface ArchivedHour {
  orgId: string;
  key: string;
  lines: number;
}

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;

const floorToHour = (ms: number) => Math.floor(ms / MS_PER_HOUR) * MS_PER_HOUR;
const pad = (n: number) => String(n).padStart(2, "0");

/** `<prefix><orgId>/logs/2026/12/06/2026-12-06T13.ndjson.gz` for the hour starting at `hour`. */
export function archiveKey(prefix: string, orgId: string, hour: Date): string {
  const y = hour.getUTCFullYear();
  const m = pad(hour.getUTCMonth() + 1);
  const d = pad(hour.getUTCDate());
  const h = pad(hour.getUTCHours());
  const base = prefix === "" || prefix.endsWith("/") ? prefix : `${prefix}/`;
  return `${base}${orgId}/logs/${y}/${m}/${d}/${y}-${m}-${d}T${h}.ndjson.gz`;
}

/** The first hour that is not wholly past the retention: everything before it may be archived. */
export function archiveCutoff(now: Date, retentionDays: number): Date {
  return new Date(floorToHour(now.getTime() - retentionDays * MS_PER_DAY));
}

/** The start of the oldest hour holding a line received before `cutoff`, if there is one. */
async function oldestExpiredHour(db: Db, cutoff: Date): Promise<Date | undefined> {
  const [oldest] = await db
    .collection("logs")
    .find({ receivedAt: { $lt: cutoff } }, { projection: { _id: 0, receivedAt: 1 } })
    .sort({ receivedAt: 1 })
    .limit(1)
    .toArray();
  const at = oldest?.receivedAt;
  return at instanceof Date ? new Date(floorToHour(at.getTime())) : undefined;
}

/** Uploads one hour of one org's lines as gzipped NDJSON, then deletes them. Returns the count. */
async function archiveHour(db: Db, sink: ArchiveSink, key: string, hour: Date): Promise<number> {
  const logs = db.collection("logs");
  const range = { receivedAt: { $gte: hour, $lt: new Date(hour.getTime() + MS_PER_HOUR) } };

  let lines = 0;
  const cursor = logs.find(range, { projection: { _id: 0 } }).sort({ receivedAt: 1 });
  async function* ndjson() {
    for await (const doc of cursor) {
      lines++;
      yield `${JSON.stringify(doc)}\n`;
    }
  }
  const source = Readable.from(ndjson());
  const gzip = createGzip();
  // pipe() does not forward errors: a failed read must fail the upload, not leave it waiting.
  source.on("error", (err) => gzip.destroy(err));
  try {
    await sink.put(key, source.pipe(gzip));
  } finally {
    await cursor.close();
  }

  // Lines are deleted only once the upload has completed, and only the hour that was uploaded.
  if (lines > 0) await logs.deleteMany(range);
  return lines;
}

export interface LogArchiverOptions {
  /** The backend's retention, for orgs without their own. */
  defaultRetentionDays?: number;
  /** Prepended to every object key. */
  prefix?: string;
  /** Called after each hour is archived, e.g. for a CLI's progress output. */
  onHour?: (hour: ArchivedHour) => void;
}

export class LogArchiver {
  private readonly defaultRetentionDays: number;
  private readonly prefix: string;

  constructor(
    private readonly controlDb: ControlDb,
    private readonly sink: ArchiveSink,
    private readonly options: LogArchiverOptions = {},
  ) {
    this.defaultRetentionDays = options.defaultRetentionDays ?? DEFAULT_LOG_RETENTION_DAYS;
    this.prefix = options.prefix ?? "";
  }

  /**
   * Archives every org's expired hours, oldest first. Orgs take turns an hour at a time, so one
   * org with a large backlog cannot use up a time-limited run while the others' lines wait.
   *
   * Never creates indexes or changes TTLs: it is safe to run against a live database from a laptop
   * (`pnpm archive-logs`) while the deployed backend keeps its own settings.
   *
   * `deadline` (epoch ms) stops the run before it starts an hour after that time; an hour already
   * started is finished. Orgs whose retention is 0 (keep forever) are left alone.
   */
  async run(opts: { now?: Date; deadline?: number } = {}): Promise<ArchiveRunResult> {
    const now = opts.now ?? new Date();
    const client = this.controlDb.getClient();
    const pending = (await this.controlDb.listOrgs())
      .map((org) => ({ org, days: org.logRetentionDays ?? this.defaultRetentionDays }))
      .filter(({ days }) => days > 0)
      .map(({ org, days }) => ({
        orgId: org.orgId,
        db: client.db(org.dbName),
        cutoff: archiveCutoff(now, days),
      }));

    const result: ArchiveRunResult = { orgs: 0, hours: 0, lines: 0, errors: [], done: true };
    const touched = new Set<string>();

    while (pending.length > 0) {
      for (const entry of [...pending]) {
        if (opts.deadline !== undefined && Date.now() >= opts.deadline) {
          result.done = false;
          result.orgs = touched.size;
          return result;
        }
        const drop = () => pending.splice(pending.indexOf(entry), 1);
        try {
          const hour = await oldestExpiredHour(entry.db, entry.cutoff);
          if (!hour) {
            drop();
            continue;
          }
          const key = archiveKey(this.prefix, entry.orgId, hour);
          const lines = await archiveHour(entry.db, this.sink, key, hour);
          touched.add(entry.orgId);
          result.hours++;
          result.lines += lines;
          this.options.onHour?.({ orgId: entry.orgId, key, lines });
        } catch (err) {
          result.errors.push({
            orgId: entry.orgId,
            message: err instanceof Error ? err.message : String(err),
          });
          drop();
        }
      }
    }
    result.orgs = touched.size;
    return result;
  }

  /** Lines each org has past its retention right now, i.e. what a run would archive. Read-only. */
  async countExpired(now = new Date()): Promise<{ orgId: string; lines: number }[]> {
    const client = this.controlDb.getClient();
    const out: { orgId: string; lines: number }[] = [];
    for (const org of await this.controlDb.listOrgs()) {
      const days = org.logRetentionDays ?? this.defaultRetentionDays;
      if (days <= 0) continue;
      const lines = await client
        .db(org.dbName)
        .collection("logs")
        .countDocuments({ receivedAt: { $lt: archiveCutoff(now, days) } });
      out.push({ orgId: org.orgId, lines });
    }
    return out;
  }
}
