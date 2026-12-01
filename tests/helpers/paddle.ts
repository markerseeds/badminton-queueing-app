import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Paddle webhook payloads for the Phase 3c suites, built from the sandbox-shaped
// fixtures in tests/fixtures/paddle/ (modelled on Paddle's own SDK mocks).
//
// Every builder starts from a fresh parse of the fixture, so a test can mutate
// what it gets without leaking into the next one, and stamps a fresh event id —
// Paddle's `evt_…` is the dedupe key, so a replay has to be asked for by passing
// the same event back, never by accident.

export type PaddleEvent = {
  event_id: string;
  event_type: string;
  occurred_at: string;
  notification_id?: string;
  data: Record<string, unknown> & { id: string };
};

const fixtureDir = fileURLToPath(new URL("../fixtures/paddle/", import.meta.url));

export function loadFixture(name: string): PaddleEvent {
  return JSON.parse(readFileSync(`${fixtureDir}${name}.json`, "utf8")) as PaddleEvent;
}

// The price the fixtures sell — what PADDLE_PRICE_ID would be set to.
export const TEST_PRICE_ID = "pri_01jh8sx0pro0un1ock0one0time";

function suffix(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

export function newTransactionId(): string {
  return `txn_test_${suffix()}`;
}

export function newEventId(): string {
  return `evt_test_${suffix()}`;
}

export function completedEvent(opts: {
  txn: string;
  // Who create-checkout said was buying. Omitted leaves `app` but no user_id;
  // null drops custom_data entirely, as a checkout opened by hand would.
  userId?: string | null;
  priceId?: string;
  occurredAt?: string;
  eventId?: string;
  // What the buyer was charged, in minor units. `total` becomes both total
  // and grand_total — tax-inclusive, as Paddle reports it.
  totals?: { subtotal: string; tax: string; total: string };
}): PaddleEvent {
  const e = loadFixture("transaction.completed");
  const data = e.data as Record<string, unknown> & {
    id: string;
    items: { price: { id: string } }[];
    details: { line_items: { price_id: string }[]; totals: Record<string, string> };
    custom_data: Record<string, string> | null;
    checkout: { url: string };
  };
  e.event_id = opts.eventId ?? newEventId();
  if (opts.occurredAt) e.occurred_at = opts.occurredAt;
  data.id = opts.txn;
  data.checkout.url = data.checkout.url.replace(/_ptxn=.*$/, `_ptxn=${opts.txn}`);
  if (opts.totals) {
    const { subtotal, tax, total } = opts.totals;
    data.details.totals = { ...data.details.totals, subtotal, tax, total, grand_total: total };
  }
  if (opts.priceId) {
    data.items[0].price.id = opts.priceId;
    data.details.line_items[0].price_id = opts.priceId;
  }
  data.custom_data =
    opts.userId === null
      ? null
      : opts.userId === undefined
        ? { app: "badminton-queue" }
        : { app: "badminton-queue", user_id: opts.userId };
  return e;
}

export type AdjustmentKind =
  | "refund-pending"
  | "refund-approved"
  | "refund-partial"
  | "refund-dashboard-full"
  | "chargeback"
  | "chargeback-warning"
  | "chargeback-reverse";

const adjustmentFixture: Record<AdjustmentKind, string> = {
  "refund-pending": "adjustment.created.refund-pending",
  "refund-approved": "adjustment.updated.refund-approved",
  "refund-partial": "adjustment.updated.refund-partial-approved",
  // What Paddle really sends for a whole-purchase refund made from its
  // dashboard: every cent back, yet labelled type "partial" (2026-11-30).
  "refund-dashboard-full": "adjustment.updated.refund-dashboard-full",
  chargeback: "adjustment.created.chargeback",
  // Raised by Paddle on an early fraud warning, already approved — and Paddle
  // refunds the buyer when it raises one, to head the chargeback off.
  "chargeback-warning": "adjustment.created.chargeback-warning",
  "chargeback-reverse": "adjustment.created.chargeback-reverse",
};

export function adjustmentEvent(
  kind: AdjustmentKind,
  opts: {
    txn: string;
    occurredAt?: string;
    eventId?: string;
    // Paddle's `adj_…`. The fixture's own id by default, which is what pairs
    // a refund's adjustment.created with its adjustment.updated; two refunds
    // of one purchase need two ids, because that is what refunds add up by.
    adjustmentId?: string;
    // Resizes the adjustment (items[0] and totals), in minor units.
    amount?: { total: string; subtotal: string; tax: string; currency?: string };
    // The top-level `type`, and every item's.
    type?: string;
    itemType?: string;
  },
): PaddleEvent {
  const e = loadFixture(adjustmentFixture[kind]);
  const data = e.data as Record<string, unknown> & {
    items: { type: string; amount: string; totals?: Record<string, string> }[];
    totals: Record<string, string>;
  };
  e.event_id = opts.eventId ?? newEventId();
  if (opts.occurredAt) e.occurred_at = opts.occurredAt;
  data.transaction_id = opts.txn;
  if (opts.adjustmentId) data.id = opts.adjustmentId;
  if (opts.amount) {
    const { total, subtotal, tax } = opts.amount;
    const currency = opts.amount.currency ?? "USD";
    data.items[0].amount = total;
    data.items[0].totals = { subtotal, tax, total };
    data.totals = { ...data.totals, subtotal, tax, total, currency_code: currency };
    data.currency_code = currency;
  }
  if (opts.type) data.type = opts.type;
  if (opts.itemType) for (const item of data.items) item.type = opts.itemType;
  return e;
}

export function newAdjustmentId(): string {
  return `adj_test_${suffix()}`;
}

// What webhook_events keeps of an event: all of it but the card details and
// any address, which nothing needs and the privacy policy says we don't hold
// (paddle_payload_for_storage; review M5, 2026-11-30).
export function asStored(event: PaddleEvent): PaddleEvent {
  const copy = structuredClone(event);
  const data = copy.data as Record<string, unknown>;
  for (const key of ["address", "business", "customer"]) delete data[key];
  for (const payment of (data.payments ?? []) as Record<string, unknown>[]) {
    delete payment.method_details;
  }
  return copy;
}

// ISO timestamps a fixed distance apart, for ordering tests. Paddle's own
// timestamps have microseconds; Postgres keeps them, so plain ISO strings
// compare the same way on both sides.
export function at(minutesFromNow: number): string {
  return new Date(Date.now() + minutesFromNow * 60_000).toISOString();
}
