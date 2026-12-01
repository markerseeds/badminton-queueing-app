// POST /functions/v1/sync-purchase — "Verify purchase". Checks the caller's
// pending purchases with Paddle and applies any that completed, through the same
// apply_paddle_event the webhook uses. Answers {plan, processing}.

import { corsHeaders, json } from "../_shared/http.ts";
import { adminClient, env, getUserWith, syncDepsWith } from "../_shared/runtime.ts";
import { sentryReporter } from "../_shared/sentry.ts";
import { handleSyncPurchase, syncPendingPurchases } from "../_shared/sync.ts";

const reporter = sentryReporter("sync-purchase");

Deno.serve(async (req) => {
  try {
    const db = adminClient();
    const priceId = env("PADDLE_PRICE_ID");
    return await handleSyncPurchase(req, {
      reporter,
      getUser: getUserWith(db),
      sync: (userId) => {
        // Same refusal as the webhook's: with no price configured a completed
        // purchase would be "not ours". Thrown here, it becomes a reported 500.
        if (!priceId) throw new Error("sync-purchase is missing PADDLE_PRICE_ID");
        return syncPendingPurchases(userId, syncDepsWith(db, priceId, reporter));
      },
    });
  } catch (e) {
    await reporter.exception(e);
    return json(
      { error: "Couldn't check your purchase just now. Please try again.", code: "server_error" },
      500,
      corsHeaders,
    );
  }
});
