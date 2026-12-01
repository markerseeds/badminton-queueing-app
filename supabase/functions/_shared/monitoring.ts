// How the Edge Functions start and use Sentry, with the SDK passed in rather
// than imported, so vitest can drive this with a fake (tests/logic/
// monitoring.test.ts). sentry.ts is the thin Deno-only file that hands the real
// @sentry/deno in.
//
// The rules, both learned in production on 2026-11-30:
//
//   * No client reports. With `sendClientReports` left at its default (true),
//     @sentry/deno 11.16.0's init starts a setInterval and passes it to
//     Deno.unrefTimer. Supabase's hosted edge runtime rejects that value
//     ("TypeError: expected f64"), and because init ran at module load, every
//     request to all three functions answered 500 WORKER_ERROR — a junk POST
//     included. `startClientReportTracking` returns before the timer when the
//     option is false (build/esm/client.js), and client reports are only
//     Sentry's own drop-count bookkeeping, so nothing of ours is lost.
//
//   * Monitoring must never be able to take the money path down. Anything in
//     here that throws — reading the environment, init, setTag, a capture, a
//     flush — is logged with console.error and swallowed: the function keeps
//     booting and answering, and reports keep reaching the function log.
//
// Without a DSN nothing is sent and init never runs. (That is also how the
// crash hid: no local or CI run had a DSN until the HTTP suite's fixture got a
// dummy one.)

import type { Reporter, ReportTags } from "./report.ts";

export type ScopeLike = {
  setTag(key: string, value: string): void;
  setLevel(level: "warning" | "error"): void;
};

// The handful of @sentry/deno calls this file makes.
export type SentryLike = {
  init(options: Record<string, unknown>): unknown;
  setTag(key: string, value: string | undefined): void;
  withScope(callback: (scope: ScopeLike) => void): void;
  captureException(error: unknown): unknown;
  captureMessage(message: string): unknown;
  flush(timeout?: number): PromiseLike<boolean>;
};

export type MonitoringEnv = {
  dsn?: string;
  environment?: string;
  region?: string;
  executionId?: string;
};

type Log = (...parts: unknown[]) => void;

const defaultLog: Log = (...parts) => console.error(...parts);

// Runs once, at module load. Takes the environment as a thunk so that reading
// it happens inside the same try as init.
export function startMonitoring(
  sentry: SentryLike,
  readEnv: () => MonitoringEnv,
  log: Log = defaultLog,
): { enabled: boolean } {
  try {
    const env = readEnv();
    if (!env.dsn) return { enabled: false };
    sentry.init({
      dsn: env.dsn,
      // Supabase's guide: Deno.serve isn't instrumented, so there is no
      // per-request scope to keep integrations honest — tags go on each
      // report's own scope instead.
      defaultIntegrations: false,
      // See the top of this file: the timer this starts kills the worker.
      sendClientReports: false,
      // Errors only. Tracing a handful of webhook calls a day isn't worth the
      // free plan's quota.
      tracesSampleRate: 0,
      // Keeps sandbox purchases apart from real ones in the Sentry UI.
      environment: env.environment ?? "unknown",
    });
    sentry.setTag("region", env.region);
    sentry.setTag("execution_id", env.executionId);
    return { enabled: true };
  } catch (e) {
    log("[sentry] init failed; monitoring is off for this worker:", e);
    return { enabled: false };
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

export function createReporter(
  sentry: SentryLike,
  functionName: string,
  monitoring: { enabled: boolean },
  log: Log = defaultLog,
): Reporter {
  // Every report goes to the function log first, Sentry or not: that is where
  // the local stack and the Supabase dashboard show it.
  const logLine = (text: string, tags: ReportTags = {}) =>
    log(`[${functionName}] ${text} ${JSON.stringify(tags)}`);

  // Each report sets its tags inside its own scope and is flushed before the
  // handler returns: the isolate can be frozen once the response is sent.
  const send = async (capture: () => void, level: "warning" | "error" | null, tags: ReportTags) => {
    if (!monitoring.enabled) return;
    try {
      sentry.withScope((scope) => {
        // The reporter's own function name, always: a call site that passed
        // one used to override it, filing create-checkout's errors under
        // sync-purchase (review L6).
        scope.setTag("function", functionName);
        for (const [key, value] of Object.entries(tags)) {
          if (key === "function") continue;
          if (value !== null && value !== undefined) scope.setTag(key, String(value));
        }
        if (level) scope.setLevel(level);
        capture();
      });
      await sentry.flush(2000);
    } catch (e) {
      log(`[${functionName}] [sentry] report failed:`, e);
    }
  };

  return {
    async exception(error, tags = {}) {
      logLine(describe(error), tags);
      await send(() => sentry.captureException(error), null, tags);
    },
    async message(level, message, tags = {}) {
      logLine(`${level}: ${message}`, tags);
      await send(() => sentry.captureMessage(message), level, tags);
    },
  };
}
