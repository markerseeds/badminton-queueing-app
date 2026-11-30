import { describe, expect, it } from "vitest";
import {
  handleSyncPurchase,
  IncompleteCheckError,
  syncPendingPurchases,
  type SyncDeps,
} from "../../supabase/functions/_shared/sync.ts";
import { syncEventFor } from "../../supabase/functions/_shared/paddleEvents.ts";
import { PaddleApiError } from "../../supabase/functions/_shared/paddleApi.ts";
import type { ApplyResult } from "../../supabase/functions/_shared/webhook.ts";
import type { Reporter } from "../../supabase/functions/_shared/report.ts";
import { loadFixture } from "../helpers/paddle";

// "Verify purchase": for each of the caller's pending purchases, ask Paddle
// what became of the transaction, and feed the completed ones through the same
// apply_paddle_event a webhook would. It is the recovery path for a webhook
// that never arrived — a wrong secret, an outage longer than Paddle's retries —
// and create-checkout runs it first so a buyer whose payment went through is
// never charged a second time.

const USER = "22222222-2222-4222-8222-222222222222";

type Tx = ReturnType<typeof loadFixture>["data"];

function transaction(id: string, status: string, edit?: (tx: Tx) => void) {
  const tx = loadFixture("transaction.completed").data;
  tx.id = id;
  tx.status = status;
  edit?.(tx);
  return tx;
}

function setup(statuses: Record<string, string | Error | Tx>, overrides: Partial<SyncDeps> = {}) {
  const applied: unknown[] = [];
  const reports: { level: string; text: string }[] = [];
  const reporter: Reporter = {
    async exception(error) {
      reports.push({ level: "exception", text: error instanceof Error ? error.message : String(error) });
    },
    async message(level, text) {
      reports.push({ level, text });
    },
  };
  let plan: "free" | "pro" = "free";
  const deps: SyncDeps = {
    priceId: "pri_01jh8sx0pro0un1ock0one0time",
    reporter,
    listPending: async () => Object.keys(statuses).map((id) => ({ provider_transaction_id: id })),
    getTransaction: async (id) => {
      const s = statuses[id];
      if (s instanceof Error) throw s;
      return typeof s === "string" ? transaction(id, s) : s;
    },
    applyEvent: async (event): Promise<ApplyResult> => {
      applied.push(event);
      plan = "pro";
      return { outcome: "applied", event_id: (event as { event_id: string }).event_id, plan: "pro" };
    },
    accountPlan: async () => plan,
    ...overrides,
  };
  return { deps, applied, reports };
}

describe("syncPendingPurchases", () => {
  it("applies a completed transaction through apply_paddle_event", async () => {
    const t = setup({ txn_paid: "completed" });

    const result = await syncPendingPurchases(USER, t.deps);

    expect(t.applied).toEqual([syncEventFor(transaction("txn_paid", "completed"))]);
    expect(result).toEqual({ plan: "pro", processing: false, open: [] });
  });

  it("leaves a transaction that hasn't been paid alone", async () => {
    const t = setup({ txn_open: "ready", txn_draft: "draft", txn_gone: "canceled" });

    const result = await syncPendingPurchases(USER, t.deps);

    expect(t.applied).toEqual([]);
    expect(result).toMatchObject({ plan: "free", processing: false });
  });

  // What create-checkout reuses rather than opening another transaction
  // (review L4): still payable, newest first — the order listPending gives —
  // and whether it sells today's price.
  it("lists the transactions still open to pay, and whether they sell the price", async () => {
    const t = setup({
      txn_newest: "ready",
      txn_old_price: transaction("txn_old_price", "draft", (tx) => {
        (tx.items as { price: { id: string } }[])[0].price.id = "pri_retired";
      }),
      txn_gone: "canceled",
      txn_oldest: "draft",
    });

    const result = await syncPendingPurchases(USER, t.deps);

    expect(result.open).toEqual([
      { id: "txn_newest", sellsPrice: true },
      { id: "txn_old_price", sellsPrice: false },
      { id: "txn_oldest", sellsPrice: true },
    ]);
  });

  // `paid` is the moment between the card being charged and Paddle marking the
  // transaction completed. Nothing to apply yet, but the money has moved — so
  // create-checkout must not start another checkout.
  it("notices a payment that is still being processed", async () => {
    const t = setup({ txn_paying: "paid" });

    const result = await syncPendingPurchases(USER, t.deps);

    expect(t.applied).toEqual([]);
    expect(result.processing).toBe(true);
  });

  // Review L2. Paddle keeps a refunded transaction `completed`; only its
  // adjusted totals say the money went back. With no webhook arriving, a
  // refund made while the purchase was still pending would otherwise be
  // granted Pro by the next "Verify purchase".
  it("skips a completed transaction whose money has all been returned", async () => {
    const refunded = transaction("txn_refunded", "completed", (tx) => {
      const details = tx.details as { adjusted_totals: Record<string, string> };
      details.adjusted_totals = { ...details.adjusted_totals, total: "0", grand_total: "0" };
    });
    const t = setup({ txn_refunded: refunded });

    const result = await syncPendingPurchases(USER, t.deps);

    expect(t.applied).toEqual([]);
    expect(result).toMatchObject({ plan: "free", processing: false });
  });

  it("still applies a completed transaction that was only partly refunded", async () => {
    const partly = transaction("txn_partly", "completed", (tx) => {
      const details = tx.details as { adjusted_totals: Record<string, string> };
      details.adjusted_totals = { ...details.adjusted_totals, total: "2000", grand_total: "2000" };
    });
    const t = setup({ txn_partly: partly });

    expect((await syncPendingPurchases(USER, t.deps)).plan).toBe("pro");
    expect(t.applied).toHaveLength(1);
  });

  it("keeps going when one transaction can't be fetched, and reports it", async () => {
    const t = setup({ txn_broken: new Error("Paddle timed out"), txn_paid: "completed" });

    const result = await syncPendingPurchases(USER, t.deps);

    expect(result).toMatchObject({ plan: "pro" });
    expect(t.applied).toHaveLength(1);
    expect(t.reports).toEqual([{ level: "exception", text: "Paddle timed out" }]);
  });

  it("reports a completed transaction the database refused", async () => {
    const t = setup(
      { txn_paid: "completed" },
      {
        applyEvent: async (event) => ({
          outcome: "failed",
          event_id: (event as { event_id: string }).event_id,
          sqlstate: "23514",
          error: "anonymous",
        }),
      },
    );

    const result = await syncPendingPurchases(USER, t.deps);

    expect(result).toMatchObject({ plan: "free" });
    expect(t.reports[0]).toMatchObject({ level: "error" });
    expect(t.reports[0].text).toMatch(/23514/);
  });

  // A transaction Paddle has never heard of — a sandbox purchase checked
  // against the live API after the switch — wasn't paid there, so there is
  // nothing to find and nothing to report.
  it("passes over a transaction Paddle doesn't know", async () => {
    const t = setup({
      txn_sandbox: new PaddleApiError(404, "entity_not_found", "Transaction not found"),
      txn_paid: "completed",
    });

    const result = await syncPendingPurchases(USER, t.deps);

    expect(result.plan).toBe("pro");
    expect(t.reports).toEqual([]);
  });

  // Review L3. When create-checkout asks, an earlier payment it couldn't
  // confirm must stop a new checkout rather than be skipped: a buyer whose
  // webhook is late, tapping Buy again while Paddle times out, would
  // otherwise be charged twice.
  describe("failing closed, for create-checkout", () => {
    it("refuses to vouch for a check it couldn't finish", async () => {
      const t = setup(
        { txn_broken: new PaddleApiError(429, "too_many_requests", "slow down"), txn_paid: "completed" },
        { failClosed: true },
      );

      const error = await syncPendingPurchases(USER, t.deps).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(IncompleteCheckError);
      expect(t.reports[0]).toMatchObject({ level: "exception" });
    });

    it("refuses when a completed payment couldn't be applied", async () => {
      const t = setup(
        { txn_paid: "completed" },
        {
          failClosed: true,
          applyEvent: async (event) => ({
            outcome: "failed",
            event_id: (event as { event_id: string }).event_id,
            sqlstate: "40P01",
            error: "deadlock detected",
          }),
        },
      );

      await expect(syncPendingPurchases(USER, t.deps)).rejects.toBeInstanceOf(IncompleteCheckError);
      expect(t.reports[0]).toMatchObject({ level: "error" });
    });

    it("still passes over a transaction Paddle doesn't know", async () => {
      const t = setup(
        { txn_sandbox: new PaddleApiError(404, "entity_not_found", "Transaction not found") },
        { failClosed: true },
      );

      expect(await syncPendingPurchases(USER, t.deps)).toEqual({
        plan: "free",
        processing: false,
        open: [],
      });
    });
  });
});

describe("handleSyncPurchase", () => {
  function request(token: string | null = "user-jwt", method = "POST") {
    return new Request("http://localhost/functions/v1/sync-purchase", {
      method,
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
  }

  it("syncs the caller's purchases and answers with their plan", async () => {
    const synced: string[] = [];
    const res = await handleSyncPurchase(request(), {
      reporter: { exception: async () => {}, message: async () => {} },
      getUser: async () => ({ id: USER, email: "sam@example.com", emailVerified: true, isAnonymous: false }),
      sync: async (userId) => {
        synced.push(userId);
        return { plan: "pro", processing: false, open: [] };
      },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ plan: "pro", processing: false });
    expect(synced).toEqual([USER]);
  });

  it("refuses a caller who isn't signed in", async () => {
    for (const getUser of [async () => null]) {
      const res = await handleSyncPurchase(request(), {
        reporter: { exception: async () => {}, message: async () => {} },
        getUser,
        sync: async () => {
          throw new Error("should not sync");
        },
      });
      expect(res.status).toBe(401);
    }
    const res = await handleSyncPurchase(request(null), {
      reporter: { exception: async () => {}, message: async () => {} },
      getUser: async () => null,
      sync: async () => {
        throw new Error("should not sync");
      },
    });
    expect(res.status).toBe(401);
  });

  it("answers the CORS preflight", async () => {
    const res = await handleSyncPurchase(request(null, "OPTIONS"), {
      reporter: { exception: async () => {}, message: async () => {} },
      getUser: async () => null,
      sync: async () => {
        throw new Error("should not sync");
      },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });
});
