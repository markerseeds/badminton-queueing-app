import { describe, expect, it } from "vitest";
import {
  createReporter,
  startMonitoring,
  type SentryLike,
} from "../../supabase/functions/_shared/monitoring.ts";

// How the Edge Functions start and use Sentry, with the SDK passed in so a
// fake stands in for it here.
//
// Two properties, both learned in production on 2026-11-30:
//   * Sentry.init's client-report timer crashes the worker on Supabase's
//     hosted runtime (Deno.unrefTimer: "TypeError: expected f64"), and it ran
//     at module load — so every request to all three functions answered 500
//     WORKER_ERROR, a junk POST included. Client reports are off.
//   * Monitoring must never be able to take the money path down. Whatever
//     throws in Sentry — init, an env read, a capture, a flush — is logged and
//     swallowed; the function keeps answering, and reports keep reaching the
//     function log.

function fakeSentry(overrides: Partial<SentryLike> = {}) {
  const calls: string[] = [];
  const initOptions: Record<string, unknown>[] = [];
  const tags: Record<string, string | undefined> = {};
  const sentry: SentryLike = {
    init: (options) => {
      calls.push("init");
      initOptions.push(options);
    },
    setTag: (key, value) => {
      tags[key] = value;
    },
    withScope: (callback) => {
      calls.push("withScope");
      callback({
        setTag: (key, value) => calls.push(`scope.tag:${key}=${value}`),
        setLevel: (level) => calls.push(`scope.level:${level}`),
      });
    },
    captureException: (error) => {
      calls.push(`captureException:${error instanceof Error ? error.message : String(error)}`);
    },
    captureMessage: (message) => {
      calls.push(`captureMessage:${message}`);
    },
    flush: async (timeout) => {
      calls.push(`flush:${timeout}`);
      return true;
    },
    ...overrides,
  };
  return { sentry, calls, initOptions, tags };
}

function logger() {
  const lines: string[] = [];
  return { lines, log: (...parts: unknown[]) => void lines.push(parts.map(String).join(" ")) };
}

const ENV = {
  dsn: "https://public@127.0.0.1:9/0",
  environment: "sandbox",
  region: "ap-southeast-1",
  executionId: "exec-1",
};

describe("startMonitoring", () => {
  // The fix itself. sendClientReports defaults to true in @sentry/deno, and
  // with it init starts a setInterval and hands it to Deno.unrefTimer — the
  // call Supabase's runtime rejects.
  it("initialises Sentry without the client-report timer or default integrations", () => {
    const f = fakeSentry();
    const result = startMonitoring(f.sentry, () => ENV, logger().log);

    expect(result).toEqual({ enabled: true });
    expect(f.initOptions).toHaveLength(1);
    expect(f.initOptions[0]).toMatchObject({
      dsn: ENV.dsn,
      sendClientReports: false,
      defaultIntegrations: false,
      tracesSampleRate: 0,
      environment: "sandbox",
    });
    expect(f.tags).toEqual({ region: "ap-southeast-1", execution_id: "exec-1" });
  });

  it("stays off without a DSN, and never calls init", () => {
    const f = fakeSentry();
    expect(startMonitoring(f.sentry, () => ({ ...ENV, dsn: undefined }), logger().log)).toEqual({
      enabled: false,
    });
    expect(f.calls).toEqual([]);
  });

  // The production failure, reproduced in miniature: init throws at module
  // load. The worker must still boot.
  it("survives an init that throws, logging why monitoring is off", () => {
    const f = fakeSentry({
      init: () => {
        throw new TypeError("expected f64");
      },
    });
    const out = logger();

    expect(() => startMonitoring(f.sentry, () => ENV, out.log)).not.toThrow();
    expect(startMonitoring(f.sentry, () => ENV, out.log)).toEqual({ enabled: false });
    expect(out.lines[0]).toMatch(/expected f64/);
  });

  it("survives an environment that can't be read", () => {
    const out = logger();
    const result = startMonitoring(
      fakeSentry().sentry,
      () => {
        throw new Error("env denied");
      },
      out.log,
    );
    expect(result).toEqual({ enabled: false });
    expect(out.lines[0]).toMatch(/env denied/);
  });
});

describe("createReporter", () => {
  it("reports in its own scope, tagged, and flushes before returning", async () => {
    const f = fakeSentry();
    const reporter = createReporter(f.sentry, "paddle-webhook", { enabled: true }, logger().log);

    await reporter.message("error", "apply_paddle_event failed", { event_id: "evt_1", sqlstate: null });

    expect(f.calls).toEqual([
      "withScope",
      "scope.tag:function=paddle-webhook",
      "scope.tag:event_id=evt_1",
      "scope.level:error",
      "captureMessage:apply_paddle_event failed",
      "flush:2000",
    ]);
  });

  // Review L6. sync.ts tagged its reports function=sync-purchase even when
  // create-checkout ran it, and a call site's tag used to win — so filtering
  // Sentry on create-checkout missed them. The reporter knows which function
  // it belongs to; a call site can't say otherwise.
  it("keeps its own function name when a call site passes another", async () => {
    const f = fakeSentry();
    const reporter = createReporter(f.sentry, "create-checkout", { enabled: true }, logger().log);

    await reporter.exception(new Error("boom"), { function: "sync-purchase", transaction_id: "txn_1" });

    expect(f.calls).toContain("scope.tag:function=create-checkout");
    expect(f.calls).not.toContain("scope.tag:function=sync-purchase");
    expect(f.calls).toContain("scope.tag:transaction_id=txn_1");
  });

  it("sends nothing to Sentry while monitoring is off, but still logs", async () => {
    const f = fakeSentry();
    const out = logger();
    const reporter = createReporter(f.sentry, "create-checkout", { enabled: false }, out.log);

    await reporter.exception(new Error("boom"), { user_id: "u-1" });

    expect(f.calls).toEqual([]);
    expect(out.lines.join("\n")).toMatch(/create-checkout.*boom/s);
  });

  // A report is made while a request is being answered; if it could throw,
  // a broken Sentry would turn a refused signature into a 500 — or a 500 into
  // a crash.
  it("never lets a failing capture or flush escape", async () => {
    for (const broken of [
      {
        captureException: () => {
          throw new Error("capture broke");
        },
      },
      { flush: async () => Promise.reject(new Error("flush broke")) },
    ] as Partial<SentryLike>[]) {
      const out = logger();
      const reporter = createReporter(fakeSentry(broken).sentry, "sync-purchase", { enabled: true }, out.log);

      await expect(reporter.exception(new Error("original"))).resolves.toBeUndefined();
      expect(out.lines.join("\n")).toMatch(/broke/);
    }
  });
});
