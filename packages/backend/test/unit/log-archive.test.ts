import { describe, expect, it } from "vitest";
import { BackendConfigSchema } from "@bugbusterhq/types";
import { parseLogArchiveConfig } from "../../src/env.js";
import { archiveCutoff, archiveKey } from "../../src/archive/log-archiver.js";

const parse = (env: Record<string, string>) =>
  BackendConfigSchema.shape.logArchive.safeParse(parseLogArchiveConfig(env));

describe("parseLogArchiveConfig", () => {
  it("is off without a bucket, including a blank one", () => {
    expect(parseLogArchiveConfig({})).toBeUndefined();
    expect(parseLogArchiveConfig({ BUGBUSTER_LOG_ARCHIVE_S3_BUCKET: "  " })).toBeUndefined();
  });

  it("reads every setting, with defaults for the optional ones", () => {
    const minimal = parse({
      BUGBUSTER_LOG_ARCHIVE_S3_BUCKET: "logs",
      BUGBUSTER_LOG_ARCHIVE_S3_REGION: "eu-west-1",
    });
    expect(minimal.success && minimal.data).toEqual({
      bucket: "logs",
      region: "eu-west-1",
      prefix: "",
      forcePathStyle: false,
      graceDays: 2,
    });

    const full = parse({
      BUGBUSTER_LOG_ARCHIVE_S3_BUCKET: "logs",
      BUGBUSTER_LOG_ARCHIVE_S3_REGION: "auto",
      BUGBUSTER_LOG_ARCHIVE_S3_PREFIX: "bugbuster/",
      BUGBUSTER_LOG_ARCHIVE_S3_ENDPOINT: "https://example.r2.cloudflarestorage.com",
      BUGBUSTER_LOG_ARCHIVE_S3_FORCE_PATH_STYLE: "true",
      BUGBUSTER_LOG_ARCHIVE_S3_ACCESS_KEY_ID: "AKID",
      BUGBUSTER_LOG_ARCHIVE_S3_SECRET_ACCESS_KEY: "secret",
      BUGBUSTER_LOG_ARCHIVE_GRACE_DAYS: "5",
    });
    expect(full.success && full.data).toMatchObject({
      prefix: "bugbuster/",
      forcePathStyle: true,
      accessKeyId: "AKID",
      graceDays: 5,
    });
  });

  it("rejects, rather than silently disabling, a bucket with bad settings", () => {
    // Off would mean the TTL deletes lines without archiving them.
    expect(parse({ BUGBUSTER_LOG_ARCHIVE_S3_BUCKET: "logs" }).success).toBe(false); // no region
    expect(
      parse({
        BUGBUSTER_LOG_ARCHIVE_S3_BUCKET: "logs",
        BUGBUSTER_LOG_ARCHIVE_S3_REGION: "us-east-1",
        BUGBUSTER_LOG_ARCHIVE_GRACE_DAYS: "soon",
      }).success,
    ).toBe(false);
    expect(
      parse({
        BUGBUSTER_LOG_ARCHIVE_S3_BUCKET: "logs",
        BUGBUSTER_LOG_ARCHIVE_S3_REGION: "us-east-1",
        BUGBUSTER_LOG_ARCHIVE_S3_ACCESS_KEY_ID: "AKID", // without its secret
      }).success,
    ).toBe(false);
  });
});

describe("archive keys and cutoff", () => {
  const hour = new Date("2026-03-04T05:00:00.000Z");

  it("one object per org and UTC hour, under the prefix", () => {
    expect(archiveKey("", "acme", hour)).toBe("acme/logs/2026/03/04/2026-03-04T05.ndjson.gz");
    expect(archiveKey("bb", "acme", hour)).toBe("bb/acme/logs/2026/03/04/2026-03-04T05.ndjson.gz");
    expect(archiveKey("bb/", "acme", hour)).toBe("bb/acme/logs/2026/03/04/2026-03-04T05.ndjson.gz");
  });

  it("the cutoff is the start of the hour the retention ends in", () => {
    const now = new Date("2026-03-05T05:42:10.000Z");
    expect(archiveCutoff(now, 1).toISOString()).toBe("2026-03-04T05:00:00.000Z");
    expect(archiveCutoff(now, 7).toISOString()).toBe("2026-02-26T05:00:00.000Z");
  });
});
