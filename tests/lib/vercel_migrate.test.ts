import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  deploySteps,
  run,
  smokeTest,
  SUPABASE_CLI,
  webhookUrl,
} from "../../scripts/vercel-migrate.mjs";

// The production build step that ships the database and the Edge Functions
// ahead of the app (vercel.json: `node scripts/vercel-migrate.mjs && next
// build`). Every failure here stops the build, so database, functions and app
// go out together and in that order — or not at all — and nothing here ever
// runs outside a production build.

const PRODUCTION = {
  VERCEL_ENV: "production",
  SUPABASE_DB_URL: "postgresql://postgres.ref:pw@pooler.example:5432/postgres",
  SUPABASE_ACCESS_TOKEN: "sbp_test_token_not_real",
  SUPABASE_PROJECT_REF: "abcdefghijklmnopqrst",
};

describe("deploySteps", () => {
  it("does nothing outside a production build", () => {
    for (const VERCEL_ENV of ["preview", "development", undefined]) {
      const plan = deploySteps({ ...PRODUCTION, VERCEL_ENV });
      expect(plan.steps).toEqual([]);
      expect(plan.skip).toMatch(/production deploys only/);
    }
  });

  // Migrations first: the functions call apply_paddle_event, which only exists
  // once its migration has run. Two different --yes: the leading one is npx's
  // (install without asking), the trailing one the CLI's — 3.x says a hosted
  // change accepts only that flag or SUPABASE_YES as confirmation, and nobody
  // is at a build's keyboard to give one.
  it("pushes migrations, then deploys the functions, in that order", () => {
    const plan = deploySteps(PRODUCTION);
    expect(plan.error).toBeUndefined();
    expect(plan.steps.map((s) => s.args)).toEqual([
      ["--yes", SUPABASE_CLI, "db", "push", "--db-url", PRODUCTION.SUPABASE_DB_URL, "--yes"],
      [
        "--yes",
        SUPABASE_CLI,
        "functions",
        "deploy",
        "--use-api",
        "--project-ref",
        PRODUCTION.SUPABASE_PROJECT_REF,
        "--yes",
      ],
    ]);
  });

  // The CLI reads SUPABASE_ACCESS_TOKEN from the environment by itself; on the
  // command line it could end up in a build log.
  it("keeps the access token off the command line", () => {
    const args = deploySteps(PRODUCTION).steps.flatMap((s) => s.args);
    expect(args).not.toContain(PRODUCTION.SUPABASE_ACCESS_TOKEN);
  });

  it("refuses a production build that is missing any of its variables", () => {
    for (const name of ["SUPABASE_DB_URL", "SUPABASE_ACCESS_TOKEN", "SUPABASE_PROJECT_REF"]) {
      const plan = deploySteps({ ...PRODUCTION, [name]: undefined });
      expect(plan.steps, name).toEqual([]);
      expect(plan.error).toContain(name);
    }
  });

  // The same CLI the test workflow boots, so what deploys is what was tested —
  // and an exact version, so a new CLI major (3.x already deprecates
  // `--db-url`; 4.x removes it) can't break a deploy of unchanged code.
  it("pins the same exact CLI version as CI", () => {
    expect(SUPABASE_CLI).toMatch(/^supabase@\d+\.\d+\.\d+$/);
    const workflow = readFileSync(new URL("../../.github/workflows/test.yml", import.meta.url), "utf8");
    const ciVersion = /uses: supabase\/setup-cli@v1\s+with:\s+version: (\S+)/.exec(workflow)?.[1];
    expect(SUPABASE_CLI).toBe(`supabase@${ciVersion}`);
  });
});

const answers = { ok: true } as const;

describe("run", () => {
  it("runs every step, checks the webhook, and succeeds", async () => {
    const ran: string[][] = [];
    let checked = 0;
    const code = await run(
      PRODUCTION,
      (args) => {
        ran.push(args);
      },
      () => {},
      async () => {
        checked++;
        return answers;
      },
    );
    expect(code).toBe(0);
    expect(ran).toHaveLength(2);
    expect(checked).toBe(1);
  });

  it("stops at the first failing step and fails the build", async () => {
    const ran: string[][] = [];
    let checked = 0;
    const code = await run(
      PRODUCTION,
      (args) => {
        ran.push(args);
        throw new Error("db push failed");
      },
      () => {},
      async () => {
        checked++;
        return answers;
      },
    );
    expect(code).toBe(1);
    // Functions never deploy against a database whose migration didn't apply.
    expect(ran).toHaveLength(1);
    expect(checked).toBe(0);
  });

  // Review L5. On 2026-11-30 every request to all three functions answered
  // 500 WORKER_ERROR, a junk POST included — and the deploy had succeeded, so
  // the build noticed nothing.
  it("fails the build when the deployed webhook doesn't answer", async () => {
    const code = await run(
      PRODUCTION,
      () => {},
      () => {},
      async () => ({ ok: false, detail: "HTTP 500" }),
    );
    expect(code).toBe(1);
  });

  it("fails without running anything when misconfigured", async () => {
    const ran: string[][] = [];
    const code = await run({ ...PRODUCTION, SUPABASE_PROJECT_REF: undefined }, (args) => {
      ran.push(args);
    }, () => {}, async () => answers);
    expect(code).toBe(1);
    expect(ran).toEqual([]);
  });

  it("succeeds without running anything outside production", async () => {
    const ran: string[][] = [];
    let checked = 0;
    const code = await run({ VERCEL_ENV: "preview" }, (args) => {
      ran.push(args);
    }, () => {}, async () => {
      checked++;
      return answers;
    });
    expect(code).toBe(0);
    expect(ran).toEqual([]);
    expect(checked).toBe(0);
  });
});

// An unsigned POST is the one request that proves the webhook is alive without
// touching any data: the handler must boot, read its secret and refuse it with
// 401. Anything else — 500 WORKER_ERROR, 503 BOOT_ERROR, 500 misconfigured, no
// answer — is a webhook that would refuse every real Paddle event.
describe("smokeTest", () => {
  // A 401 answers with the handler's own body, as paddle-webhook does.
  function fakeFetch(answersInOrder: (number | Error | Response)[]) {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const fetch = async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      const next = answersInOrder[Math.min(calls.length - 1, answersInOrder.length - 1)];
      if (next instanceof Error) throw next;
      if (next instanceof Response) return next;
      const body = next === 401 ? { error: "invalid signature" } : {};
      return new Response(JSON.stringify(body), { status: next });
    };
    return { fetch: fetch as typeof globalThis.fetch, calls };
  }
  const noSleep = async () => {};

  it("posts an unsigned request to the project's webhook and passes on a 401", async () => {
    const f = fakeFetch([401]);

    const result = await smokeTest(PRODUCTION, { fetch: f.fetch, sleep: noSleep, log: () => {} });

    expect(result).toEqual({ ok: true });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].url).toBe("https://abcdefghijklmnopqrst.supabase.co/functions/v1/paddle-webhook");
    expect(f.calls[0].init?.method).toBe("POST");
    expect(new Headers(f.calls[0].init?.headers).has("paddle-signature")).toBe(false);
  });

  // A new version can take a few seconds to serve, and a cold start can fail
  // once; a webhook that is really broken fails every time.
  it("tries again before giving up", async () => {
    const f = fakeFetch([503, new Error("fetch failed"), 401]);

    expect(await smokeTest(PRODUCTION, { fetch: f.fetch, sleep: noSleep, log: () => {} })).toEqual({ ok: true });
    expect(f.calls).toHaveLength(3);
  });

  it("fails with what the webhook last answered", async () => {
    const f = fakeFetch([500]);

    const result = await smokeTest(PRODUCTION, { fetch: f.fetch, sleep: noSleep, log: () => {} });

    expect(result).toEqual({ ok: false, detail: "HTTP 500" });
    expect(f.calls.length).toBeGreaterThan(1);
  });

  // The gateway refuses with 401 too, when a function verifies JWTs. If the
  // webhook's verify_jwt = false were ever lost, that 401 would look like a
  // pass while every Paddle delivery — which carries no JWT — was refused.
  it("doesn't take the gateway's 401 for the webhook's", async () => {
    const gateway = () =>
      new Response(JSON.stringify({ code: 401, message: "Missing authorization header" }), { status: 401 });
    const f = fakeFetch([gateway()]);
    let n = 0;
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      n++;
      await f.fetch(url, init);
      return gateway();
    }) as typeof globalThis.fetch;

    const result = await smokeTest(PRODUCTION, { fetch, sleep: noSleep, log: () => {} });

    expect(result.ok).toBe(false);
    expect(result.detail).toMatch(/401/);
    expect(n).toBeGreaterThan(1);
  });

  it("names the hosted project's functions URL", () => {
    expect(webhookUrl("abcdefghijklmnopqrst")).toBe(
      "https://abcdefghijklmnopqrst.supabase.co/functions/v1/paddle-webhook",
    );
  });
});
