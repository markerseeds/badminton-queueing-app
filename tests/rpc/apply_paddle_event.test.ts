import { afterEach, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  accountPlan,
  anonClient,
  anonSignedInClient,
  authedClient,
  countPurchases,
  createTestSession,
  deletePurchases,
  deleteSession,
  deleteUser,
  deleteWebhookEvents,
  getEntitlement,
  getPurchase,
  getSession,
  getWebhookEvent,
  seedPurchase,
  serviceClient,
  type ApplyResult,
} from "../helpers/db";
import {
  adjustmentEvent,
  asStored,
  at,
  completedEvent,
  newAdjustmentId,
  newEventId,
  newTransactionId,
  TEST_PRICE_ID,
  type PaddleEvent,
} from "../helpers/paddle";
import { syncEventFor } from "../../supabase/functions/_shared/paddleEvents.ts";

// Phase 3c: every verified Paddle delivery — and every "Verify purchase" sync —
// goes through this one function, as service_role, which is the webhook's
// position. Pro is DERIVED from purchases rather than switched on and off:
// `plan = 'pro'` whenever the account holds at least one purchase that is
// completed and not refunded. So the tests below drive events and then assert
// on the plan, never on a flag the events set directly.
//
// Three rules shape almost every case:
//   * the event id is the dedupe key — Paddle redelivers with the same `evt_…`,
//     so a second copy must change nothing but the attempt counter;
//   * delivery order is not guaranteed — an event older than the last one
//     applied to its purchase is stale and changes nothing;
//   * a failure keeps the payload and the error but NOT the event's effects,
//     and leaves the event unprocessed so Paddle's retry runs it again.

const svc = serviceClient();

const users: string[] = [];
const rooms: string[] = [];
const txns: string[] = [];
const events: string[] = [];

afterEach(async () => {
  await deleteWebhookEvents(svc, events.splice(0));
  await deletePurchases(svc, txns.splice(0));
  for (const id of rooms.splice(0)) await deleteSession(svc, id);
  for (const id of users.splice(0)) await deleteUser(svc, id);
});

async function apply(
  event: PaddleEvent,
  priceId = TEST_PRICE_ID,
  client: SupabaseClient = svc,
): Promise<ApplyResult> {
  if (!events.includes(event.event_id)) events.push(event.event_id);
  const { data, error } = await client.rpc("apply_paddle_event", {
    p_event: event,
    p_price_id: priceId,
  });
  if (error) throw error;
  return data as ApplyResult;
}

// A signed-in Google-style account: the only kind allowed to hold Pro.
async function buyer(): Promise<string> {
  const { userId } = await authedClient(svc);
  users.push(userId);
  return userId;
}

function transaction(): string {
  const txn = newTransactionId();
  txns.push(txn);
  return txn;
}

describe("apply_paddle_event — purchases", () => {
  it("grants Pro for a completed purchase of our price", async () => {
    const userId = await buyer();
    const txn = transaction();
    const event = completedEvent({ txn, userId });

    const result = await apply(event);

    expect(result).toMatchObject({
      outcome: "applied",
      event_id: event.event_id,
      transaction_id: txn,
      user_id: userId,
      plan: "pro",
      plan_changed: true,
    });
    expect(await accountPlan(svc, userId)).toBe("pro");

    const purchase = await getPurchase(svc, txn);
    expect(purchase).toMatchObject({
      user_id: userId,
      status: "completed",
      price_id: TEST_PRICE_ID,
      provider_customer_id: "ctm_01jh8v1q2w3e4r5t6y7u8i9o0p",
      currency_code: "USD",
      subtotal: 2500,
      tax: 500,
      total: 3000,
      revoked_at: null,
    });
    expect(purchase!.completed_at).not.toBeNull();

    const stored = await getWebhookEvent(svc, event.event_id);
    expect(stored).toMatchObject({
      event_type: "transaction.completed",
      attempts: 1,
      outcome: "applied",
      error: null,
    });
    expect(stored!.processed_at).not.toBeNull();
    expect(stored!.payload).toEqual(asStored(event));
  });

  it("treats a redelivered event as a duplicate and changes nothing", async () => {
    const userId = await buyer();
    const roomId = await createTestSession(svc, 2, { ownerId: userId });
    rooms.push(roomId);
    const txn = transaction();
    const event = completedEvent({ txn, userId });

    await apply(event);
    const entitlementBefore = await getEntitlement(svc, userId);
    const roomBefore = await getSession(svc, roomId);

    const replay = await apply(event);

    expect(replay.outcome).toBe("duplicate");
    expect(await countPurchases(svc, txn)).toBe(1);
    expect((await getWebhookEvent(svc, event.event_id))!.attempts).toBe(2);
    // "Pro once": the entitlement row and the room were written by the first
    // delivery and not touched again.
    expect(await getEntitlement(svc, userId)).toEqual(entitlementBefore);
    expect((await getSession(svc, roomId)).updated_at).toBe(roomBefore.updated_at);
  });

  // The race the event row exists to serialize: Paddle retrying while the first
  // delivery is still being processed. Both land on the same primary key, so
  // the second waits on the first's row lock and then sees it processed.
  it("lets only one of two simultaneous copies of an event apply", async () => {
    const userId = await buyer();
    const txn = transaction();
    const event = completedEvent({ txn, userId });

    const results = await Promise.all([
      apply(event, TEST_PRICE_ID, serviceClient()),
      apply(event, TEST_PRICE_ID, serviceClient()),
    ]);

    expect(results.map((r) => r.outcome).sort()).toEqual(["applied", "duplicate"]);
    expect(await countPurchases(svc, txn)).toBe(1);
    expect((await getWebhookEvent(svc, event.event_id))!.attempts).toBe(2);
    expect(await accountPlan(svc, userId)).toBe("pro");
  });

  it("takes the buyer from the pending row create-checkout wrote, not custom_data", async () => {
    const realBuyer = await buyer();
    const someoneElse = await buyer();
    const txn = transaction();
    await seedPurchase(svc, { userId: realBuyer, transactionId: txn });

    const result = await apply(completedEvent({ txn, userId: someoneElse }));

    expect(result).toMatchObject({ outcome: "applied", user_id: realBuyer });
    expect(await accountPlan(svc, realBuyer)).toBe("pro");
    expect(await accountPlan(svc, someoneElse)).toBe("free");
    expect((await getPurchase(svc, txn))!.user_id).toBe(realBuyer);
  });

  it("falls back to custom_data.user_id when there is no pending row", async () => {
    const userId = await buyer();
    const txn = transaction();

    const result = await apply(completedEvent({ txn, userId }));

    expect(result).toMatchObject({ outcome: "applied", user_id: userId });
    expect(await accountPlan(svc, userId)).toBe("pro");
  });

  // A paid transaction nobody can be matched to is precisely what must alert:
  // someone has paid and is about to get nothing.
  it("fails a completed purchase it cannot attribute to anyone", async () => {
    const txn = transaction();
    const event = completedEvent({ txn, userId: null });

    const result = await apply(event);

    expect(result.outcome).toBe("failed");
    expect(await getPurchase(svc, txn)).toBeNull();
    const stored = await getWebhookEvent(svc, event.event_id);
    expect(stored).toMatchObject({ outcome: "failed", processed_at: null });
    expect(stored!.error).toMatch(/user/i);
    expect(stored!.payload).toEqual(asStored(event));
  });

  it("ignores a transaction for another price", async () => {
    const userId = await buyer();
    const txn = transaction();
    const event = completedEvent({ txn, userId, priceId: "pri_some_other_product" });

    const result = await apply(event);

    expect(result).toMatchObject({ outcome: "ignored", reason: "not_ours" });
    expect(await getPurchase(svc, txn)).toBeNull();
    expect(await accountPlan(svc, userId)).toBe("free");
    const stored = await getWebhookEvent(svc, event.event_id);
    expect(stored).toMatchObject({ outcome: "ignored", reason: "not_ours" });
    expect(stored!.processed_at).not.toBeNull();
  });

  // enforce_pro_requires_account (Phase 3b) is the last line: service_role is
  // the most privileged caller there is, and the database still refuses to
  // record Pro against an anonymous account. The inner exception block is what
  // keeps the evidence while undoing the effects.
  it("fails an anonymous buyer, keeping the payload and the error", async () => {
    const anonymous = await anonSignedInClient();
    users.push(anonymous.userId);
    const txn = transaction();
    const event = completedEvent({ txn, userId: anonymous.userId });

    const result = await apply(event);

    expect(result).toMatchObject({ outcome: "failed", sqlstate: "23514" });
    expect(await accountPlan(svc, anonymous.userId)).toBe("free");
    expect(await getPurchase(svc, txn)).toBeNull();
    const stored = await getWebhookEvent(svc, event.event_id);
    expect(stored).toMatchObject({ outcome: "failed", processed_at: null });
    expect(stored!.error).toMatch(/23514/);
    expect(stored!.payload).toEqual(asStored(event));
  });
});

describe("apply_paddle_event — refunds and chargebacks", () => {
  it("turns Pro off for an approved full refund", async () => {
    const userId = await buyer();
    const txn = transaction();
    await apply(completedEvent({ txn, userId, occurredAt: at(-30) }));

    const result = await apply(adjustmentEvent("refund-approved", { txn, occurredAt: at(-1) }));

    expect(result).toMatchObject({
      outcome: "applied",
      plan: "free",
      plan_changed: true,
      purchase_status: "refunded",
    });
    expect(await accountPlan(svc, userId)).toBe("free");
    const purchase = await getPurchase(svc, txn);
    expect(purchase!.status).toBe("refunded");
    expect(purchase!.revoked_at).not.toBeNull();
    expect(purchase!.refunded_at).not.toBeNull();
  });

  it("changes nothing for a refund still pending approval", async () => {
    const userId = await buyer();
    const txn = transaction();
    await apply(completedEvent({ txn, userId, occurredAt: at(-30) }));

    const result = await apply(adjustmentEvent("refund-pending", { txn, occurredAt: at(-1) }));

    expect(result).toMatchObject({ outcome: "ignored", reason: "not_approved" });
    expect(await accountPlan(svc, userId)).toBe("pro");
    expect((await getPurchase(svc, txn))!.status).toBe("completed");
  });

  // Recorded rather than ignored since 2026-11-30, because refunds now add up
  // (see "refunds add up" below) — but a refund that leaves money paid still
  // leaves Pro in place.
  it("keeps Pro through a partial refund", async () => {
    const userId = await buyer();
    const txn = transaction();
    await apply(completedEvent({ txn, userId, occurredAt: at(-30) }));

    const result = await apply(adjustmentEvent("refund-partial", { txn, occurredAt: at(-1) }));

    expect(result).toMatchObject({
      outcome: "applied",
      plan: "pro",
      plan_changed: false,
      purchase_status: "completed",
    });
    expect(await accountPlan(svc, userId)).toBe("pro");
    expect((await getPurchase(svc, txn))!.status).toBe("completed");
  });

  it("turns Pro off for a chargeback, and back on when it is reversed", async () => {
    const userId = await buyer();
    const txn = transaction();
    await apply(completedEvent({ txn, userId, occurredAt: at(-30) }));

    const chargeback = await apply(adjustmentEvent("chargeback", { txn, occurredAt: at(-20) }));
    expect(chargeback).toMatchObject({ outcome: "applied", plan: "free", plan_changed: true });
    expect((await getPurchase(svc, txn))!.status).toBe("chargeback");

    const reversed = await apply(
      adjustmentEvent("chargeback-reverse", { txn, occurredAt: at(-10) }),
    );
    expect(reversed).toMatchObject({ outcome: "applied", plan: "pro", plan_changed: true });
    const purchase = await getPurchase(svc, txn);
    expect(purchase!.status).toBe("completed");
    expect(purchase!.revoked_at).toBeNull();
  });

  // Decided 2026-11-30. Paddle raises a chargeback warning on an early fraud
  // alert and refunds the buyer itself, to head the chargeback off — so the
  // warning ends Pro exactly as an approved full refund does, and is recorded
  // as the refund it is.
  it("turns Pro off for a chargeback warning, recording it as a refund", async () => {
    const userId = await buyer();
    const txn = transaction();
    await apply(completedEvent({ txn, userId, occurredAt: at(-30) }));

    const result = await apply(adjustmentEvent("chargeback-warning", { txn, occurredAt: at(-20) }));

    expect(result).toMatchObject({ outcome: "applied", plan: "free", plan_changed: true });
    expect(await accountPlan(svc, userId)).toBe("free");
    const purchase = await getPurchase(svc, txn);
    expect(purchase!.status).toBe("refunded");
    expect(purchase!.revoked_at).not.toBeNull();
    expect(purchase!.refunded_at).not.toBeNull();
  });

  // A reversal returns what a chargeback HELD. A warning held nothing — the
  // buyer already has the money back — so a reversal arriving after one must
  // not hand Pro back. (A real chargeback still restores; see above.)
  it("doesn't restore Pro when a chargeback reversal follows a warning", async () => {
    const userId = await buyer();
    const txn = transaction();
    await apply(completedEvent({ txn, userId, occurredAt: at(-30) }));
    await apply(adjustmentEvent("chargeback-warning", { txn, occurredAt: at(-20) }));

    await apply(adjustmentEvent("chargeback-reverse", { txn, occurredAt: at(-10) }));

    expect(await accountPlan(svc, userId)).toBe("free");
    expect((await getPurchase(svc, txn))!.status).toBe("refunded");
  });

  // Not a red test: it passes before the change too, and is here so the change
  // can't overreach. "The same as an approved full refund" includes the
  // partial rule — part of the money back leaves Pro in place. Partial by
  // AMOUNT, not just by label: since 2026-11-30 a whole-amount warning counts
  // as full whatever its `type` says.
  it("keeps Pro through a partial chargeback warning, like a partial refund", async () => {
    const userId = await buyer();
    const txn = transaction();
    await apply(completedEvent({ txn, userId, occurredAt: at(-30) }));
    const partial = adjustmentEvent("chargeback-warning", { txn, occurredAt: at(-20) });
    const data = partial.data as {
      type: string;
      items: { type: string; amount: string; totals: Record<string, string> }[];
      totals: Record<string, string>;
    };
    data.type = "partial";
    data.items[0].type = "partial";
    data.items[0].amount = "1000";
    data.items[0].totals = { subtotal: "833", tax: "167", total: "1000" };
    data.totals = { ...data.totals, subtotal: "833", tax: "167", total: "1000" };

    const result = await apply(partial);

    expect(result).toMatchObject({ outcome: "applied", purchase_status: "completed" });
    expect(await accountPlan(svc, userId)).toBe("pro");
  });

  it("keeps Pro while any purchase is still completed", async () => {
    const userId = await buyer();
    const first = transaction();
    const second = transaction();
    await apply(completedEvent({ txn: first, userId, occurredAt: at(-30) }));
    await apply(completedEvent({ txn: second, userId, occurredAt: at(-20) }));

    const result = await apply(
      adjustmentEvent("refund-approved", { txn: first, occurredAt: at(-1) }),
    );

    expect(result).toMatchObject({ outcome: "applied", plan: "pro", plan_changed: false });
    expect(await accountPlan(svc, userId)).toBe("pro");
    expect((await getPurchase(svc, first))!.status).toBe("refunded");
  });

  // Paddle does not promise delivery order, and "Verify purchase" reports a
  // completion too. A completion older than the one already applied is stale.
  // (A refund can no longer land before its completion and be overtaken by it:
  // see "fails a refund that lands before its purchase completes".)
  it("ignores a completion older than the one already applied", async () => {
    const userId = await buyer();
    const txn = transaction();
    await apply(completedEvent({ txn, userId, occurredAt: at(-10) }));

    const late = await apply(completedEvent({ txn, userId, occurredAt: at(-30) }));

    expect(late).toMatchObject({
      outcome: "stale",
      reason: "older_event",
      purchase_status: "completed",
    });
    expect(await accountPlan(svc, userId)).toBe("pro");
  });

  // The same rule protecting the other direction: the seller won the dispute,
  // and the chargeback that started it is delivered after the reversal.
  it("keeps Pro when a chargeback arrives after its reversal", async () => {
    const userId = await buyer();
    const txn = transaction();
    await apply(completedEvent({ txn, userId, occurredAt: at(-30) }));

    await apply(adjustmentEvent("chargeback-reverse", { txn, occurredAt: at(-10) }));
    const late = await apply(adjustmentEvent("chargeback", { txn, occurredAt: at(-20) }));

    expect(late).toMatchObject({ outcome: "stale", reason: "older_dispute" });
    expect(await accountPlan(svc, userId)).toBe("pro");
    expect((await getPurchase(svc, txn))!.status).toBe("completed");
  });

  // Fails rather than being ignored, because the likeliest cause is ordering:
  // the transaction.completed it refunds has not been delivered yet. Failing
  // returns 500, Paddle retries, and by then the purchase exists — which only
  // works because a failure leaves the event unprocessed.
  it("fails a refund for an unknown transaction, then applies it on retry", async () => {
    const userId = await buyer();
    const txn = transaction();
    const refund = adjustmentEvent("refund-approved", { txn, occurredAt: at(-1) });

    const first = await apply(refund);
    expect(first).toMatchObject({ outcome: "failed", sqlstate: "P0002" });
    const stored = await getWebhookEvent(svc, refund.event_id);
    expect(stored).toMatchObject({ outcome: "failed", processed_at: null });
    expect(stored!.error).toMatch(/P0002/);

    await apply(completedEvent({ txn, userId, occurredAt: at(-30) }));
    expect(await accountPlan(svc, userId)).toBe("pro");

    const retry = await apply(refund);
    expect(retry).toMatchObject({ outcome: "applied", plan: "free" });
    expect((await getWebhookEvent(svc, refund.event_id))!.attempts).toBe(2);
    expect(await accountPlan(svc, userId)).toBe("free");
  });
});

// Found in the sandbox run on 2026-11-30: the owner refunded the whole purchase
// from Paddle's dashboard and both adjustment events arrived as type "partial",
// so the account stayed Pro. Paddle defaults `type` to partial whenever items
// are listed, so the label can't be trusted. An adjustment is full when its
// money covers the purchase: totals.total (tax-inclusive minor units) at least
// the purchase's charged total, in the same currency. A top-level "full" still
// counts. Without amounts to compare, only every item saying "full" counts.
describe("apply_paddle_event — a refund is full by its amount, not its label", () => {
  // The purchase the sandbox run made: $60.00 charged, 12% VAT included.
  const SIXTY = { subtotal: "5357", tax: "643", total: "6000" };

  function sized(
    kind: Parameters<typeof adjustmentEvent>[0],
    opts: Parameters<typeof adjustmentEvent>[1],
    amount: { total: string; subtotal: string; tax: string; currency?: string; itemType?: string },
  ) {
    const e = adjustmentEvent(kind, opts);
    const data = e.data as {
      items: { type: string; amount: string; totals: Record<string, string> }[];
      totals: Record<string, string>;
      currency_code: string;
    };
    const { total, subtotal, tax } = amount;
    data.items[0].amount = total;
    data.items[0].totals = { subtotal, tax, total };
    if (amount.itemType) data.items[0].type = amount.itemType;
    data.totals = { ...data.totals, subtotal, tax, total, currency_code: amount.currency ?? "USD" };
    data.currency_code = amount.currency ?? "USD";
    return e;
  }

  it("turns Pro off for a whole-purchase refund labelled partial", async () => {
    const userId = await buyer();
    const txn = transaction();
    await apply(completedEvent({ txn, userId, occurredAt: at(-30), totals: SIXTY }));

    expect((await getPurchase(svc, txn))!.total).toBe(6000);

    const result = await apply(adjustmentEvent("refund-dashboard-full", { txn, occurredAt: at(-1) }));

    expect(result).toMatchObject({ outcome: "applied", plan: "free", plan_changed: true });
    const purchase = await getPurchase(svc, txn);
    expect(purchase!.status).toBe("refunded");
    expect(purchase!.revoked_at).not.toBeNull();
  });

  it("keeps Pro through a refund smaller than the purchase", async () => {
    const userId = await buyer();
    const txn = transaction();
    await apply(completedEvent({ txn, userId, occurredAt: at(-30), totals: SIXTY }));

    const result = await apply(
      sized("refund-dashboard-full", { txn, occurredAt: at(-1) }, { total: "1000", subtotal: "893", tax: "107" }),
    );

    expect(result).toMatchObject({ outcome: "applied", purchase_status: "completed" });
    expect(await accountPlan(svc, userId)).toBe("pro");
  });

  // Both sides are tax-inclusive: totals.total against what the buyer was
  // charged (grand_total). Refunding the pre-tax price alone leaves the tax
  // with the seller, so it is a partial refund.
  it("treats a refund of the pre-tax amount alone as partial", async () => {
    const userId = await buyer();
    const txn = transaction();
    await apply(completedEvent({ txn, userId, occurredAt: at(-30), totals: SIXTY }));

    const result = await apply(
      sized("refund-dashboard-full", { txn, occurredAt: at(-1) }, { total: "5357", subtotal: "4783", tax: "574" }),
    );

    expect(result).toMatchObject({ outcome: "applied", purchase_status: "completed" });
    expect(await accountPlan(svc, userId)).toBe("pro");
  });

  it("doesn't count an amount in another currency", async () => {
    const userId = await buyer();
    const txn = transaction();
    await apply(completedEvent({ txn, userId, occurredAt: at(-30), totals: SIXTY }));

    const result = await apply(
      sized(
        "refund-dashboard-full",
        { txn, occurredAt: at(-1) },
        { total: "6000", subtotal: "5357", tax: "643", currency: "EUR" },
      ),
    );

    expect(result).toMatchObject({ outcome: "applied", purchase_status: "completed" });
    expect(await accountPlan(svc, userId)).toBe("pro");
  });

  // A completed purchase whose total was never recorded has nothing to compare
  // against, so the items decide — all of them must say full. (A purchase that
  // is still pending, its completion not yet arrived, fails instead: see
  // "fails a refund that lands before its purchase completes".)
  it("falls back to every item saying full when the purchase has no total", async () => {
    const userId = await buyer();
    const txn = transaction();
    await seedPurchase(svc, {
      userId,
      transactionId: txn,
      status: "completed",
      completedAt: at(-30),
    });

    const result = await apply(
      sized(
        "refund-dashboard-full",
        { txn, occurredAt: at(-1) },
        { total: "6000", subtotal: "5357", tax: "643", itemType: "full" },
      ),
    );

    expect(result.outcome).toBe("applied");
    expect((await getPurchase(svc, txn))!.status).toBe("refunded");
  });

  it("stays conservative without a total when the items don't all say full", async () => {
    const userId = await buyer();
    const txn = transaction();
    await seedPurchase(svc, {
      userId,
      transactionId: txn,
      status: "completed",
      completedAt: at(-30),
    });

    const result = await apply(
      sized(
        "refund-dashboard-full",
        { txn, occurredAt: at(-1) },
        { total: "6000", subtotal: "5357", tax: "643", itemType: "partial" },
      ),
    );

    expect(result).toMatchObject({ outcome: "applied", purchase_status: "completed" });
    expect((await getPurchase(svc, txn))!.status).toBe("completed");
  });

  // Fullness now needs the purchase, so an approved refund for a transaction
  // never seen fails (as a type-"full" one always did) instead of being
  // ignored: Paddle's retry then applies it once transaction.completed lands,
  // rather than the refund being lost for good.
  it("fails a labelled-partial refund for an unseen transaction, then applies it on retry", async () => {
    const userId = await buyer();
    const txn = transaction();
    const refund = adjustmentEvent("refund-dashboard-full", { txn, occurredAt: at(-1) });

    expect(await apply(refund)).toMatchObject({ outcome: "failed", sqlstate: "P0002" });

    await apply(completedEvent({ txn, userId, occurredAt: at(-30), totals: SIXTY }));
    expect(await apply(refund)).toMatchObject({ outcome: "applied", plan: "free" });
    expect((await getPurchase(svc, txn))!.status).toBe("refunded");
  });
});

// Review M1, probes A, B and H (2026-11-30). A refund is a fact that sticks: the
// money is back with the buyer, and no chargeback or reversal after it changes
// that. One status column used to hold both "refunded" and "disputed", so a
// chargeback overwrote the refund and its reversal then restored Pro — to a
// buyer who had every penny back. Refunds are their own fact now
// (`refunded_at`), and chargebacks and reversals are ordered only against each
// other.
describe("apply_paddle_event — a refund sticks", () => {
  // Probe A, "friendly fraud": refunded, disputed anyway, and the dispute lost
  // because the refund had already been given — which sends a reversal.
  it("keeps a refunded purchase refunded through a later chargeback and its reversal", async () => {
    const userId = await buyer();
    const txn = transaction();
    await apply(completedEvent({ txn, userId, occurredAt: at(-40) }));
    await apply(adjustmentEvent("refund-approved", { txn, occurredAt: at(-30) }));
    await apply(adjustmentEvent("chargeback", { txn, occurredAt: at(-20) }));

    const reversed = await apply(adjustmentEvent("chargeback-reverse", { txn, occurredAt: at(-10) }));

    expect(reversed).toMatchObject({ outcome: "applied", plan: "free", purchase_status: "refunded" });
    expect(await accountPlan(svc, userId)).toBe("free");
    const purchase = await getPurchase(svc, txn);
    expect(purchase!.status).toBe("refunded");
    expect(purchase!.refunded_at).not.toBeNull();
  });

  // Probe B. Paddle refunds the buyer when it raises a warning, but the bank
  // can still open the chargeback; Paddle then wins it by showing the refund.
  it("keeps a chargeback warning's refund through the chargeback and reversal that follow", async () => {
    const userId = await buyer();
    const txn = transaction();
    await apply(completedEvent({ txn, userId, occurredAt: at(-40) }));
    await apply(adjustmentEvent("chargeback-warning", { txn, occurredAt: at(-30) }));
    await apply(adjustmentEvent("chargeback", { txn, occurredAt: at(-20) }));

    await apply(adjustmentEvent("chargeback-reverse", { txn, occurredAt: at(-10) }));

    expect(await accountPlan(svc, userId)).toBe("free");
    expect((await getPurchase(svc, txn))!.status).toBe("refunded");
  });

  // Probe H. A retry can deliver the refund after a chargeback that happened
  // later; it used to be judged stale against it, and the reversal then
  // restored Pro.
  it("counts a refund delivered after a newer chargeback, and keeps it through the reversal", async () => {
    const userId = await buyer();
    const txn = transaction();
    await apply(completedEvent({ txn, userId, occurredAt: at(-40) }));
    await apply(adjustmentEvent("chargeback", { txn, occurredAt: at(-20) }));

    const refund = await apply(adjustmentEvent("refund-approved", { txn, occurredAt: at(-30) }));
    expect(refund).toMatchObject({ outcome: "applied", purchase_status: "refunded" });

    await apply(adjustmentEvent("chargeback-reverse", { txn, occurredAt: at(-10) }));
    expect(await accountPlan(svc, userId)).toBe("free");
    expect((await getPurchase(svc, txn))!.status).toBe("refunded");
  });

  // The same rule as a constraint, so not even a hand edit or a later function
  // can count a refunded purchase toward Pro: `refunded` and `refunded_at` move
  // together or not at all.
  it("refuses to write a refunded purchase back to completed, even as service_role", async () => {
    const userId = await buyer();
    const txn = transaction();
    await apply(completedEvent({ txn, userId, occurredAt: at(-30) }));
    await apply(adjustmentEvent("refund-approved", { txn, occurredAt: at(-1) }));

    const reopened = await svc
      .from("purchases")
      .update({ status: "completed" })
      .eq("provider_transaction_id", txn);
    expect(reopened.error?.code).toBe("23514");

    const cleared = await svc
      .from("purchases")
      .update({ refunded_at: null })
      .eq("provider_transaction_id", txn);
    expect(cleared.error?.code).toBe("23514");

    expect((await getPurchase(svc, txn))!.status).toBe("refunded");
  });
});

// Review M3, and the owner's decision of 2026-11-30: refunds count together.
// Every approved adjustment is recorded once, under Paddle's adjustment id, and
// when the approved refunds reach the price Pro ends. A refund that leaves
// money paid still keeps Pro — the partial-refund policy itself is unchanged.
describe("apply_paddle_event — refunds add up", () => {
  const HALF = { total: "1500", subtotal: "1250", tax: "250" };

  // Probe C: two 50% refunds used to come back ignored, each judged alone.
  it("turns Pro off when partial refunds add up to the price", async () => {
    const userId = await buyer();
    const txn = transaction();
    await apply(completedEvent({ txn, userId, occurredAt: at(-30) }));

    const first = await apply(
      adjustmentEvent("refund-partial", {
        txn,
        occurredAt: at(-20),
        adjustmentId: newAdjustmentId(),
        amount: HALF,
      }),
    );
    expect(first).toMatchObject({ outcome: "applied", plan: "pro", purchase_status: "completed" });

    const second = await apply(
      adjustmentEvent("refund-partial", {
        txn,
        occurredAt: at(-10),
        adjustmentId: newAdjustmentId(),
        amount: HALF,
      }),
    );
    expect(second).toMatchObject({
      outcome: "applied",
      plan: "free",
      plan_changed: true,
      purchase_status: "refunded",
    });
  });

  // Paddle reports a refund in adjustment.created and again in
  // adjustment.updated, and either may already say approved: two events, one
  // refund. Counted twice, this half refund would reach the price.
  it("counts one refund once, however many events report it approved", async () => {
    const userId = await buyer();
    const txn = transaction();
    await apply(completedEvent({ txn, userId, occurredAt: at(-30) }));
    const adjustmentId = newAdjustmentId();
    const created = adjustmentEvent("refund-partial", {
      txn,
      occurredAt: at(-20),
      adjustmentId,
      amount: HALF,
    });
    created.event_type = "adjustment.created";
    await apply(created);

    const updated = await apply(
      adjustmentEvent("refund-partial", { txn, occurredAt: at(-19), adjustmentId, amount: HALF }),
    );

    expect(updated).toMatchObject({ outcome: "ignored", reason: "already_recorded" });
    expect(await accountPlan(svc, userId)).toBe("pro");
    expect((await getPurchase(svc, txn))!.status).toBe("completed");
  });

  // Probe D, buyer-driven: ask for a small refund, then dispute the rest.
  // Together they return everything. If the bank later finds for the seller,
  // the buyer has paid for Pro again — less the refund — so it comes back.
  it("turns Pro off when a chargeback takes what a partial refund left, and back on if reversed", async () => {
    const userId = await buyer();
    const txn = transaction();
    const REST = { total: "2000", subtotal: "1667", tax: "333" };
    await apply(completedEvent({ txn, userId, occurredAt: at(-40) }));
    await apply(adjustmentEvent("refund-partial", { txn, occurredAt: at(-30) }));

    const chargeback = await apply(
      adjustmentEvent("chargeback", {
        txn,
        occurredAt: at(-20),
        amount: REST,
        type: "partial",
        itemType: "partial",
      }),
    );
    expect(chargeback).toMatchObject({
      outcome: "applied",
      plan: "free",
      purchase_status: "chargeback",
    });

    const reversed = await apply(
      adjustmentEvent("chargeback-reverse", {
        txn,
        occurredAt: at(-10),
        amount: REST,
        type: "partial",
        itemType: "partial",
      }),
    );
    expect(reversed).toMatchObject({ outcome: "applied", plan: "pro", purchase_status: "completed" });
  });
});

// Review M4 and L1. A Paddle notification destination covers the whole account,
// not one product, and delivery order isn't promised. An approved adjustment
// with no completed purchase behind it now tells "not ours" — ignored, so
// another product's refunds don't fail for two days — from "not yet", which
// fails so that Paddle's retry brings it back once the completion has landed.
describe("apply_paddle_event — whose adjustment it is, and whether it's early", () => {
  // Probe E: the completion was ignored as another product's, then its refund
  // failed P0002 — 60 retries and 60 Sentry errors on a live account.
  it("ignores a refund of a transaction this app didn't sell", async () => {
    const userId = await buyer();
    const txn = transaction();
    await apply(completedEvent({ txn, userId, priceId: "pri_some_other_product", occurredAt: at(-30) }));
    const refund = adjustmentEvent("refund-approved", { txn, occurredAt: at(-1) });

    const result = await apply(refund);

    expect(result).toMatchObject({ outcome: "ignored", reason: "not_ours" });
    const stored = await getWebhookEvent(svc, refund.event_id);
    expect(stored).toMatchObject({ outcome: "ignored", reason: "not_ours", transaction_id: txn });
    expect(stored!.processed_at).not.toBeNull();
  });

  // Probe F. create-checkout's pending row has no total yet, so the money
  // couldn't be compared and the labels decided: a whole-amount refund
  // labelled partial — the class of the 2026-11-30 bug — was ignored, and the
  // completion that landed after it granted Pro. It fails now, like a refund
  // for a transaction never seen, and applies on Paddle's retry.
  it("fails a refund that lands before its purchase completes, then applies it once it has", async () => {
    const userId = await buyer();
    const txn = transaction();
    await seedPurchase(svc, { userId, transactionId: txn });
    const refund = adjustmentEvent("refund-approved", {
      txn,
      occurredAt: at(-1),
      type: "partial",
      itemType: "partial",
    });

    expect(await apply(refund)).toMatchObject({ outcome: "failed", sqlstate: "P0002" });
    expect((await getPurchase(svc, txn))!.status).toBe("pending");

    await apply(completedEvent({ txn, userId, occurredAt: at(-30) }));
    expect(await accountPlan(svc, userId)).toBe("pro");

    expect(await apply(refund)).toMatchObject({
      outcome: "applied",
      plan: "free",
      purchase_status: "refunded",
    });
  });
});

// Review M5. Paddle's payloads carry the buyer's card (brand, last four digits,
// expiry, cardholder name) and, from the API, can carry addresses. None of it
// decides anything, and the privacy policy says we don't keep card details, so
// it is gone before the payload is stored — on the webhook's path and on
// "Verify purchase"'s alike, since both store through apply_paddle_event.
describe("apply_paddle_event — what it keeps", () => {
  function payments(payload: unknown) {
    return ((payload as PaddleEvent).data as { payments: Record<string, unknown>[] }).payments;
  }

  it("stores a webhook payload without card details", async () => {
    const userId = await buyer();
    const event = completedEvent({ txn: transaction(), userId });
    expect(payments(event)[0]).toHaveProperty("method_details");

    await apply(event);

    const stored = (await getWebhookEvent(svc, event.event_id))!.payload;
    expect(payments(stored)[0]).not.toHaveProperty("method_details");
    expect(payments(stored)[0]).toMatchObject({ amount: "3000", status: "captured" });
    expect(stored).toEqual(asStored(event));
  });

  it("stores a synced transaction without card details or addresses", async () => {
    const userId = await buyer();
    const txn = transaction();
    await seedPurchase(svc, { userId, transactionId: txn });
    const tx = completedEvent({ txn, userId }).data;
    tx.address = { id: "add_x", country_code: "GB", postal_code: "SW1A 1AA", first_line: "1 Long Lane" };
    tx.customer = { id: "ctm_x", email: "sam@example.com", name: "Sam Buyer" };
    tx.business = { id: "biz_x", name: "Sam's Club" };
    const event = syncEventFor(tx) as PaddleEvent;

    expect(await apply(event)).toMatchObject({ outcome: "applied" });

    const stored = (await getWebhookEvent(svc, event.event_id))!.payload as PaddleEvent;
    expect(stored.data).not.toHaveProperty("address");
    expect(stored.data).not.toHaveProperty("customer");
    expect(stored.data).not.toHaveProperty("business");
    expect(payments(stored)[0]).not.toHaveProperty("method_details");
    expect(stored).toEqual(asStored(event));
  });

  // A destination subscribed to more than it needs (customer.*, address.*)
  // would otherwise store an email or an address for nothing.
  it("keeps only a reference to an event about something it never acts on", async () => {
    const event = {
      event_id: newEventId(),
      event_type: "customer.updated",
      occurred_at: at(0),
      notification_id: "ntf_test_customer",
      data: { id: "ctm_x", email: "sam@example.com", name: "Sam Buyer" },
    };

    expect(await apply(event)).toMatchObject({ outcome: "ignored", reason: "unhandled_event" });

    expect((await getWebhookEvent(svc, event.event_id))!.payload).toEqual({
      event_id: event.event_id,
      event_type: "customer.updated",
      occurred_at: event.occurred_at,
      notification_id: "ntf_test_customer",
      data: { id: "ctm_x" },
    });
  });
});

// Review L4. Pro is one unlock per account, so a second completed payment is
// money the buyer didn't need to spend — two tabs, or an abandoned checkout
// paid later. The result says so, so the functions can tell the owner to
// refund it; nothing else changes.
describe("apply_paddle_event — a second purchase", () => {
  it("flags a purchase that completes on an account that already has Pro", async () => {
    const userId = await buyer();
    await apply(completedEvent({ txn: transaction(), userId, occurredAt: at(-30) }));

    const second = await apply(completedEvent({ txn: transaction(), userId, occurredAt: at(-20) }));

    expect(second).toMatchObject({
      outcome: "applied",
      already_pro: true,
      plan: "pro",
      plan_changed: false,
    });
  });

  // Only a NEW completion counts: the webhook's copy after "Verify purchase"
  // applied the same transaction (or a redelivery under a new event id) is the
  // same payment.
  it("doesn't flag the first purchase, or the same purchase reported again", async () => {
    const userId = await buyer();
    const txn = transaction();

    expect(await apply(completedEvent({ txn, userId, occurredAt: at(-30) }))).toMatchObject({
      outcome: "applied",
      already_pro: false,
    });
    expect(await apply(completedEvent({ txn, userId, occurredAt: at(-20) }))).toMatchObject({
      outcome: "applied",
      already_pro: false,
    });
  });
});

// The operator's tool (docs/runbooks/payments.md): after a purchase has been
// corrected by hand, bring the plan — and every open room — up to date without
// waiting for another event. The same function apply_paddle_event uses.
describe("recompute_plan", () => {
  async function recompute(userId: string, client: SupabaseClient = svc) {
    return client.rpc("recompute_plan", { p_user_id: userId });
  }

  it("recomputes a plan from purchases, touching rooms only when it moves", async () => {
    const userId = await buyer();
    const roomId = await createTestSession(svc, 2, { ownerId: userId });
    rooms.push(roomId);
    const txn = transaction();
    await apply(completedEvent({ txn, userId, occurredAt: at(-30) }));
    const before = (await getSession(svc, roomId)).updated_at;

    expect((await recompute(userId)).data).toEqual({ plan: "pro", plan_changed: false });
    expect((await getSession(svc, roomId)).updated_at).toBe(before);

    const now = new Date().toISOString();
    const { error } = await svc
      .from("purchases")
      .update({ status: "refunded", refunded_at: now, revoked_at: now })
      .eq("provider_transaction_id", txn);
    expect(error).toBeNull();

    expect((await recompute(userId)).data).toEqual({ plan: "free", plan_changed: true });
    expect(await accountPlan(svc, userId)).toBe("free");
    expect(Date.parse((await getSession(svc, roomId)).updated_at)).toBeGreaterThan(
      Date.parse(before),
    );
  });

  // As for apply_paddle_event: the message, not just the code, pins the gate.
  it("refuses anon and authenticated callers at the function itself", async () => {
    const signedIn = await authedClient(svc);
    users.push(signedIn.userId);

    for (const client of [anonClient(), signedIn.client]) {
      const { error } = await recompute(signedIn.userId, client);
      expect(error?.code).toBe("42501");
      expect(error?.message).toMatch(/function recompute_plan/);
    }
  });
});

describe("apply_paddle_event — open rooms", () => {
  // Open rooms learn about a plan change without `entitlements` being
  // published: the same transaction bumps updated_at on the owner's rooms, and
  // every device already subscribed to `sessions` reloads its limits — the
  // courtside tablet included, which is not the owner and could never read
  // `entitlements`. So the touch must happen exactly when the plan moves.
  it("touches the buyer's rooms only when the plan changes", async () => {
    const userId = await buyer();
    const other = await buyer();
    const mine = await createTestSession(svc, 2, { ownerId: userId });
    const theirs = await createTestSession(svc, 2, { ownerId: other });
    rooms.push(mine, theirs);
    const theirsBefore = (await getSession(svc, theirs)).updated_at;

    const before = (await getSession(svc, mine)).updated_at;
    await apply(completedEvent({ txn: transaction(), userId, occurredAt: at(-30) }));
    const afterGrant = (await getSession(svc, mine)).updated_at;
    expect(Date.parse(afterGrant)).toBeGreaterThan(Date.parse(before));

    // Already Pro: a second purchase changes no plan, so no room is touched.
    await apply(completedEvent({ txn: transaction(), userId, occurredAt: at(-20) }));
    expect((await getSession(svc, mine)).updated_at).toBe(afterGrant);

    expect((await getSession(svc, theirs)).updated_at).toBe(theirsBefore);
  });
});

describe("apply_paddle_event — who may call it", () => {
  // Postgres grants EXECUTE to PUBLIC by default and Supabase's default ACL
  // adds anon and authenticated by name, so without an explicit revoke from all
  // three anyone holding the anon key could hand themselves Pro.
  //
  // The message is asserted, not just the code, because the code alone passes
  // for the wrong reason: with EXECUTE granted back, the INVOKER function still
  // dies 42501 one layer down, on its first write to the revoked
  // webhook_events. That is real defence in depth, but it isn't this gate —
  // measured by re-granting EXECUTE to anon and watching only this test fail.
  it("refuses anon and authenticated callers at the function itself", async () => {
    const signedIn = await authedClient(svc);
    users.push(signedIn.userId);
    const txn = transaction();

    for (const client of [anonClient(), signedIn.client]) {
      const { error } = await client.rpc("apply_paddle_event", {
        p_event: completedEvent({ txn, userId: signedIn.userId }),
        p_price_id: TEST_PRICE_ID,
      });
      expect(error?.code).toBe("42501");
      expect(error?.message).toMatch(/function apply_paddle_event/);
    }
    expect(await accountPlan(svc, signedIn.userId)).toBe("free");
  });

  it("refuses anon and authenticated readers of webhook_events", async () => {
    const signedIn = await authedClient(svc);
    users.push(signedIn.userId);

    for (const client of [anonClient(), signedIn.client]) {
      const { error } = await client.from("webhook_events").select("event_id").limit(1);
      expect(error?.code).toBe("42501");
    }
  });
});
