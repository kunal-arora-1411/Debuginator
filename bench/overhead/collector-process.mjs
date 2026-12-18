/* global process */
/**
 * bench/storm's collector, in a process of its own. It decompresses and re-gzips every body it
 * receives to count it; run inside the load generator's process, that work stalled the load
 * whenever an SDK sent during the run (direct mode, OpenTelemetry) and changed the request pattern
 * the service saw. On its own process, it cannot.
 *
 * Messages (IPC, advanced serialization): "take" -> the stats since the last take; "stop" -> exit.
 * Sends { url } once listening.
 */
import { Collector } from "../storm/dist/collector.js";

const collector = new Collector();
await collector.start();
process.send({ url: collector.url });
process.on("message", (message) => {
  if (message === "take") process.send({ stats: collector.take() });
  if (message === "stop") void collector.stop().then(() => process.exit(0));
});
