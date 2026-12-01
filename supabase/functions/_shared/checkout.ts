// create-checkout's request handling, with every dependency passed in (the Deno
// entry file wires the real ones).
//
// The server creates the Paddle transaction rather than the browser opening a
// checkout for the price directly, for three reasons:
//   * the refusals happen BEFORE anyone pays — an anonymous account can never
//     hold Pro (Phase 3b's invariant, enforced in Postgres), and an account that
//     already has it would be paying twice for one unlock — and both are
//     cheaper to refuse here than to refund later;
//   * the transaction id is recorded as a pending purchase first, which is what
//     lets "Verify purchase" recover a payment whose webhook never arrived;
//   * the buyer is attached to a Paddle customer for the account's own verified
//     email, so Paddle's receipts and refunds line up with one account.
//
// And it never hands out a second payable transaction when one is already
// open (review L4, 2026-11-30): the newest one still payable is reused, older
// ones are cancelled, and a per-account lease keeps two tabs from both
// creating one at the same moment.

import { bearerToken, corsHeaders, json, type AuthUser } from "./http.ts";
import type { Reporter } from "./report.ts";
import type { SyncResult } from "./sync.ts";

export type CheckoutUser = AuthUser;

export type CheckoutDeps = {
  priceId: string | undefined;
  appName: string;
  getUser: (token: string) => Promise<CheckoutUser | null>;
  accountPlan: (userId: string) => Promise<"free" | "pro">;
  // One checkout at a time per account: claimed before the check of earlier
  // payments, released once the transaction is recorded, and expiring by
  // itself if this function dies in between (claim_checkout in Postgres).
  claimCheckout: (userId: string) => Promise<boolean>;
  releaseCheckout: (userId: string) => Promise<void>;
  // Checks the caller's pending purchases with Paddle first, failing closed
  // (see sync.ts).
  reconcile: (userId: string) => Promise<SyncResult>;
  cancelTransaction: (id: string) => Promise<void>;
  findOrCreateCustomer: (email: string) => Promise<string>;
  createTransaction: (input: {
    priceId: string;
    customerId: string;
    customData: Record<string, string>;
  }) => Promise<{ id: string }>;
  insertPending: (row: {
    user_id: string;
    provider_transaction_id: string;
    provider_customer_id: string;
    price_id: string;
  }) => Promise<void>;
  reporter: Reporter;
};

function refuse(status: number, code: string, error: string): Response {
  return json({ error, code }, status, corsHeaders);
}

export async function handleCreateCheckout(req: Request, deps: CheckoutDeps): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return refuse(405, "method_not_allowed", "Method not allowed.");

  const token = bearerToken(req);
  const user = token ? await deps.getUser(token) : null;
  if (!user) return refuse(401, "unauthenticated", "Sign in to buy Pro.");

  if (user.isAnonymous) {
    return refuse(
      403,
      "anonymous",
      "Sign in with Google first — Pro belongs to an account, not to this browser.",
    );
  }
  if (!user.email || !user.emailVerified) {
    return refuse(403, "no_verified_email", "Your account needs a verified email address to buy Pro.");
  }

  if (!deps.priceId) {
    await deps.reporter.message("error", "create-checkout is missing PADDLE_PRICE_ID");
    return refuse(500, "misconfigured", "Checkout isn't set up yet. Please try again later.");
  }

  // No `function` tag: the reporter adds its own function's name (review L6).
  const tags = { user_id: user.id };

  // One unlock per account. The cheap check first…
  try {
    if ((await deps.accountPlan(user.id)) === "pro") {
      return refuse(409, "already_pro", "This account already has Pro.");
    }
  } catch (e) {
    await deps.reporter.exception(e, tags);
    return refuse(500, "server_error", "Couldn't start checkout. Please try again.");
  }

  let claimed: boolean;
  try {
    claimed = await deps.claimCheckout(user.id);
  } catch (e) {
    await deps.reporter.exception(e, tags);
    return refuse(500, "server_error", "Couldn't start checkout. Please try again.");
  }
  if (!claimed) {
    return refuse(
      409,
      "checkout_in_progress",
      "A checkout is already opening for this account. Finish it there, or try again in a moment.",
    );
  }

  try {
    return await checkoutUnderLease({ id: user.id, email: user.email }, deps.priceId, deps, tags);
  } finally {
    // Best effort: an unreleased lease runs out by itself within seconds.
    try {
      await deps.releaseCheckout(user.id);
    } catch (e) {
      await deps.reporter.exception(e, tags);
    }
  }
}

async function checkoutUnderLease(
  user: { id: string; email: string },
  priceId: string,
  deps: CheckoutDeps,
  tags: Record<string, string>,
): Promise<Response> {
  // …then the one that costs a Paddle call per pending purchase: a payment
  // that went through but whose webhook is late or lost leaves the buyer
  // looking free, and tapping Buy again must find it rather than charge again.
  // If it can't be confirmed either way, no new checkout opens (review L3).
  let reconciled: SyncResult;
  try {
    reconciled = await deps.reconcile(user.id);
  } catch (e) {
    await deps.reporter.exception(e, tags);
    return refuse(
      503,
      "payment_unconfirmed",
      "We couldn't check on an earlier payment just now, so no new checkout was started. Please try again in a minute.",
    );
  }
  if (reconciled.plan === "pro") {
    return refuse(409, "already_pro", "We found your payment — this account already has Pro.");
  }
  if (reconciled.processing) {
    return refuse(
      409,
      "payment_processing",
      "Your payment is still being processed — Pro will arrive in a moment.",
    );
  }

  // An earlier checkout still open to pay is handed back rather than joined by
  // another — the newest that sells today's price. The rest are cancelled, so
  // they stop being payable at their checkout URLs; one that won't cancel is
  // reported and left, as it was before any of this.
  const reuse = reconciled.open.find((t) => t.sellsPrice);
  for (const t of reconciled.open) {
    if (t === reuse) continue;
    try {
      await deps.cancelTransaction(t.id);
    } catch (e) {
      await deps.reporter.exception(e, { ...tags, transaction_id: t.id });
    }
  }
  if (reuse) return json({ transactionId: reuse.id }, 200, corsHeaders);

  let customerId: string;
  let transactionId: string;
  try {
    customerId = await deps.findOrCreateCustomer(user.email);
    const txn = await deps.createTransaction({
      priceId,
      customerId,
      // Read back by apply_paddle_event only when the pending row below is
      // missing; `app` tells this app's transactions apart in Paddle's
      // dashboard if the account ever sells anything else.
      customData: { user_id: user.id, app: deps.appName },
    });
    transactionId = txn.id;
  } catch (e) {
    await deps.reporter.exception(e, tags);
    return refuse(502, "provider_error", "Couldn't reach the payment provider. Please try again.");
  }

  try {
    await deps.insertPending({
      user_id: user.id,
      provider_transaction_id: transactionId,
      provider_customer_id: customerId,
      price_id: priceId,
    });
  } catch (e) {
    // Without this row the webhook could still find the buyer through
    // custom_data, but "Verify purchase" could not — so an unrecorded
    // transaction is never handed to the browser to pay.
    await deps.reporter.exception(e, { ...tags, transaction_id: transactionId });
    return refuse(500, "server_error", "Couldn't start checkout. Please try again.");
  }

  return json({ transactionId }, 200, corsHeaders);
}
