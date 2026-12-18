import { AsyncLocalStorage } from "node:async_hooks";
import { format } from "node:util";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  DEFAULT_SLOW_REQUEST_MS,
  HEADER_CAUSE,
  UNMATCHED_ROUTE,
  type LogLevel,
} from "@bugbusterhq/types";
import type { CaptureEngine } from "../capture.js";
import { getCurrentContext, runWithContext } from "../context.js";
import { requestLogLine, type RequestRecord } from "../worker/routes.js";
import { createLogApi, type LogApi, type LogFields } from "../logger.js";
import {
  instrumentFetch,
  newSpanId,
  newTraceId,
  noteDownstreamResponse,
  traceFromHeaders,
  traceHeaders,
  type InstrumentFetchOptions,
} from "../trace-propagation.js";

/**
 * Auto-instrumentation for Express (and any framework with the same request/response/next
 * shape — Connect, plain `http` middleware chains). This is the difference between "install a
 * library and call two functions" and hand-rolling console interception, trace context, and a
 * 500-without-a-captured-exception safety net per integration — see docs/architecture's
 * production-integration retrospective for why this exists as a first-class SDK feature rather
 * than something every host application rebuilds.
 */

interface RequestState {
  captured: boolean;
  /** The first Error captured in this request: the one an X-BB-Cause response header names. */
  firstError?: Error;
}

// Deliberately separate from context.ts's trace-context AsyncLocalStorage: this one tracks
// per-request integration bookkeeping ("did anything already report this request's failure"),
// not wire-format trace/span data, so it has no business living in the public BugBusterContext.
const requestState = new AsyncLocalStorage<RequestState>();

/** Marks the current request (if any) as having had something captured. */
function markCaptured(error?: unknown): void {
  const state = requestState.getStore();
  if (!state) return;
  state.captured = true;
  if (!state.firstError && error instanceof Error) state.firstError = error;
}

/**
 * The slice of a client this integration needs. `captureLog` is optional so any object with just
 * the original two methods (an older client, a test double) still works — log features simply
 * become no-ops for it.
 */
export type IntegrationClient = Pick<CaptureEngine, "captureException" | "captureMessage"> &
  Partial<Pick<CaptureEngine, "captureLog" | "isLogLevelEnabled">> & {
    /**
     * The fingerprint an error will be grouped under (a client from `init()` has it). Without it,
     * 5xx responses carry no X-BB-Cause header and nothing else changes.
     */
    fingerprintOf?: (error: Error) => string | undefined;
    /**
     * Counts a finished request in its route's totals (a client from `init()` has it). Without
     * it, `logRequests: { group: true }` falls back to a log line per request.
     */
    recordRequest?: (record: RequestRecord) => void;
  };

/** Wraps a client so every manual capture call also marks the current request captured. */
function trackingClient(client: IntegrationClient): CaptureEngine {
  return {
    captureException(error, extra) {
      markCaptured(error);
      client.captureException(error, extra);
    },
    captureMessage(message, extra) {
      markCaptured();
      client.captureMessage(message, extra);
    },
    // Deliberately does NOT markCaptured(): an `info` line is not a report of failure, and must
    // never suppress the HandledHttpError safety net for a 5xx nothing else reported.
    captureLog(level, message, fields) {
      client.captureLog?.(level, message, fields);
    },
    isLogLevelEnabled(level) {
      if (!client.captureLog) return false;
      // A client without the check (an older client, a test double) filters inside captureLog.
      return client.isLogLevelEnabled?.(level) ?? true;
    },
  };
}

export interface ExpressRequestLike extends IncomingMessage {
  /** Set by an upstream request-id middleware, if any; falls back to a fresh id otherwise. */
  requestId?: string;
  /** Present once Express has matched a route; used for a low-cardinality error name. */
  route?: { path?: unknown };
  method?: string;
  /** Express sets these; `originalUrl` survives router mounting, `url` does not. */
  originalUrl?: string;
  baseUrl?: string;
}

export interface ExpressIntegrationOptions {
  /**
   * Emit one structured log line per finished request — `GET /orders/42 200 12ms` — carrying
   * method, path, matched route, status, duration, and the request's trace id, so a developer can
   * jump from an error to everything else that request did. 2xx/3xx log at `info`, 4xx at `warn`,
   * 5xx at `error`. Query strings are never logged (they routinely carry tokens and PII).
   *
   * Off by default: shipping every request is a decision about volume the host app should make.
   * Pass `{ ignorePaths: ["/healthz"] }` to skip noisy probe endpoints.
   *
   * `{ group: true }` groups them instead, the way errors are folded: per route and per few
   * seconds, a count, the status codes and a latency histogram (p50/p95/p99 on the dashboard), and
   * full lines only for the requests worth reading — every one that failed (5xx, or reported an
   * error), every one slower than `slowMs` (default 1000), and each route's first, last and
   * slowest few. A fraction of the cost of a line per request, for the same picture of traffic.
   */
  logRequests?: boolean | { ignorePaths?: readonly string[]; group?: boolean; slowMs?: number };
  /**
   * On a 5xx answered to another traced service (the request carried a `traceparent`), add an
   * `X-BB-Cause` response header naming the issue this request failed with, so the caller's
   * errors are linked to it (docs/architecture/root-cause-graph.md). Default true. Browsers and
   * outside clients send no `traceparent`, so they never see it either way.
   */
  causeHeader?: boolean;
}

export interface InstrumentConsoleOptions {
  /**
   * Also record every `console.debug/log/info/warn/error` call as a log line (levels debug, info,
   * info, warn, error). Off by default — it ships whatever the app prints, so it is an explicit
   * opt-in. Independent of (and in addition to) the exception capture below.
   */
  logs?: boolean;
}

export interface BugBusterExpressIntegration extends CaptureEngine {
  /**
   * `app.use(bb.requestHandler)` — mount early, before routes. Propagates trace context for the
   * lifetime of the request, continuing the caller's trace when the request carries one
   * (`traceparent`, else the request id, else `X-Request-Id`), and, on `res.finish`, synthesizes a `HandledHttpError` for any 5xx
   * response that nothing else already reported (Appendix A's "never silently lose a failure"
   * invariant) without double-counting requests that called `bb.captureException` themselves.
   * With `logRequests` enabled it also writes the per-request access log line.
   */
  requestHandler: (
    req: ExpressRequestLike,
    res: ServerResponse,
    next: (err?: unknown) => void,
  ) => void;
  /**
   * Overrides console.error/console.warn for the lifetime of the process (or until the returned
   * function is called): console.error captures `Error` arguments, console.warn captures both
   * `Error` arguments and bare string arguments (as a low-fidelity `captureMessage`) — bare
   * strings passed to console.error are deliberately left alone, to avoid conflating a log label
   * with a real error. With `{ logs: true }`, additionally records console.debug/log/info/warn/
   * error output as log lines. Returns a restore function.
   */
  instrumentConsole: (options?: InstrumentConsoleOptions) => () => void;
  /** `bb.log.info("order placed", { orderId })` — same API as `client.log`, trace-aware. */
  log: LogApi;
  /**
   * Headers that pass the current request's trace on to another service you call, so its logs
   * and errors join this request's. For HTTP clients other than `fetch` (axios, got, http):
   * `axios.get(url, { headers: bb.traceHeaders() })`. Empty outside a request.
   */
  traceHeaders: () => Record<string, string>;
  /**
   * `bb.instrumentFetch()` — once, at startup: every `fetch` made while handling a request
   * carries its trace to the service it calls. Returns a restore function.
   */
  instrumentFetch: (options?: InstrumentFetchOptions) => () => void;
  /**
   * For HTTP clients other than an instrumented `fetch`: report a downstream call's response, so
   * the issue that service failed with becomes the cause of this request's later errors.
   * `bb.noteDownstreamResponse(axiosResponse)`. A no-op unless it is a 5xx with an X-BB-Cause.
   */
  noteDownstreamResponse: typeof noteDownstreamResponse;
}

const CONSOLE_LOG_LEVELS = {
  debug: "debug",
  log: "info",
  info: "info",
  warn: "warn",
  error: "error",
} as const satisfies Record<string, LogLevel>;

/**
 * The error recorded for a 5xx nothing else reported. Its stack is fixed rather than captured:
 * a captured one depends on where it was built (in the response's `finish` listener, or while
 * the headers are written, under the app's own route handler) and on this file's line numbers,
 * so the same failing route would get a different fingerprint per call site and per SDK version.
 * Grouping comes from the name (method + route), which is what the issue is about.
 */
function handledHttpError(status: number, method: string, route: string): Error {
  const error = new Error(`HTTP ${status}: ${method} ${route}`);
  error.name = `HandledHttpError:${method}:${route}`;
  error.stack = `${error.name}: ${error.message}\n    at respond (bugbuster/express:1:1)`;
  return error;
}

export function createExpressIntegration(
  client: IntegrationClient,
  options: ExpressIntegrationOptions = {},
): BugBusterExpressIntegration {
  const tracked = trackingClient(client);
  const causeHeader = options.causeHeader !== false && typeof client.fingerprintOf === "function";

  const requestLogOption = options.logRequests;
  const logRequests = requestLogOption === true || typeof requestLogOption === "object";
  const ignorePaths = new Set(
    typeof requestLogOption === "object" ? (requestLogOption.ignorePaths ?? []) : [],
  );
  const groupRequests =
    typeof requestLogOption === "object" &&
    requestLogOption.group === true &&
    typeof client.recordRequest === "function";
  const slowMs =
    typeof requestLogOption === "object" && typeof requestLogOption.slowMs === "number"
      ? requestLogOption.slowMs
      : DEFAULT_SLOW_REQUEST_MS;

  function logFinishedRequest(
    req: ExpressRequestLike,
    res: ServerResponse,
    startedAt: bigint,
    state: RequestState,
  ): void {
    const rawUrl = req.originalUrl ?? req.url ?? "";
    const path = rawUrl.split("?")[0] || "/";
    if (ignorePaths.has(path)) return;

    const routePath = typeof req.route?.path === "string" ? req.route.path : undefined;
    const request = {
      method: req.method ?? "?",
      route: routePath !== undefined ? `${req.baseUrl ?? ""}${routePath}` : UNMATCHED_ROUTE,
      path,
      status: res.statusCode,
      durationMs: Math.round(Number(process.hrtime.bigint() - startedAt) / 1e5) / 10,
      requestId: req.requestId,
    };

    if (!groupRequests) {
      const { level, message, fields } = requestLogLine(request);
      tracked.captureLog(level, message, fields as LogFields);
      return;
    }

    // Grouped: every request is counted; only a failed or slow one gets its full line now. The
    // route's example lines (first, last, slowest) go when the window ends.
    const failed = request.status >= 500 || state.captured;
    const slow = request.durationMs >= slowMs;
    if (failed || slow) {
      const { level, message, fields } = requestLogLine(request, failed ? "error" : "slow");
      tracked.captureLog(level, message, fields as LogFields);
    }
    client.recordRequest?.({
      ...request,
      context: getCurrentContext(),
      timestampMs: Date.now(),
      logged: failed || slow,
    });
  }

  function requestHandler(
    req: ExpressRequestLike,
    res: ServerResponse,
    next: (err?: unknown) => void,
  ): void {
    const state: RequestState = { captured: false };
    // A caller's traceparent wins: that is how a request keeps one trace across services. An
    // upstream request-id middleware comes next, then a bare X-Request-Id header.
    const incoming = traceFromHeaders(req.headers ?? {});
    const fromCaller = incoming?.parentSpanId !== undefined ? incoming : undefined;
    const context = {
      traceId: fromCaller?.traceId ?? req.requestId ?? incoming?.traceId ?? newTraceId(),
      spanId: newSpanId(),
      ...(fromCaller ? { parentSpanId: fromCaller.parentSpanId } : {}),
    };
    const startedAt = process.hrtime.bigint();

    // The error a 5xx nothing else reported is recorded as. Built once per request, so the one an
    // X-BB-Cause header names while the headers are written is the one recorded at `finish`.
    let unreported: Error | undefined;
    const unreportedError = (status: number): Error => {
      const route = typeof req.route?.path === "string" ? req.route.path : "<unmatched>";
      // Grouped by error type (fingerprint.ts) — the route/method in the name keeps otherwise-
      // identical HandledHttpErrors from colliding into one issue.
      unreported ??= handledHttpError(status, req.method ?? "?", route);
      return unreported;
    };
    // Only at `finish`: an error handler commonly sends the 500 first and captures the error after,
    // so at writeHead time "nothing was captured" does not yet mean nothing will be.
    const reportUnreported5xx = (status: number): void => {
      if (state.captured) return;
      const error = unreportedError(status);
      requestState.run(state, () => tracked.captureException(error));
    };

    // Cause propagation (root-cause-graph.md §3): only to a caller that is itself traced.
    if (causeHeader && fromCaller) {
      const originalWriteHead = res.writeHead;
      res.writeHead = function (this: ServerResponse, ...args: unknown[]) {
        const status = typeof args[0] === "number" ? args[0] : res.statusCode;
        // A raw header array passed to writeHead can't be merged with setHeader; leave those be.
        if (status >= 500 && !res.headersSent && !args.some(Array.isArray)) {
          try {
            // The error captured so far, or else the one `finish` will record if nothing is. (If
            // the handler captures its real error after responding, the header has already named
            // the synthetic one, which is then never recorded; the caller's link to it is dropped
            // as unknown. Capturing before responding gives the caller the real cause.)
            const named = state.firstError ?? unreportedError(status);
            const fingerprint = client.fingerprintOf?.(named);
            if (fingerprint && !res.hasHeader(HEADER_CAUSE))
              res.setHeader(HEADER_CAUSE, fingerprint);
          } catch {
            // never let telemetry break the response
          }
        }
        return (originalWriteHead as (...a: unknown[]) => ServerResponse).apply(this, args);
      } as typeof res.writeHead;
    }

    res.once("finish", () => {
      // `finish` listeners run in the emitter's async context, not where they were registered —
      // so the trace context is re-established explicitly for everything emitted from here.
      runWithContext(context, () => {
        if (res.statusCode >= 500) reportUnreported5xx(res.statusCode);
        if (logRequests) logFinishedRequest(req, res, startedAt, state);
      });
    });

    requestState.run(state, () => runWithContext(context, next));
  }

  function instrumentConsole(consoleOptions: InstrumentConsoleOptions = {}): () => void {
    const logs = consoleOptions.logs === true;
    const originalError = console.error;
    const originalWarn = console.warn;
    const originalDebug = console.debug;
    const originalLog = console.log;
    const originalInfo = console.info;

    const emitLog = (level: LogLevel, args: unknown[]): void => {
      // Level check BEFORE format(): with minLogLevel "warn", a console.log(bigObject) in a hot
      // loop must not pay for a deep inspect whose result would be thrown away.
      if (!logs || !tracked.isLogLevelEnabled(level)) return;
      try {
        tracked.captureLog(level, format(...args));
      } catch {
        // formatting a hostile object must never break the host's own console call
      }
    };

    console.error = (...args: unknown[]) => {
      for (const arg of args) {
        if (arg instanceof Error) tracked.captureException(arg);
      }
      emitLog("error", args);
      originalError.apply(console, args);
    };
    console.warn = (...args: unknown[]) => {
      for (const arg of args) {
        if (arg instanceof Error) tracked.captureException(arg);
        else if (typeof arg === "string") tracked.captureMessage(arg);
      }
      emitLog("warn", args);
      originalWarn.apply(console, args);
    };

    // debug/log/info are only touched when log capture was asked for: with the default options
    // this function overrides exactly what it always did, nothing more.
    if (logs) {
      console.debug = (...args: unknown[]) => {
        emitLog(CONSOLE_LOG_LEVELS.debug, args);
        originalDebug.apply(console, args);
      };
      console.log = (...args: unknown[]) => {
        emitLog(CONSOLE_LOG_LEVELS.log, args);
        originalLog.apply(console, args);
      };
      console.info = (...args: unknown[]) => {
        emitLog(CONSOLE_LOG_LEVELS.info, args);
        originalInfo.apply(console, args);
      };
    }

    return () => {
      console.error = originalError;
      console.warn = originalWarn;
      console.debug = originalDebug;
      console.log = originalLog;
      console.info = originalInfo;
    };
  }

  return {
    captureException: tracked.captureException,
    captureMessage: tracked.captureMessage,
    captureLog: tracked.captureLog,
    isLogLevelEnabled: tracked.isLogLevelEnabled,
    log: createLogApi(tracked.captureLog),
    requestHandler,
    instrumentConsole,
    traceHeaders: () => traceHeaders(),
    instrumentFetch,
    noteDownstreamResponse,
  };
}
