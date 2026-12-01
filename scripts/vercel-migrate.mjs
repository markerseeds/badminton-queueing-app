// Ships the database and the Edge Functions during Vercel *production* builds
// only, ahead of the app.
//
// Runs before `next build` (see vercel.json buildCommand). Preview and local
// builds skip it entirely, so they never touch the production project. Each
// step that fails aborts the build, so database, functions and app always ship
// together and in that order — the functions call apply_paddle_event, which
// only exists once its migration has run, and the app calls the functions.
//
// Requires (Vercel → Settings → Environment Variables, Production scope):
//   SUPABASE_DB_URL       — the Supabase "Session pooler" connection string
//                           (Settings → Database → Connection string), with
//                           the database password. The session pooler works
//                           over IPv4, which the Vercel build environment needs.
//   SUPABASE_ACCESS_TOKEN — a personal access token (Account → Access Tokens),
//                           which `functions deploy` needs. Read by the CLI from
//                           the environment; never put on the command line.
//   SUPABASE_PROJECT_REF  — the project's reference id (the subdomain of its
//                           supabase.co URL).
//
// The functions' own secrets (PADDLE_*, SENTRY_DSN) are NOT deployed from here:
// they are set once by hand with `supabase secrets set`, and a build never
// pushes them. See supabase/functions/.env.example.
//
// After deploying, it checks the webhook actually answers (smokeTest below) and
// fails the build if it doesn't. The functions are live by then either way —
// so if this fails, the fix is redeploying a commit that works (which deploys
// that commit's functions), not Vercel's Instant Rollback, which only reverts
// the app. See docs/runbooks/payments.md.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

// Pinned, and to the same version the test workflow boots
// (.github/workflows/test.yml) — tests/lib/vercel_migrate.test.ts fails if the
// two drift. Unpinned, `npx supabase` resolves to whatever is newest on the day
// of the deploy: 3.x already deprecates `--db-url`, and 4.x removes it, which
// would break a deploy of unchanged code. Bump both together, on purpose.
export const SUPABASE_CLI = "supabase@3.3.0";

const REQUIRED = ["SUPABASE_DB_URL", "SUPABASE_ACCESS_TOKEN", "SUPABASE_PROJECT_REF"];

export function deploySteps(env) {
  const vercelEnv = env.VERCEL_ENV ?? "local";
  if (vercelEnv !== "production") {
    return {
      steps: [],
      skip: `VERCEL_ENV=${vercelEnv} — skipping migrations and functions (production deploys only).`,
    };
  }

  const missing = REQUIRED.filter((name) => !env[name]);
  if (missing.length > 0) {
    return {
      steps: [],
      error:
        `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not set. Add ` +
        "them in Vercel → Settings → Environment Variables (Production); see the " +
        "header of scripts/vercel-migrate.mjs for where each comes from.",
    };
  }

  // Two different --yes in each command: the leading one is npx's (install the
  // pinned CLI without asking), the trailing one the CLI's own. CLI 3.x accepts
  // only that flag (or SUPABASE_YES) as confirmation for a change to a hosted
  // project, and nobody is at a build's keyboard to give one.
  return {
    steps: [
      {
        label: "Applying Supabase migrations to production",
        args: ["--yes", SUPABASE_CLI, "db", "push", "--db-url", env.SUPABASE_DB_URL, "--yes"],
      },
      {
        // --use-api bundles on Supabase's side: the Vercel build has no Docker.
        // It deploys every function under supabase/functions, with the
        // [functions.*] settings (verify_jwt) from supabase/config.toml.
        label: "Deploying Edge Functions",
        args: [
          "--yes",
          SUPABASE_CLI,
          "functions",
          "deploy",
          "--use-api",
          "--project-ref",
          env.SUPABASE_PROJECT_REF,
          "--yes",
        ],
      },
    ],
  };
}

function npx(args) {
  execFileSync("npx", args, { stdio: "inherit" });
}

export function webhookUrl(projectRef) {
  return `https://${projectRef}.supabase.co/functions/v1/paddle-webhook`;
}

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Review L5. On 2026-11-30 every request to all three functions answered 500
// WORKER_ERROR — a junk POST included — after a deploy that had succeeded, and
// nothing noticed. An unsigned POST is the one request that proves the webhook
// works without touching any data: the function has to boot, read its secret
// and refuse it, 401 "invalid signature". Anything else (500 WORKER_ERROR, 503
// BOOT_ERROR, 500 "misconfigured" for a missing secret, no answer) is a webhook
// that would refuse every real Paddle event — and so is a 401 from the gateway
// rather than the handler, which is what losing the webhook's verify_jwt =
// false would look like. It goes to the function's log only, never to Sentry,
// so a deploy doesn't raise an alert.
//
// A few tries, a few seconds apart, after a pause: a new version can take a
// moment to serve and a cold start can stumble once, but a broken one fails
// every time.
export async function smokeTest(
  env,
  { fetch = globalThis.fetch, sleep = realSleep, log = console.log, attempts = 6, delayMs = 5000 } = {},
) {
  const url = webhookUrl(env.SUPABASE_PROJECT_REF);
  let last = "no answer";
  await sleep(delayMs);
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ smoke_test: "unsigned, so it must be refused" }),
        signal: AbortSignal.timeout(10_000),
      });
      const body = await res.json().catch(() => null);
      if (res.status === 401 && body?.error === "invalid signature") return { ok: true };
      last = `HTTP ${res.status}${res.status === 401 ? " (not from the webhook's handler)" : ""}`;
    } catch (e) {
      last = e instanceof Error ? e.message : String(e);
    }
    log(`[migrate] paddle-webhook answered ${last} (try ${attempt} of ${attempts})`);
    if (attempt < attempts) await sleep(delayMs);
  }
  return { ok: false, detail: last };
}

// Returns the process exit code. `exec`, `log` and `check` are injectable so
// the order, the stop-on-first-failure rule and the smoke test are testable
// without running or fetching anything.
export async function run(env, exec = npx, log = console.log, check = smokeTest) {
  const plan = deploySteps(env);
  if (plan.skip) {
    log(`[migrate] ${plan.skip}`);
    return 0;
  }
  if (plan.error) {
    console.error(`[migrate] ${plan.error}`);
    return 1;
  }

  for (const step of plan.steps) {
    log(`[migrate] ${step.label}…`);
    try {
      exec(step.args);
    } catch {
      console.error(`[migrate] "${step.label}" failed — aborting the build.`);
      return 1;
    }
  }

  log("[migrate] Checking the deployed webhook answers…");
  const smoke = await check(env, { log });
  if (!smoke.ok) {
    console.error(
      `[migrate] paddle-webhook didn't refuse an unsigned request with 401 (last: ${smoke.detail}). ` +
        "The functions are deployed but not working, so the build is failing. Redeploy the last " +
        "commit that worked — that deploys its functions too; Instant Rollback would only revert " +
        "the app — and read the function's logs in the Supabase dashboard.",
    );
    return 1;
  }
  log("[migrate] Database and Edge Functions are up to date, and the webhook answers.");
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.env).then((code) => process.exit(code));
}
