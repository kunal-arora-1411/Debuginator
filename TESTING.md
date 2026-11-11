# Testing this branch on your machine

How to check, on your own machine, what this branch (`feat/storm-benchmark`) adds:

1. the **error-storm benchmark** — BugBuster against OpenTelemetry ([`bench/storm`](bench/storm));
2. the **SDK fix** it led to — `shutdown()` now waits for a flush that is still sending.

The results committed here came from a 4-core Intel Xeon (2.1 GHz), 16 GB RAM, Linux,
Node 22.23. Yours will differ in time and CPU; bytes, requests, writes and losses should match
closely.

---

## 1. Prerequisites

| Need | Why |
|---|---|
| **Node.js ≥ 22.15** | The Agent and the benchmark's collector use Node's built-in zstd. Check with `node -v`. |
| **pnpm 10+** | `corepack enable` gives you the version this repo pins. |
| ~1 GB free RAM, an idle machine | The benchmark measures CPU and event-loop delay; other busy programs skew both. |
| Internet access, the first time | `pnpm install`; the integration tests also download a MongoDB binary once. |

No database is needed for the benchmark or the tests.

## 2. Get the branch and build

```bash
git fetch origin feat/storm-benchmark
git checkout feat/storm-benchmark
pnpm install
pnpm build
```

`pnpm build` must succeed before anything below: the benchmark runs the compiled code in `dist/`.

## 3. Run the tests

```bash
pnpm test:unit
pnpm test:integration
```

Expected: every test passes (on this branch: 233 unit, 150 integration).

**The SDK fixes specifically** — their regression tests:

```bash
pnpm --filter @bugbusterhq/sdk-node exec vitest run test/unit/index.test.ts test/unit/storm.test.ts
```

Look for *"shutdown() waits for a periodic flush that is still sending, so its batch is not
lost"*, *"counts a storm many times larger than the buffer, dropping nothing"* and *"folds a large
backlog a slice at a time, never freezing the event loop for long"* — all passing.

> If `pnpm test:integration` fails while downloading MongoDB (a firewall or proxy blocking
> `fastdl.mongodb.org`), point it at any `mongod` binary you have:
> `MONGOMS_SYSTEM_BINARY=/path/to/mongod pnpm test:integration`.

## 4. Run the benchmark

**A quick look first (about 1 minute):**

```bash
pnpm bench:storm -- --runs 1 --scenarios storm --out my-quick.md
```

**The full run (about 15–20 minutes on 4 cores):**

```bash
pnpm bench:storm -- --out my-results.md
```

Use `--out` so your results don't overwrite the committed
[`bench/storm/results.md`](bench/storm/results.md) — you'll want both side by side. A relative
`--out` is written inside `bench/storm/` (so: `bench/storm/my-results.md`). The table is
also printed to the terminal, and a `.json` with every run's raw numbers is written next to the
`.md`. Progress (`[12/90] storm · otel · run 3`) shows on stderr while it runs.

Other options: `--events 50000`, `--rate 10000` (errors per second), `--runs 5`,
`--scenarios storm,incident,cardinality`,
`--sdks bugbuster,bugbuster-noloss,bugbuster-agent,otel,otel-noloss,otel-json`.

## 5. What you should see

Compare your file with [`bench/storm/results.md`](bench/storm/results.md). For the `storm`
scenario (50,000 identical errors):

| Check | Expected |
|---|---|
| OpenTelemetry *Sent (wire)* | about **38 MB**, ~98 requests, 50,000 writes, nothing lost |
| BugBuster *Sent (wire)* | about **5 KB**, 2 requests, **6** writes |
| BugBuster *Errors delivered*, every row (defaults too) | **50,000**, nothing lost |
| BugBuster *max event-loop delay* | tens of milliseconds, **not** hundreds. Around a second means the SDK is holding a whole flush window again |
| Any row saying **"lost"** | **should not appear** in the `storm` or `incident` scenarios |

Expected to vary with your machine: *App CPU added*, the event-loop delay columns, *Final flush*
and *Peak RSS added*. The pattern should hold: for `storm` and `incident`, BugBuster adds less CPU
and memory than OpenTelemetry; for `cardinality`, more (see below).

Expected to stay close to the committed numbers: *Sent*, *Sent, gzip*, *Requests*, *Backend
writes*, *Errors delivered*.

## 6. Known open problem (not caused by your setup)

**With thousands of distinct errors, BugBuster costs more than OpenTelemetry.** In the
`cardinality` scenario (5,000 kinds) there is little to group: BugBuster adds more CPU and memory
than OpenTelemetry, and its final flush pauses the event loop for about 250 ms, because it builds
every kept example event and encodes one ~11 MB envelope at once.

Details, and the problems the benchmark found and this branch fixed:
[`bench/storm/README.md`](bench/storm/README.md#what-it-found-latest-run).

## 7. If something goes wrong

| Symptom | Likely cause |
|---|---|
| `zstdDecompressSync is not a function` / `zstdCompressSync` | Node older than 22.15. Upgrade Node. |
| `Cannot find module …/dist/app.js` | `pnpm build` was skipped or failed. |
| `app exited 1: …` | One SDK run crashed; the message after it is that process's error output. |
| Numbers jump around between runs | The machine is busy. Close other programs; use the default `--runs 5`, which reports medians. |
| A port or socket error | Something else is using it. The collector picks a free port; the Agent socket goes in a fresh temp directory each run. |
| Hangs at `bugbuster-agent` on Windows | The Agent listens on a Unix socket, which this harness does not set up on Windows. Run under WSL or Linux, or leave that row out: `--sdks bugbuster,bugbuster-noloss,otel,otel-noloss`. |

## 8. Sending your results back

Commit `bench/storm/my-results.md` (and its `.json`) on a branch, or paste the tables into an issue,
with your machine's CPU, core count, RAM, OS and Node version — the file's **Machine:** line lists
them.
