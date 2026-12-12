import { gunzipSync } from "node:zlib";
import type { Readable } from "node:stream";
import { MongoMemoryServer } from "mongodb-memory-server";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Db } from "mongodb";
import { encodeEnvelope, type Envelope, type LogEntry } from "@bugbusterhq/types";
import { ControlDb } from "../../src/db/control.js";
import { createServer } from "../../src/build-server.js";
import type { ArchiveSink, LogArchiver } from "../../src/archive/log-archiver.js";

const ADMIN = "archive-test-admin-token-0123456789-abcdef";
const CRON = "archive-test-cron-secret";
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** Keeps what was "uploaded"; `failFor` makes uploads whose key contains it fail. */
class MemorySink implements ArchiveSink {
  readonly objects = new Map<string, Buffer>();
  failFor: string | undefined;

  async put(key: string, body: Readable): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of body) chunks.push(chunk as Buffer);
    if (this.failFor !== undefined && key.includes(this.failFor)) throw new Error("S3 is down");
    this.objects.set(key, Buffer.concat(chunks));
  }

  lines(key: string): Record<string, unknown>[] {
    const raw = this.objects.get(key);
    if (!raw) return [];
    return gunzipSync(raw)
      .toString("utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  }
}

let mongo: MongoMemoryServer;
let controlDb: ControlDb;
let app: FastifyInstance;
let archiver: LogArchiver;
const sink = new MemorySink();

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  controlDb = new ControlDb(mongo.getUri());
  await controlDb.connect();
  const server = createServer(
    {
      port: 0,
      controlDbUri: mongo.getUri(),
      ingestMaxBodyBytes: 1024 * 1024,
      logRetentionDays: 1,
      adminToken: ADMIN,
      cronSecret: CRON,
      logArchive: {
        bucket: "test-bucket",
        region: "us-east-1",
        prefix: "bb",
        forcePathStyle: false,
        graceDays: 2,
      },
    },
    controlDb,
    { archiveSink: sink },
  );
  app = server.app;
  archiver = server.archiver!;
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await controlDb.close();
  await mongo.stop();
});

beforeEach(() => {
  sink.objects.clear();
  sink.failFor = undefined;
});

const db = (name: string): Db => controlDb.getClient().db(name);

async function createOrg(orgId: string, extra: Record<string, unknown> = {}) {
  const res = await app.inject({
    method: "POST",
    url: "/admin/orgs",
    headers: { authorization: `Bearer ${ADMIN}` },
    payload: { orgId, name: orgId, ...extra },
  });
  expect(res.statusCode).toBe(201);
  const org = res.json() as { apiKey: string; dbName: string };
  // One real ingest, so the org's indexes (and its TTL) exist as they would in production.
  const ingest = await app.inject({
    method: "POST",
    url: "/ingest",
    headers: { authorization: `Bearer ${org.apiKey}`, "content-type": "application/x-ndjson" },
    payload: encodeEnvelope({
      sentAt: new Date().toISOString(),
      sdkVersion: "test",
      items: [logItem("fresh-0")],
    }),
  });
  expect(ingest.statusCode).toBe(202);
  return org;
}

function logItem(logId: string): Envelope["items"][number] {
  return {
    type: "log",
    priority: 5,
    payload: {
      logId,
      timestamp: new Date().toISOString(),
      level: "info",
      message: `line ${logId}`,
      service: { name: "svc", version: "1.0.0", environment: "test" },
    } satisfies LogEntry,
  };
}

/** Stores lines as if received `ago` ms before now. */
async function seed(dbName: string, ago: number, logIds: string[]) {
  const receivedAt = new Date(Date.now() - ago);
  await db(dbName)
    .collection("logs")
    .insertMany(
      logIds.map((logId) => ({
        logId,
        timestamp: receivedAt,
        receivedAt,
        level: "info",
        message: `old ${logId}`,
        service: { name: "svc", version: "1.0.0", environment: "test" },
      })),
    );
}

const remaining = async (dbName: string) =>
  (await db(dbName).collection("logs").find({}).toArray()).map((d) => d.logId as string).sort();

describe("log archiving", () => {
  it("the TTL becomes a backstop: retention plus the grace days", async () => {
    const org = await createOrg("arch-ttl");
    const ttl = (await db(org.dbName).collection("logs").listIndexes().toArray()).find(
      (i) => i.name === "receivedAt_ttl",
    )?.expireAfterSeconds;
    expect(ttl).toBe(3 * 86400);
  });

  it("uploads each expired hour as gzipped NDJSON, then deletes only those lines", async () => {
    const org = await createOrg("arch-basic");
    await seed(org.dbName, 3 * DAY, ["a1", "a2"]);
    await seed(org.dbName, 2 * DAY, ["b1"]);
    await seed(org.dbName, 2 * HOUR, ["recent"]); // inside the retention: stays

    const result = await archiver.run();
    expect(result.errors).toEqual([]);
    expect(result.done).toBe(true);

    expect(await remaining(org.dbName)).toEqual(["fresh-0", "recent"]);
    const keys = [...sink.objects.keys()].filter((k) => k.includes("arch-basic"));
    expect(keys).toHaveLength(2);
    for (const key of keys)
      expect(key).toMatch(/^bb\/arch-basic\/logs\/\d{4}\/\d{2}\/\d{2}\/.+T\d{2}\.ndjson\.gz$/);
    const archived = keys.flatMap((k) => sink.lines(k));
    expect(archived.map((l) => l.logId).sort()).toEqual(["a1", "a2", "b1"]);
    expect(archived[0]).toMatchObject({ level: "info", service: { name: "svc" } });
    expect(archived[0]).not.toHaveProperty("_id");
    expect(typeof archived[0]!.receivedAt).toBe("string");

    // Nothing left to do: a second run archives nothing and uploads nothing.
    sink.objects.clear();
    const again = await archiver.run();
    expect([...sink.objects.keys()].filter((k) => k.includes("arch-basic"))).toEqual([]);
    expect(again.errors).toEqual([]);
  });

  it("a failed upload deletes nothing, and other orgs are still archived", async () => {
    const broken = await createOrg("arch-broken");
    const fine = await createOrg("arch-fine");
    await seed(broken.dbName, 2 * DAY, ["x1", "x2"]);
    await seed(fine.dbName, 2 * DAY, ["y1"]);
    sink.failFor = "arch-broken";

    const result = await archiver.run();
    expect(result.errors).toEqual([{ orgId: "arch-broken", message: "S3 is down" }]);
    expect(await remaining(broken.dbName)).toEqual(["fresh-0", "x1", "x2"]);
    expect(await remaining(fine.dbName)).toEqual(["fresh-0"]);

    // Once S3 is back, the next run picks the lines up.
    sink.failFor = undefined;
    await archiver.run();
    expect(await remaining(broken.dbName)).toEqual(["fresh-0"]);
  });

  it("leaves an org that keeps logs forever alone", async () => {
    const org = await createOrg("arch-forever", { logRetentionDays: 0 });
    await seed(org.dbName, 30 * DAY, ["kept"]);
    await archiver.run();
    expect(await remaining(org.dbName)).toEqual(["fresh-0", "kept"]);
    expect([...sink.objects.keys()].some((k) => k.includes("arch-forever"))).toBe(false);
  });

  it("follows an org's own longer retention", async () => {
    const org = await createOrg("arch-long", { logRetentionDays: 5 });
    await seed(org.dbName, 3 * DAY, ["young"]);
    await seed(org.dbName, 6 * DAY, ["old"]);
    await archiver.run();
    expect(await remaining(org.dbName)).toEqual(["fresh-0", "young"]);
  });

  it("stops at its deadline and reports that lines are left", async () => {
    const org = await createOrg("arch-deadline");
    await seed(org.dbName, 2 * DAY, ["d1"]);
    const result = await archiver.run({ deadline: Date.now() - 1 });
    expect(result.done).toBe(false);
    expect(await remaining(org.dbName)).toEqual(["d1", "fresh-0"]);
    await archiver.run();
  });

  it("countExpired reports what a run would archive, without changing anything", async () => {
    const org = await createOrg("arch-count");
    await seed(org.dbName, 2 * DAY, ["c1", "c2"]);
    const counts = await archiver.countExpired();
    expect(counts.find((c) => c.orgId === "arch-count")?.lines).toBe(2);
    expect(await remaining(org.dbName)).toEqual(["c1", "c2", "fresh-0"]);
    await archiver.run();
  });
});

describe("/internal/logs/archive", () => {
  const call = (token?: string) =>
    app.inject({
      method: "GET",
      url: "/internal/logs/archive",
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });

  it("refuses a wrong or missing secret", async () => {
    expect((await call()).statusCode).toBe(401);
    expect((await call("not-the-secret-at-all")).statusCode).toBe(401);
  });

  it("runs the archiver and reports what it did", async () => {
    const org = await createOrg("arch-route");
    await seed(org.dbName, 2 * DAY, ["r1", "r2"]);
    const res = await call(CRON);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ configured: true, done: true, errors: [] });
    expect(res.json().lines).toBeGreaterThanOrEqual(2);
    expect(await remaining(org.dbName)).toEqual(["fresh-0"]);
  });

  // Last in the file: it uses up this minute's allowance for the test client's address.
  it("is rate-limited, so runs cannot be stacked by repeating the call", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await call(CRON)).statusCode);
    expect(statuses).toContain(429);
    expect(statuses.filter((s) => s === 200).length).toBeLessThanOrEqual(10);
  });
});
