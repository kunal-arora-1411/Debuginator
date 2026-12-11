import { BackendConfigSchema } from "@bugbusterhq/types";
import { ControlDb } from "./db/control.js";
import { parseLogArchiveConfig, parseLogRetentionDays } from "./env.js";
import { LogArchiver } from "./archive/log-archiver.js";
import { S3ArchiveSink } from "./archive/s3-sink.js";

/**
 * Operator CLI: archives every org's expired log lines to S3, then deletes them from MongoDB —
 * the same work as `/internal/logs/archive`, but with no time limit, so it is how a large backlog
 * is cleared. It never creates indexes or changes TTLs, so it can run from a laptop against the
 * live database. Re-running is harmless. `--dry-run` only counts.
 *
 * Reads the same environment as the backend: BUGBUSTER_CONTROL_DB_URI, BUGBUSTER_LOG_RETENTION_DAYS
 * (each org's own override still wins) and the BUGBUSTER_LOG_ARCHIVE_S3_* settings.
 *
 * Usage: node dist/archive-logs-cli.js [--dry-run] [controlDbUri]
 */
async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const uri =
    args.find((a) => !a.startsWith("--")) ??
    process.env.BUGBUSTER_CONTROL_DB_URI ??
    process.env.MONGODB_URI ??
    "mongodb://localhost:27017";

  const retentionDays = BackendConfigSchema.shape.logRetentionDays.parse(
    parseLogRetentionDays(process.env.BUGBUSTER_LOG_RETENTION_DAYS),
  );
  const archive = BackendConfigSchema.shape.logArchive.parse(parseLogArchiveConfig(process.env));
  if (!archive && !dryRun) {
    throw new Error(
      "Set BUGBUSTER_LOG_ARCHIVE_S3_BUCKET (and _REGION) to archive, or pass --dry-run.",
    );
  }

  const controlDb = new ControlDb(uri);
  // No index setup: this must work on a full database, which refuses writes but not deletes.
  await controlDb.connectWithoutSetup();
  try {
    if (dryRun) {
      // The sink is never used by a count.
      const counter = new LogArchiver(
        controlDb,
        { put: async () => {} },
        {
          defaultRetentionDays: retentionDays,
        },
      );
      let total = 0;
      for (const { orgId, lines } of await counter.countExpired()) {
        total += lines;
        console.log(`${orgId}: ${lines} line(s) past retention`);
      }
      console.log(`Total: ${total} line(s) would be archived and deleted (dry run)`);
      return;
    }

    const archiver = new LogArchiver(controlDb, new S3ArchiveSink(archive!), {
      defaultRetentionDays: retentionDays,
      prefix: archive!.prefix,
      onHour: ({ orgId, key, lines }) =>
        console.log(`${orgId}: ${lines} line(s) -> s3://${archive!.bucket}/${key}`),
    });
    const result = await archiver.run();
    for (const e of result.errors) console.error(`${e.orgId}: FAILED — ${e.message}`);
    console.log(
      `Archived and deleted ${result.lines} line(s) in ${result.hours} hour(s) across ${result.orgs} org(s).`,
    );
    if (result.errors.length > 0) process.exitCode = 1;
  } finally {
    await controlDb.close();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
