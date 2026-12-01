import { describe, expect, it } from "vitest";
import {
  handleCreateCheckout,
  type CheckoutDeps,
  type CheckoutUser,
} from "../../supabase/functions/_shared/checkout.ts";
import { IncompleteCheckError, type SyncResult } from "../../supabase/functions/_shared/sync.ts";
import type { Reporter, ReportTags } from "../../supabase/functions/_shared/report.ts";
import { PaddleApiError } from "../../supabase/functions/_shared/paddleApi.ts";

// create-checkout, with every dependency a recorder. The server — not the
// browser — creates the Paddle transaction, so that the refusals happen BEFORE
// anyone pays: an anonymous account can never hold Pro (Phase 3b's invariant,
// enforced in Postgres), and an account that already has it would be paying
// twice for one unlock. Both are cheaper to refuse here than to refund.

const REAL: CheckoutUser = {
  id: "11111111-1111-4111-8111-111111111111",
  email: "sam@example.com",
  emailVerified: true,
  isAnonymous: false,
};

const NOTHING_FOUND: SyncResult = { plan: "free", processing: false, open: [] };

function request(opts: { token?: string | null; method?: string } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.token !== null) headers.authorization = `Bearer ${opts.token ?? "user-jwt"}`;
  return new Request("http://localhost/functions/v1/create-checkout", {
    method: opts.method ?? "POST",
    headers,
  });
}

function setup(overrides: Partial<CheckoutDeps> = {}, user: CheckoutUser | null = REAL) {
  const calls: string[] = [];
  const pending: unknown[] = [];
  const reports: { level: string; text: string; tags: ReportTags }[] = [];
  const reporter: Reporter = {
    async exception(error, tags = {}) {
      reports.push({
        level: "exception",
        text: error instanceof Error ? error.message : String(error),
        tags,
      });
    },
    async message(level, text, tags = {}) {
      reports.push({ level, text, tags });
    },
  };
  const deps: CheckoutDeps = {
    priceId: "pri_pro",
    appName: "badminton-queue",
    reporter,
    getUser: async (token) => {
      calls.push(`getUser:${token}`);
      return user;
    },
    accountPlan: async () => {
      calls.push("accountPlan");
      return "free";
    },
    claimCheckout: async () => {
      calls.push("claim");
      return true;
    },
    releaseCheckout: async () => {
      calls.push("release");
    },
    reconcile: async (): Promise<SyncResult> => {
      calls.push("reconcile");
      return NOTHING_FOUND;
    },
    cancelTransaction: async (id) => {
      calls.push(`cancel:${id}`);
    },
    findOrCreateCustomer: async (email) => {
      calls.push(`customer:${email}`);
      return "ctm_1";
    },
    createTransaction: async (input) => {
      calls.push(`transaction:${input.priceId}:${input.customerId}`);
      return { id: "txn_new" };
    },
    insertPending: async (row) => {
      calls.push("insertPending");
      pending.push(row);
    },
    ...overrides,
  };
  return { deps, calls, pending, reports };
}

describe("handleCreateCheckout", () => {
  it("creates a transaction for the buyer's verified email and records it as pending", async () => {
    const t = setup();

    const res = await handleCreateCheckout(request(), t.deps);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ transactionId: "txn_new" });
    expect(t.calls).toEqual([
      "getUser:user-jwt",
      "accountPlan",
      "claim",
      "reconcile",
      "customer:sam@example.com",
      "transaction:pri_pro:ctm_1",
      "insertPending",
      "release",
    ]);
    expect(t.pending).toEqual([
      {
        user_id: REAL.id,
        provider_transaction_id: "txn_new",
        provider_customer_id: "ctm_1",
        price_id: "pri_pro",
      },
    ]);
    // The browser calls this cross-origin.
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("puts the buyer and the app in custom_data", async () => {
    let customData: unknown;
    const t = setup({
      createTransaction: async (input) => {
        customData = input.customData;
        return { id: "txn_new" };
      },
    });

    await handleCreateCheckout(request(), t.deps);

    expect(customData).toEqual({ user_id: REAL.id, app: "badminton-queue" });
  });

  it("answers the CORS preflight", async () => {
    const t = setup();
    const res = await handleCreateCheckout(request({ method: "OPTIONS" }), t.deps);
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-headers")).toMatch(/authorization/);
    expect(t.calls).toEqual([]);
  });

  it("refuses a caller with no token, or one that isn't a user", async () => {
    const noToken = setup();
    expect((await handleCreateCheckout(request({ token: null }), noToken.deps)).status).toBe(401);
    expect(noToken.calls).toEqual([]);

    const unknown = setup({}, null);
    const res = await handleCreateCheckout(request(), unknown.deps);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: "unauthenticated" });
  });

  it("refuses an anonymous account before anything is created", async () => {
    const t = setup({}, { ...REAL, email: null, emailVerified: false, isAnonymous: true });

    const res = await handleCreateCheckout(request(), t.deps);

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "anonymous" });
    expect(t.calls).toEqual(["getUser:user-jwt"]);
  });

  // The Paddle customer is keyed on the account's email, so that email has to
  // be one the account actually controls.
  it("refuses an account with no verified email", async () => {
    const t = setup({}, { ...REAL, emailVerified: false });

    const res = await handleCreateCheckout(request(), t.deps);

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "no_verified_email" });
    expect(t.calls).toEqual(["getUser:user-jwt"]);
  });

  it("refuses an account that already has Pro — one unlock per account", async () => {
    const t = setup({
      accountPlan: async () => {
        t.calls.push("accountPlan");
        return "pro";
      },
    });

    const res = await handleCreateCheckout(request(), t.deps);

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "already_pro" });
    expect(t.calls).toEqual(["getUser:user-jwt", "accountPlan"]);
  });

  // The double-charge this exists to prevent: the webhook for a payment that
  // went through is late or lost, the buyer sees no Pro, and taps Buy again.
  // Checking their pending transactions with Paddle first finds the payment.
  it("finds a payment whose webhook never arrived instead of charging again", async () => {
    const t = setup({
      reconcile: async () => {
        t.calls.push("reconcile");
        return { plan: "pro", processing: false, open: [] };
      },
    });

    const res = await handleCreateCheckout(request(), t.deps);

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "already_pro" });
    expect(t.calls).not.toContain("insertPending");
    expect(t.calls.at(-1)).toBe("release");
  });

  it("refuses while an earlier payment is still being processed", async () => {
    const t = setup({
      reconcile: async () => ({ plan: "free", processing: true, open: [] }),
    });

    const res = await handleCreateCheckout(request(), t.deps);

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "payment_processing" });
  });

  // Review L3: fail closed. If the earlier payments can't be confirmed — Paddle
  // timed out, or a completed one couldn't be applied — a new checkout could be
  // a second charge, so none is opened.
  it("answers 503 and opens nothing when it can't confirm an earlier payment", async () => {
    const t = setup({
      reconcile: async () => {
        throw new IncompleteCheckError("Paddle timed out on txn_earlier");
      },
    });

    const res = await handleCreateCheckout(request(), t.deps);

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "payment_unconfirmed" });
    expect(t.calls).not.toContain("customer:sam@example.com");
    expect(t.pending).toEqual([]);
    expect(t.reports[0]).toMatchObject({ level: "exception" });
    expect(t.calls.at(-1)).toBe("release");
  });

  // Review L4. Every tap of Buy used to create a new transaction, and each
  // abandoned one stayed payable at its checkout URL. The newest one still open
  // is handed back instead, and the others are cancelled.
  describe("an earlier checkout still open to pay", () => {
    it("is reused instead of creating another", async () => {
      const t = setup({
        reconcile: async () => ({
          plan: "free",
          processing: false,
          open: [{ id: "txn_open", sellsPrice: true }],
        }),
      });

      const res = await handleCreateCheckout(request(), t.deps);

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ transactionId: "txn_open" });
      expect(t.calls).not.toContain("customer:sam@example.com");
      expect(t.pending).toEqual([]);
    });

    it("is the newest one, and the older ones are cancelled", async () => {
      const t = setup({
        reconcile: async () => ({
          plan: "free",
          processing: false,
          open: [
            { id: "txn_newer", sellsPrice: true },
            { id: "txn_older", sellsPrice: true },
          ],
        }),
      });

      const res = await handleCreateCheckout(request(), t.deps);

      expect(await res.json()).toEqual({ transactionId: "txn_newer" });
      expect(t.calls).toContain("cancel:txn_older");
      expect(t.calls).not.toContain("cancel:txn_newer");
    });

    // A checkout opened before a price change would sell the old price.
    it("is cancelled and replaced when it sells a price this app no longer does", async () => {
      const t = setup({
        reconcile: async () => ({
          plan: "free",
          processing: false,
          open: [{ id: "txn_retired_price", sellsPrice: false }],
        }),
      });

      const res = await handleCreateCheckout(request(), t.deps);

      expect(await res.json()).toEqual({ transactionId: "txn_new" });
      expect(t.calls).toContain("cancel:txn_retired_price");
      expect(t.calls).toContain("insertPending");
    });

    it("doesn't stop the checkout when an old one can't be cancelled", async () => {
      const t = setup({
        reconcile: async () => ({
          plan: "free",
          processing: false,
          open: [
            { id: "txn_newer", sellsPrice: true },
            { id: "txn_older", sellsPrice: true },
          ],
        }),
        cancelTransaction: async () => {
          throw new PaddleApiError(400, "transaction_status_invalid", "cannot cancel");
        },
      });

      const res = await handleCreateCheckout(request(), t.deps);

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ transactionId: "txn_newer" });
      expect(t.reports[0]).toMatchObject({ level: "exception" });
    });
  });

  // Review L4, two tabs: both would find nothing open and both create a
  // transaction. The per-account lease makes the second wait; its retry then
  // reuses the first's transaction.
  describe("two checkouts at once", () => {
    it("tells the second to try again, starting nothing", async () => {
      const t = setup({
        claimCheckout: async () => {
          t.calls.push("claim");
          return false;
        },
      });

      const res = await handleCreateCheckout(request(), t.deps);

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: "checkout_in_progress" });
      expect(t.calls).toEqual(["getUser:user-jwt", "accountPlan", "claim"]);
    });

    it("lets the lease go when the checkout fails", async () => {
      const t = setup({
        createTransaction: async () => {
          throw new PaddleApiError(400, "bad_request", "price is archived");
        },
      });

      const res = await handleCreateCheckout(request(), t.deps);

      expect(res.status).toBe(502);
      expect(t.calls.at(-1)).toBe("release");
    });

    it("answers 500 when the lease can't be claimed at all", async () => {
      const t = setup({
        claimCheckout: async () => {
          throw new Error("database unreachable");
        },
      });

      const res = await handleCreateCheckout(request(), t.deps);

      expect(res.status).toBe(500);
      expect(t.calls).not.toContain("reconcile");
      expect(t.reports[0]).toMatchObject({ level: "exception", text: "database unreachable" });
    });
  });

  it("answers 502 and reports when Paddle refuses, recording nothing", async () => {
    const t = setup({
      createTransaction: async () => {
        throw new PaddleApiError(400, "bad_request", "price is archived");
      },
    });

    const res = await handleCreateCheckout(request(), t.deps);

    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ code: "provider_error" });
    expect(t.pending).toEqual([]);
    expect(t.reports[0]).toMatchObject({ level: "exception" });
    expect(t.reports[0].text).toMatch(/price is archived/);
  });

  // Without the pending row the webhook still finds the buyer through
  // custom_data, but "Verify purchase" could not — so a checkout that can't be
  // recorded isn't handed to the browser at all.
  it("answers 500 and opens no checkout when the pending row can't be written", async () => {
    const t = setup({
      insertPending: async () => {
        throw new Error("insert failed");
      },
    });

    const res = await handleCreateCheckout(request(), t.deps);

    expect(res.status).toBe(500);
    expect(await res.json()).not.toHaveProperty("transactionId");
    expect(t.reports[0]).toMatchObject({ level: "exception", text: "insert failed" });
  });

  it("answers 500 and reports when no price is configured", async () => {
    const t = setup({ priceId: undefined });

    const res = await handleCreateCheckout(request(), t.deps);

    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ code: "misconfigured" });
    expect(t.reports[0]).toMatchObject({ level: "error" });
  });

  // Review L6: the reporter tags every report with its own function's name.
  it("leaves the function tag to the reporter", async () => {
    for (const overrides of [
      { priceId: undefined },
      {
        insertPending: async () => {
          throw new Error("insert failed");
        },
      },
    ] as Partial<CheckoutDeps>[]) {
      const t = setup(overrides);
      await handleCreateCheckout(request(), t.deps);
      expect(t.reports).toHaveLength(1);
      expect(t.reports[0].tags).not.toHaveProperty("function");
    }
  });
});
