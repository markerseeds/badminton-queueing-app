// "Verify purchase": for each of the caller's pending purchases, ask Paddle what
// became of the transaction, and feed the completed ones through the same
// apply_paddle_event a webhook would — one code path, so a sync can't grant
// anything a webhook wouldn't.
//
// It is the recovery path for a webhook that never arrived (a wrong secret, an
// outage longer than Paddle's retries), and create-checkout runs it first, so a
// buyer whose payment went through is never handed a second checkout.

import { syncWarning, unrecordedRefundWarning } from "./alerts.ts";
import { bearerToken, corsHeaders, json, type AuthUser } from "./http.ts";
import { PaddleApiError } from "./paddleApi.ts";
import { syncEventFor } from "./paddleEvents.ts";
import type { Reporter } from "./report.ts";
import type { ApplyResult } from "./webhook.ts";

export type SyncDeps = {
  priceId: string;
  // The caller's purchases still marked pending, newest first (and capped by
  // the caller — abandoned checkouts accumulate one per tap of Buy).
  listPending: (userId: string) => Promise<{ provider_transaction_id: string }[]>;
  getTransaction: (id: string) => Promise<Record<string, unknown>>;
  applyEvent: (event: unknown, priceId: string) => Promise<ApplyResult>;
  accountPlan: (userId: string) => Promise<"free" | "pro">;
  reporter: Reporter;
  // create-checkout's mode (review L3). Its caller is about to start a new
  // checkout, so an earlier payment it couldn't confirm — Paddle unreachable
  // or rate-limiting, or a completed transaction the database refused — stops
  // the check with an IncompleteCheckError instead of being skipped: skipping
  // it is how a buyer whose webhook is late gets charged twice. "Verify
  // purchase" leaves this off and checks what it can.
  failClosed?: boolean;
};

// A pending transaction Paddle still shows as payable — draft or ready — which
// create-checkout reuses rather than creating another (review L4).
export type OpenTransaction = { id: string; sellsPrice: boolean };

export type SyncResult = {
  plan: "free" | "pro";
  // A transaction is `paid` — the card was charged — but Paddle hasn't marked
  // it completed yet. Nothing to apply, but no new checkout should start.
  processing: boolean;
  // Newest first, as listPending gives them.
  open: OpenTransaction[];
};

export class IncompleteCheckError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IncompleteCheckError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Review L2. Paddle keeps a refunded transaction `completed`; only its adjusted
// totals — what is left after approved adjustments — say the money went back.
// Nothing left means nothing paid, so there is nothing to grant. A partial
// refund leaves money paid and is applied as usual; with no adjusted totals at
// all, the status decides alone, as before.
function moneyReturned(transaction: Record<string, unknown>): boolean {
  const details = isRecord(transaction.details) ? transaction.details : {};
  const adjusted = isRecord(details.adjusted_totals) ? details.adjusted_totals : null;
  const left = adjusted ? (adjusted.grand_total ?? adjusted.total) : undefined;
  return typeof left === "string" && /^-?[0-9]+$/.test(left) && Number(left) <= 0;
}

function sellsPrice(transaction: Record<string, unknown>, priceId: string): boolean {
  const items = Array.isArray(transaction.items) ? transaction.items : [];
  return items.some(
    (i) => isRecord(i) && ((isRecord(i.price) && i.price.id === priceId) || i.price_id === priceId),
  );
}

export async function syncPendingPurchases(userId: string, deps: SyncDeps): Promise<SyncResult> {
  const pending = await deps.listPending(userId);
  let processing = false;
  const open: OpenTransaction[] = [];

  for (const { provider_transaction_id: id } of pending) {
    let transaction: Record<string, unknown>;
    try {
      transaction = await deps.getTransaction(id);
    } catch (e) {
      // Paddle has never heard of it: a transaction from the other environment,
      // like a sandbox purchase checked against the live API after the switch.
      // It wasn't paid here, so there is nothing to find and nothing to report.
      if (e instanceof PaddleApiError && e.status === 404) continue;
      await deps.reporter.exception(e, { transaction_id: id });
      if (deps.failClosed) {
        throw new IncompleteCheckError(`Couldn't check earlier transaction ${id} with Paddle`);
      }
      // One unreachable transaction shouldn't hide another that completed.
      continue;
    }

    if (transaction.status === "draft" || transaction.status === "ready") {
      open.push({ id, sellsPrice: sellsPrice(transaction, deps.priceId) });
      continue;
    }
    if (transaction.status === "paid") processing = true;
    if (transaction.status !== "completed") continue;
    if (moneyReturned(transaction)) {
      // Paid and refunded while the purchase sat pending: the webhook recorded
      // neither, which is worth knowing even though there is nothing to grant.
      const warning = unrecordedRefundWarning(id, userId);
      await deps.reporter.message("warning", warning.text, warning.tags);
      continue;
    }

    const result = await deps.applyEvent(syncEventFor(transaction), deps.priceId);
    if (result.outcome === "failed") {
      await deps.reporter.message(
        "error",
        `apply_paddle_event failed for a synced transaction: ${result.sqlstate ?? "?"} ${result.error ?? ""}`.trim(),
        {
          event_id: result.event_id,
          transaction_id: id,
          sqlstate: result.sqlstate,
        },
      );
      if (deps.failClosed) {
        throw new IncompleteCheckError(`Couldn't apply earlier transaction ${id}`);
      }
    } else {
      // A second payment, or Pro arriving by this check rather than the
      // webhook (review M2, L4; see alerts.ts).
      const warning = syncWarning(result, id);
      if (warning) await deps.reporter.message("warning", warning.text, warning.tags);
    }
  }

  return { plan: await deps.accountPlan(userId), processing, open };
}

export type SyncHandlerDeps = {
  getUser: (token: string) => Promise<AuthUser | null>;
  sync: (userId: string) => Promise<SyncResult>;
  reporter: Reporter;
};

export async function handleSyncPurchase(req: Request, deps: SyncHandlerDeps): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405, corsHeaders);

  const token = bearerToken(req);
  const user = token ? await deps.getUser(token) : null;
  if (!user) {
    return json({ error: "Sign in to verify a purchase.", code: "unauthenticated" }, 401, corsHeaders);
  }

  try {
    const result = await deps.sync(user.id);
    return json({ plan: result.plan, processing: result.processing }, 200, corsHeaders);
  } catch (e) {
    await deps.reporter.exception(e, { user_id: user.id });
    return json(
      { error: "Couldn't check your purchase just now. Please try again.", code: "server_error" },
      500,
      corsHeaders,
    );
  }
}
