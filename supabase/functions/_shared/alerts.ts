// Outcomes that answer 200 — nothing for Paddle to retry — but that a person
// should still hear about, as Sentry warnings. Until 2026-11-30 only a `failed`
// event ever reached Sentry, which is how a whole-purchase refund ignored as
// "partial" went unnoticed, and how a webhook that never arrives at all would
// go unnoticed still: every buyer gets Pro from Verify purchase, and no refund
// is ever seen. The rules live here, pure, so both the webhook and the payment
// check apply the same ones and vitest can test them.

import type { ParsedPaddleEvent } from "./paddleEvents.ts";
import type { ReportTags } from "./report.ts";
import type { ApplyResult } from "./webhook.ts";

export type Warning = { text: string; tags: ReportTags };

// The adjustments that can change a plan, and the ones of those that take
// money back.
const PLAN_ADJUSTMENTS = new Set(["refund", "chargeback_warning", "chargeback", "chargeback_reverse"]);
const MONEY_BACK = new Set(["refund", "chargeback_warning", "chargeback"]);

// Review L4. Pro is one unlock per account, so a second completed payment is
// money the buyer didn't need to spend — two tabs, or an old checkout paid
// later. The database flags only a completion that is new for its transaction,
// so this fires once per payment, whichever path applied it first.
function secondPayment(result: ApplyResult): Warning | null {
  if (!result.already_pro) return null;
  return {
    text:
      `Second payment: ${result.transaction_id ?? "a transaction"} completed for an account ` +
      "that already had Pro — refund it in Paddle",
    tags: { transaction_id: result.transaction_id, user_id: result.user_id },
  };
}

export function webhookWarning(event: ParsedPaddleEvent, result: ApplyResult): Warning | null {
  if (event.kind === "transaction_completed") return secondPayment(result);
  if (event.kind !== "adjustment" || !event.adjustment) return null;

  // Only an approved adjustment that could change a plan, about one of OUR
  // purchases (the database names its status): one still pending changes
  // nothing yet, and another product's refunds are none of ours (review M4).
  const { action, status } = event.adjustment;
  if (status !== "approved" || !action || !PLAN_ADJUSTMENTS.has(action) || !result.purchase_status) {
    return null;
  }
  const tags: ReportTags = {
    transaction_id: result.transaction_id ?? event.transactionId,
    user_id: result.user_id,
    action,
    reason: result.reason,
    purchase_status: result.purchase_status,
  };

  // Ignored or stale. A copy of a refund already counted is the one expected
  // case: Paddle reports a refund in both adjustment.created and .updated.
  if ((result.outcome === "ignored" || result.outcome === "stale") && result.reason !== "already_recorded") {
    return {
      text:
        `Approved ${action} for one of our purchases came back ${result.outcome} ` +
        `(${result.reason ?? "no reason given"}) — check it wasn't missed`,
      tags,
    };
  }

  // Applied, and Pro stayed. That is the policy for a partial refund — refunds
  // add up, and this one may not have reached the price yet — but it is also
  // exactly what a misjudged full refund looks like, so the owner hears about
  // each one. A reversal restoring Pro is the expected path, and stays quiet.
  if (result.outcome === "applied" && MONEY_BACK.has(action) && result.purchase_status === "completed") {
    return {
      text:
        `Approved ${action} left Pro on — the purchase still counts as paid. Expected for a ` +
        "partial refund; anything else is a bug",
      tags,
    };
  }
  return null;
}

// What Verify purchase, and create-checkout's check of earlier payments, warn
// about after applying a completed transaction from Paddle's API.
export function syncWarning(result: ApplyResult, transactionId: string): Warning | null {
  const second = secondPayment(result);
  if (second) return second;

  // Review M2. Normally the webhook gets there first; when this check is what
  // turns Pro on, the webhook was late — or isn't arriving at all, which would
  // otherwise show nowhere.
  if (result.outcome === "applied" && result.plan_changed) {
    return {
      text:
        `Pro was granted by a payment check, not the webhook: ${transactionId} — the webhook ` +
        "was late, or isn't arriving",
      tags: { transaction_id: transactionId, user_id: result.user_id },
    };
  }
  return null;
}

// A pending purchase whose transaction Paddle reports paid AND refunded: the
// webhook recorded neither.
export function unrecordedRefundWarning(transactionId: string, userId: string): Warning {
  return {
    text:
      `${transactionId} was paid and then refunded, and no webhook recorded either — check ` +
      "the webhook is arriving",
    tags: { transaction_id: transactionId, user_id: userId },
  };
}
