// The Sentry-backed Reporter, wired for Deno. The logic — what init is given
// and why, and the rule that a broken Sentry can never stop a function from
// booting or answering — lives in monitoring.ts, where vitest tests it with a
// fake SDK. This file only hands the real one in.
//
// Scoped to the Edge Functions on purpose: this is where a failure costs a
// customer money — a webhook that 500s is someone who paid and got nothing.
// App-wide monitoring is Phase 5.
//
// The static import below is the one module-load step that can't be wrapped
// in a try. A failed import would fail the bundle at deploy, not a worker at
// request time; everything after it is inside startMonitoring's try.

import * as Sentry from "npm:@sentry/deno@11.16.0";
import { createReporter, startMonitoring, type SentryLike } from "./monitoring.ts";
import type { Reporter } from "./report.ts";

// A plain assignment, not a cast, so deno check holds the real SDK to the
// shape monitoring.ts relies on.
const sdk: SentryLike = Sentry;

const monitoring = startMonitoring(sdk, () => ({
  dsn: Deno.env.get("SENTRY_DSN") || undefined,
  environment: Deno.env.get("PADDLE_ENV"),
  region: Deno.env.get("SB_REGION"),
  executionId: Deno.env.get("SB_EXECUTION_ID"),
}));

export function sentryReporter(functionName: string): Reporter {
  return createReporter(sdk, functionName, monitoring);
}
