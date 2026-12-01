// POST /functions/v1/create-checkout — called by the pricing page (through
// sessionStore.createCheckout) when a signed-in organizer taps Buy. Answers
// {transactionId}, which the browser hands to Paddle.js to open the overlay.
//
// JWT verification stays on at the gateway; the handler then re-reads the
// account through auth.getUser so `is_anonymous` is current.

import { handleCreateCheckout } from "../_shared/checkout.ts";
import { corsHeaders, json } from "../_shared/http.ts";
import {
  accountPlanWith,
  adminClient,
  claimCheckoutWith,
  env,
  getUserWith,
  insertPendingWith,
  paddle,
  releaseCheckoutWith,
  syncDepsWith,
} from "../_shared/runtime.ts";
import { sentryReporter } from "../_shared/sentry.ts";
import { syncPendingPurchases } from "../_shared/sync.ts";

const reporter = sentryReporter("create-checkout");

Deno.serve(async (req) => {
  try {
    const db = adminClient();
    const priceId = env("PADDLE_PRICE_ID");
    return await handleCreateCheckout(req, {
      priceId,
      appName: "badminton-queue",
      reporter,
      getUser: getUserWith(db),
      accountPlan: accountPlanWith(db),
      claimCheckout: claimCheckoutWith(db),
      releaseCheckout: releaseCheckoutWith(db),
      // A new checkout is about to open, so an earlier payment that can't be
      // confirmed must stop it: fail closed (review L3). The handler refuses
      // before this runs when no price is configured.
      reconcile: (userId) =>
        syncPendingPurchases(userId, syncDepsWith(db, priceId ?? "", reporter, true)),
      cancelTransaction: (id) => paddle().cancelTransaction(id),
      findOrCreateCustomer: (email) => paddle().findOrCreateCustomer(email),
      createTransaction: (input) => paddle().createTransaction(input),
      insertPending: insertPendingWith(db),
    });
  } catch (e) {
    await reporter.exception(e);
    return json({ error: "Couldn't start checkout. Please try again.", code: "server_error" }, 500, corsHeaders);
  }
});
