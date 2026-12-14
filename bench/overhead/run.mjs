/* global process, console, performance, Buffer, setTimeout, URL */
/**
 * The same service and the same load, without BugBuster and with it, so the difference is what
 * BugBuster costs the app. See README.md.
 *
 *   node run.mjs [--requests 20000] [--concurrency 32] [--runs 5] [--scenarios clean,some,storm]
 *                [--modes none,bugbuster,bugbuster-agent,bugbuster-logs,bugbuster-agent-logs,
 *                         bugbuster-logs-keepall,otel]
 *
 * Needs `pnpm build` first (it loads the SDK, the Agent and bench/storm's collector from dist/).
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { cpus, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fork } from "node:child_process";

const here = fileURLToPath(new URL(".", import.meta.url));
const AGENT = join(here, "../../packages/agent/dist/index.js");

const SCENARIOS = {
  clean: { failEvery: 0, kinds: 1, label: "no request fails" },
  some: { failEvery: 10, kinds: 10, label: "1 in 10 requests fails (10 kinds of error)" },
  storm: { failEvery: 1, kinds: 1, label: "every request fails, same error (an outage)" },
};
const MODE_LABELS = {
  none: "No telemetry",
  bugbuster: "BugBuster, direct",
  "bugbuster-agent": "BugBuster, via Agent",
  "bugbuster-logs": "BugBuster + request logs, direct",
  "bugbuster-agent-logs": "BugBuster + request logs, via Agent",
  "bugbuster-logs-keepall": "BugBuster + request logs, buffer sized to keep all",
  "bugbuster-grouped": "BugBuster + request logs grouped, direct",
  "bugbuster-agent-grouped": "BugBuster + request logs grouped, via Agent",
  otel: "OpenTelemetry (OTLP/protobuf)",
};

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .filter((a) => a !== "--")
    .reduce(
      (pairs, a, i, all) => (a.startsWith("--") ? [...pairs, [a.slice(2), all[i + 1]]] : pairs),
      [],
    ),
);
const REQUESTS = Number(args.requests ?? 20_000);
const CONCURRENCY = Number(args.concurrency ?? 32);
const RUNS = Number(args.runs ?? 5);
const scenarios = (args.scenarios ?? "clean,some,storm").split(",");
const defaultModes =
  platform() === "win32"
    ? "none,bugbuster,bugbuster-logs,bugbuster-grouped,otel"
    : "none,bugbuster,bugbuster-agent,bugbuster-logs,bugbuster-agent-logs,bugbuster-grouped,bugbuster-agent-grouped,otel";
const modes = (args.modes ?? defaultModes).split(",");

// --- Processes ---------------------------------------------------------------------------------

function startService(mode, collectorUrl, socket, scenario) {
  const child = spawn(
    process.execPath,
    [
      "--expose-gc",
      join(here, "service.mjs"),
      mode,
      collectorUrl,
      socket,
      String(scenario.failEvery),
      String(scenario.kinds),
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  return new Promise((resolve, reject) => {
    child.stdout.once("data", (line) => resolve({ child, port: JSON.parse(String(line)).port }));
    child.once("exit", (code) => reject(new Error(`service exited ${code}`)));
  });
}

async function startAgent(collectorUrl, socket) {
  const child = spawn(process.execPath, [AGENT], {
    env: {
      ...process.env,
      BUGBUSTER_AGENT_SOCKET: socket,
      BUGBUSTER_BACKEND_URL: `${collectorUrl}/ingest`,
      BUGBUSTER_API_KEY: "sk_bench",
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  for (let i = 0; i < 200 && !existsSync(socket); i++) await sleep(25);
  if (!existsSync(socket)) throw new Error("Agent did not start");
  return child;
}

/** CPU time a process has used so far, from /proc (Linux only), in ms. */
function processCpuMs(pid) {
  try {
    const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ");
    return ((Number(fields[11]) + Number(fields[12])) * 1000) / 100; // utime + stime, in ticks of 1/100 s
  } catch {
    return NaN;
  }
}

// --- Load --------------------------------------------------------------------------------------

function request(agent, port, path) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path, agent }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () =>
        resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }),
      );
    });
    req.on("error", reject);
  });
}

async function load(port, total) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: CONCURRENCY });
  const latencies = new Float64Array(total);
  let next = 0;
  let failed = 0;
  const started = performance.now();
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < total) {
        const i = next++;
        const t = performance.now();
        const { status } = await request(agent, port, `/orders/${i}`);
        latencies[i] = performance.now() - t;
        if (status >= 500) failed++;
      }
    }),
  );
  const wallMs = performance.now() - started;
  agent.destroy();
  latencies.sort();
  const at = (p) => latencies[Math.min(total - 1, Math.floor(total * p))];
  return { wallMs, p50: at(0.5), p99: at(0.99), failed };
}

// --- One run -----------------------------------------------------------------------------------

async function runOnce(mode, scenario, collector) {
  const dir = mkdtempSync(join(tmpdir(), "bb-overhead-"));
  const socket = join(dir, "agent.sock");
  const agentProc = mode.includes("agent") ? await startAgent(collector.url, socket) : undefined;
  const logsMode = mode.includes("logs");
  const groupedMode = mode.includes("grouped");
  const { child, port } = await startService(mode, collector.url, socket, scenario);
  try {
    // Warm-up: JIT, sockets, the SDK's caches. Its errors are reported too (at shutdown).
    const warmup = await load(port, 2_000);
    await sleep(200);
    await request(undefined, port, "/__reset");
    // Bytes are counted from here; records, from the start (a flush may land during warm-up).
    const early = await collector.take();
    const agentCpu0 = agentProc ? processCpuMs(agentProc.pid) : 0;

    const result = await load(port, REQUESTS);
    // CPU, event-loop delay and memory run from /__reset to the end of the final flush.
    const { otel, ...stats } = JSON.parse((await request(undefined, port, "/__shutdown")).body);
    await new Promise((resolve) => child.once("exit", resolve));

    // The Agent forwards on its own 5-second timer; wait until it has.
    const expected = warmup.failed + result.failed;
    const expectedLogs = logsMode ? 2_000 + REQUESTS : 0;
    // Grouped: every request is counted in a route record; only a few become full lines.
    const expectedRouted = groupedMode ? 2_000 + REQUESTS : 0;
    // ...and every failed request keeps its full line, so at least that many lines arrive.
    const expectedKept = groupedMode ? expected : 0;
    let net = await collector.take();
    const sum = (key) => early[key] + net[key];
    const settled = () =>
      sum("eventsAccounted") >= expected &&
      sum("logs") + sum("bugbusterDropped") >= expectedLogs + expectedKept &&
      sum("routeRequests") >= expectedRouted;
    for (let i = 0; agentProc && !settled() && i < 80; i++) {
      await sleep(100);
      const more = await collector.take();
      net = {
        ...net,
        requests: net.requests + more.requests,
        wireBytes: net.wireBytes + more.wireBytes,
        folds: net.folds + more.folds,
        exemplarsStored: net.exemplarsStored + more.exemplarsStored,
        eventsAccounted: net.eventsAccounted + more.eventsAccounted,
        logs: net.logs + more.logs,
        routes: net.routes + more.routes,
        routeRequests: net.routeRequests + more.routeRequests,
        bugbusterDropped: net.bugbusterDropped + more.bugbusterDropped,
      };
    }
    const counted = sum("eventsAccounted");
    const agentCpuMs = agentProc ? processCpuMs(agentProc.pid) - agentCpu0 : 0;
    return {
      ...result,
      ...stats,
      agentCpuMs,
      sentBytes: net.wireBytes,
      sends: net.requests,
      // OpenTelemetry: error spans its exporter reported sent. BugBuster: occurrences in the folds.
      counted: otel ? otel.errorsExported : counted,
      expected,
      // What a backend would store: BugBuster's fold records and kept examples, or one per span.
      records: otel
        ? otel.exported
        : sum("folds") + sum("exemplarsStored") + sum("logs") + sum("routes"),
      spansDropped: otel ? otel.ended - otel.exported : 0,
      logs: sum("logs"),
      expectedLogs,
      routeRequests: sum("routeRequests"),
      expectedRouted,
      // Lines (or errors) the SDK's drop counters reported: the counters do not say which.
      dropped: sum("bugbusterDropped"),
    };
  } finally {
    child.kill();
    if (agentProc) {
      // The Agent sends what it still holds when stopped: wait for that, and throw it away, so it
      // cannot land in the next run's counts.
      const exited = new Promise((resolve) => agentProc.once("exit", resolve));
      agentProc.kill();
      await Promise.race([exited, sleep(12_000)]);
      await sleep(200);
      await collector.take();
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

// --- Report ------------------------------------------------------------------------------------

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};
const ms = (x) => (x >= 100 ? `${Math.round(x).toLocaleString("en-US")} ms` : `${x.toFixed(1)} ms`);
const us = (x) => `${x.toFixed(1)} µs`;
const pct = (x, base) => {
  if (Number.isNaN(base)) return "n/a";
  const d = ((x - base) / base) * 100;
  return `${d >= 0 ? "+" : ""}${d.toFixed(1)}%`;
};
const bytes = (b) =>
  b === 0
    ? "—"
    : b < 1024
      ? `${b} B`
      : b < 2 ** 20
        ? `${(b / 1024).toFixed(1)} KB`
        : `${(b / 2 ** 20).toFixed(1)} MB`;

/**
 * The stand-in backend runs in its own process (collector-process.mjs): counting what it receives
 * is real work, and inside this process it would stall the load whenever an SDK sends mid-run.
 */
async function startCollector() {
  const proc = fork(join(here, "collector-process.mjs"), [], { serialization: "advanced" });
  const url = await new Promise((resolve) => proc.once("message", (m) => resolve(m.url)));
  return {
    url,
    take: () =>
      new Promise((resolve) => {
        proc.once("message", (m) => resolve(m.stats));
        proc.send("take");
      }),
    stop: () =>
      new Promise((resolve) => {
        proc.once("exit", resolve);
        proc.send("stop");
      }),
  };
}
const collector = await startCollector();
const results = {};
const totalRuns = scenarios.length * modes.length * RUNS;
let done = 0;
for (const name of scenarios) {
  results[name] = Object.fromEntries(modes.map((m) => [m, []]));
  for (let run = 0; run < RUNS; run++) {
    for (const mode of modes) {
      process.stderr.write(`\r[${++done}/${totalRuns}] ${name} · ${mode} · run ${run + 1}      `);
      results[name][mode].push(await runOnce(mode, SCENARIOS[name], collector));
    }
  }
}
process.stderr.write("\n");
await collector.stop();

const lines = [
  `# Overhead: the same service without telemetry, with BugBuster and with OpenTelemetry`,
  "",
  `${REQUESTS.toLocaleString("en-US")} requests per run (after 2,000 warm-up requests, whose errors, spans and records are counted too), ${CONCURRENCY} at a time, median of ${RUNS} runs, each in a fresh process.`,
  "",
  `**Machine:** ${cpus()[0]?.model.trim()}, ${cpus().length} cores · ${platform()} · Node ${process.versions.node}`,
];
for (const name of scenarios) {
  const rows = results[name];
  const m = (mode, key) => median(rows[mode].map((r) => r[key]));
  const hasBase = modes.includes("none");
  const base = (key) => (hasBase ? m("none", key) : NaN);
  lines.push(
    "",
    `### ${name}: ${SCENARIOS[name].label}`,
    "",
    "| | Time for all requests | Requests/s | Latency p50 / p99 | App CPU per request | Event-loop delay p99 / max | Final flush | Peak memory | Agent CPU | Sent | Records for the backend | Errors counted | Request logs delivered |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
  );
  for (const mode of modes) {
    const isBase = mode === "none";
    const wall = m(mode, "wallMs");
    const cpuPerReq = (m(mode, "cpuMs") * 1000) / REQUESTS;
    const cells = [
      MODE_LABELS[mode],
      `${ms(wall)}${isBase ? "" : ` (${pct(wall, base("wallMs"))})`}`,
      Math.round((REQUESTS / wall) * 1000).toLocaleString("en-US"),
      `${ms(m(mode, "p50"))} / ${ms(m(mode, "p99"))}`,
      `${us(cpuPerReq)}${isBase ? "" : ` (${pct(cpuPerReq, (base("cpuMs") * 1000) / REQUESTS)})`}`,
      `${ms(m(mode, "loopP99Ms"))} / ${ms(m(mode, "loopMaxMs"))}`,
      isBase ? "—" : ms(m(mode, "finalFlushMs")),
      `${Math.round(m(mode, "peakRssMb"))} MB`,
      mode.includes("agent") ? ms(m(mode, "agentCpuMs")) : "—",
      bytes(m(mode, "sentBytes")),
      isBase ? "—" : m(mode, "records").toLocaleString("en-US"),
      isBase
        ? "—"
        : `${m(mode, "counted").toLocaleString("en-US")} of ${m(mode, "expected").toLocaleString("en-US")}` +
          (m(mode, "spansDropped") > 0
            ? ` (${m(mode, "spansDropped").toLocaleString("en-US")} spans dropped)`
            : ""),
      mode.includes("grouped")
        ? `${m(mode, "routeRequests").toLocaleString("en-US")} of ${m(mode, "expectedRouted").toLocaleString("en-US")} counted, ${m(mode, "logs").toLocaleString("en-US")} full lines`
        : !mode.includes("logs")
          ? "—"
          : `${m(mode, "logs").toLocaleString("en-US")} of ${m(mode, "expectedLogs").toLocaleString("en-US")}` +
            (m(mode, "dropped") > 0
              ? ` (${m(mode, "dropped").toLocaleString("en-US")} dropped, counted)`
              : ""),
    ];
    lines.push(`| ${cells.join(" | ")} |`);
  }
}
console.log(lines.join("\n"));
if (args.out) {
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(here, args.out), lines.join("\n") + "\n");
  writeFileSync(
    join(here, args.out.replace(/\.md$/, ".json")),
    JSON.stringify(results, null, 2) + "\n",
  );
}

function sleep(msec) {
  return new Promise((resolve) => setTimeout(resolve, msec));
}
