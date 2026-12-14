import type { Db } from "mongodb";

/** The name of the retention index on every collection that has one. */
export const TTL_INDEX_NAME = "receivedAt_ttl";
const SECONDS_PER_DAY = 24 * 60 * 60;

/**
 * Makes `collection`'s TTL index on `receivedAt` (our clock, never the client's) match
 * `retentionDays`. Shared by every collection the org's log retention applies to (`logs`, and
 * `routes`, the grouped request logs), so one setting expires both the same way.
 */
export async function ensureTtlIndex(
  db: Db,
  collection: string,
  retentionDays: number,
): Promise<void> {
  const coll = db.collection(collection);
  const existing = (await coll.listIndexes().toArray()).find((i) => i.name === TTL_INDEX_NAME);

  if (retentionDays <= 0) {
    // 0 = keep forever. If a TTL index exists from an earlier, stricter setting, remove it —
    // otherwise "disabled" would silently keep deleting data.
    if (existing) await coll.dropIndex(TTL_INDEX_NAME);
    return;
  }

  const expireAfterSeconds = retentionDays * SECONDS_PER_DAY;
  if (!existing) {
    await coll.createIndex({ receivedAt: 1 }, { name: TTL_INDEX_NAME, expireAfterSeconds });
    return;
  }
  // Changing the retention setting must take effect on existing data without a manual migration.
  // createIndex would throw on an option conflict; collMod updates the TTL in place.
  if (existing.expireAfterSeconds !== expireAfterSeconds) {
    await db.command({
      collMod: collection,
      index: { name: TTL_INDEX_NAME, expireAfterSeconds },
    });
  }
}
