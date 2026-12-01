# Payments runbook

What to do when money and Pro disagree, how to read the alerts, and the steps for switching Paddle from the sandbox to live. The rules themselves live in CLAUDE.md under "Purchases" and in `apply_paddle_event` (currently defined by `supabase/migrations/20261130180000_refunds_stick_and_add_up.sql`). This page covers operating them.

Every SQL block here runs in the Supabase dashboard's **SQL editor**, on the project in question. The editor runs as `postgres`, which may call the service-role-only functions (`apply_paddle_event`, `recompute_plan`). Nothing here is reachable from the app.

## Where to look first

Every Paddle delivery, and every "Verify purchase" sync, leaves a row in `webhook_events`. Card details and addresses are removed before storage.

```sql
-- Everything that happened to one transaction, oldest first.
select event_id, event_type, occurred_at, outcome, reason, attempts, processed_at, error
  from public.webhook_events
 where transaction_id = 'txn_…'
 order by occurred_at;

-- The purchase, its refunds and disputes, and the plan.
select p.status, p.total, p.currency_code, p.completed_at, p.refunded_at, p.revoked_at, p.user_id
  from public.purchases p where p.provider_transaction_id = 'txn_…';
select a.adjustment_id, a.action, a.amount, a.currency_code, a.full_by_label, a.occurred_at, a.event_id
  from public.purchase_adjustments a
  join public.purchases p on p.id = a.purchase_id
 where p.provider_transaction_id = 'txn_…'
 order by a.occurred_at;
select public.account_plan('<user id>');
```

How to read the results:

- **The outcome:**
  - `applied`: acted on. An approved partial refund is also `applied`: it is recorded, because refunds add up, and the purchase stays `completed`.
  - `ignored` / `stale`: `reason` says why.
  - `failed`: `error` says why. The row stays unprocessed, so Paddle keeps retrying.
- **Event ids:** `evt_…` came from Paddle. `sync:…` came from Verify purchase or create-checkout's check of earlier payments. A purchase with only `sync:` events means the webhook never delivered it (see "No webhooks are arriving").

## The alerts, and what to do about each

Sentry, `environment` = `PADDLE_ENV`. Each report also goes to the function's log in the Supabase dashboard.

| Report | Level | Meaning | Do |
|---|---|---|---|
| `apply_paddle_event failed …` | error | An event the database refused. Paddle retries it. | Read `error` on the row and fix the cause. Paddle's next retry applies it. See "A failed event". |
| `Paddle webhook signature rejected (mismatch)` | error | Paddle signed with a secret this function doesn't have, so **every delivery is being refused.** | Set `PADDLE_WEBHOOK_SECRET` to the live destination's secret. |
| `Signed Paddle webhook body is not an event` | error | Paddle sent something unexpected. | Look at the function log. Nothing to replay. |
| `paddle-webhook is missing …` / `create-checkout is missing PADDLE_PRICE_ID` | error | A secret isn't set. | `supabase secrets set …`. |
| `Pro was granted by a payment check, not the webhook` | warning | Verify purchase, or create-checkout's check of earlier payments, applied a completion the webhook hadn't. | Once in a while: the webhook was late. **Repeatedly: the webhook isn't arriving**, and no refund will be seen either. See "No webhooks are arriving". |
| `… was paid and then refunded, and no webhook recorded either` | warning | The same signal as the row above, from a refunded purchase. | As above. |
| `Second payment: … already had Pro` | warning | One account paid twice (two tabs, or an old checkout paid later). | Refund the newer transaction in Paddle. The account keeps Pro from the other one. |
| `Approved refund … left Pro on` | warning | A refund was recorded, but the refunds so far don't reach the price. | Expected for a partial refund. Otherwise compare `purchase_adjustments` with the purchase's `total` (see "A refund was recorded, but Pro stayed"). |
| `Approved … came back ignored / stale (reason)` | warning | An approved refund, chargeback or reversal on one of our purchases changed nothing. | Check the `reason`; see "A wrongly ignored or stale event". |
| `IncompleteCheckError` / `payment_unconfirmed` | exception | create-checkout couldn't confirm an earlier payment, so it opened no new checkout (it fails closed). | Usually Paddle was slow, and the buyer's retry works. If it persists, read the exception: a completed transaction the database refuses blocks that buyer until it is fixed. |

An unsigned or stale request to the webhook is logged and never reported. The URL is public, and scanners send those, and so does the deploy's smoke test.

## Recovering an event

### A failed event

The row has `outcome = 'failed'` and `processed_at` null. **Paddle retries it on its own**: about 60 times over 2 days on a live account, 3 times over 2 minutes in the sandbox.

1. Read `error`.
2. Fix the cause (a missing account, a deleted user, a bug).
3. Either wait for the next retry, or replay the notification from Paddle's dashboard: Developer tools → Notifications → the notification → Replay. The event id is the same, and because the row is unprocessed, it runs again.

After Paddle has given up, re-run the stored payload yourself. No delete is needed, because a failed row is still unprocessed:

```sql
select public.apply_paddle_event(payload, 'pri_…')   -- the live price id
  from public.webhook_events where event_id = 'evt_…';
```

### A wrongly ignored or stale event

Paddle got a 200, so as far as Paddle is concerned the notification was delivered. You can't get it to re-send an event that way, so **re-run the stored copy through the same function**:

```sql
-- Keep the stored payload, then delete the row so the event isn't a duplicate
-- any more, then run the payload through the same function the webhook uses.
-- The editor runs these as one transaction: if anything raises, nothing changes.
drop table if exists pg_temp.replay;
create temp table replay as
  select payload from public.webhook_events where event_id = 'evt_…';
delete from public.webhook_events where event_id = 'evt_…';
select public.apply_paddle_event(payload, 'pri_…') from replay;   -- the live price id
```

The result shows the new outcome. It can still come back:

- `stale`: a later completion, or a newer chargeback or reversal, has overtaken it;
- `ignored`: the rule really does ignore it.

In either case, correct the purchase by hand (next section).

### Correcting a purchase by hand, then recomputing the plan

The plan is derived: an account is Pro exactly when it holds a `completed` purchase. Never write `entitlements` by hand; the next event overwrites it. Change the purchase, then let `recompute_plan` re-derive the plan. That function also updates every open room's limits.

`status` and `refunded_at` move together. The constraint `purchases_refunded_at_matches_status` refuses a change to only one of them.

```sql
-- Mark a purchase refunded:
update public.purchases
   set status = 'refunded', refunded_at = now(), revoked_at = coalesce(revoked_at, now())
 where provider_transaction_id = 'txn_…';

-- Undo a refund that was recorded wrongly. Drop the adjustment(s) it was
-- counted from, or the next event re-derives "refunded" from them:
delete from public.purchase_adjustments a using public.purchases p
 where p.id = a.purchase_id and p.provider_transaction_id = 'txn_…'
   and a.adjustment_id = 'adj_…';
update public.purchases
   set status = 'completed', refunded_at = null, revoked_at = null
 where provider_transaction_id = 'txn_…';

-- Then, either way:
select public.recompute_plan('<user id>');   -- {"plan": …, "plan_changed": …}
```

### A payment that never produced Pro

Verify purchase finds pending purchases from the last 30 days, the 10 newest. For anything older, apply the transaction as Verify would.

1. Copy the transaction's JSON from Paddle: dashboard → the transaction, or the API's `GET /transactions/txn_…`.
2. Run:

```sql
select public.apply_paddle_event(jsonb_build_object(
  'event_id',    'manual:txn_…:' || now()::text,
  'event_type',  'transaction.completed',
  'occurred_at', '<its billed_at>',
  'data',        '<the transaction JSON>'::jsonb
), 'pri_…');
```

The buyer comes from create-checkout's pending row, or else from the transaction's `custom_data.user_id`. If neither names an account, it fails and says so.

## No webhooks are arriving

**The symptom:**

- Purchases still work, because every buyer gets Pro from the 30-second Verify fallback.
- But `webhook_events` holds only `sync:` rows, and the "granted by a payment check" warning repeats.
- Meanwhile refunds and chargebacks are never seen, so refunded buyers keep Pro.

**Check the live notification destination** in Paddle (Developer tools → Notifications):

- its URL is `https://<project-ref>.supabase.co/functions/v1/paddle-webhook`;
- it is **active**;
- it is subscribed to `transaction.completed`, `adjustment.created` and `adjustment.updated`;
- its secret is the one in `PADDLE_WEBHOOK_SECRET` (a wrong secret is loud: every delivery logs a signature mismatch).

**Then catch up on refunds.** List what Paddle refunded or charged back in the meantime (dashboard → Adjustments). For each one, either replay its notification (failed ones can be replayed) or mark the purchase by hand as above.

## After a deploy fails the webhook smoke test

The production build runs `db push`, then `functions deploy`, then posts an unsigned request to the webhook, and fails unless the webhook's own handler answers `401 invalid signature`.

When it fails, **the new functions are already live and not working**:

- **Redeploy the last commit that worked.** In Vercel, open that deployment and choose "Redeploy". It re-runs this script and so deploys *that commit's* functions.
- **Don't use Instant Rollback.** It only reverts the app; the broken functions stay.

The function's logs in the Supabase dashboard say what failed. A 401 that isn't the handler's (no `invalid signature`) means the gateway refused it: `verify_jwt = false` for `paddle-webhook` in `supabase/config.toml` was lost.

## Things this code can't know yet

- **How Paddle reports a won dispute.** The code expects a new `chargeback_reverse` adjustment. If instead the original chargeback moves to status `reversed`, that update is ignored and the buyer stays free. Check the first live dispute, and fix the purchase by hand if needed.
- **Whether a transaction's `adjusted_totals` count refunds still pending approval.** Verify purchase skips a transaction whose adjusted totals show all the money went back. If a pending refund already shows there and is then rejected, the buyer's next Verify applies the purchase again.

## Switching from the sandbox to live

Go-live is blocked on the legal pages: Paddle reviews the terms, privacy and refund pages before it approves a live account. Fill in `app/lib/legal.ts`, set `draft: false`, and settle the privacy wording on card details. After 2026-11-30 nothing card-related is stored, but Paddle's webhook does still deliver the last four digits, expiry and cardholder name to the function.

In order:

**1. Paddle (live account)**
- [ ] The site is approved. The default payment link points at `https://<domain>/pricing`, and the domain is approved for checkout.
- [ ] The Pro product has its one-time price: note the `pri_…`.
- [ ] No 100% discount is enabled for checkout, unless free Pro is intended. Nothing here checks the amount paid.
- [ ] Checkout recovery emails are off. create-checkout reuses or cancels older transactions, and an emailed link to one of those is confusing at best.
- [ ] A notification destination exists:
  - URL `https://<project-ref>.supabase.co/functions/v1/paddle-webhook`;
  - **active**;
  - subscribed to `transaction.completed`, `adjustment.created` and `adjustment.updated`.

  Note its secret.

**2. Clear the sandbox's rows from production, right before switching.** Do no more sandbox testing after this. Sandbox purchases left behind would make every live Verify call Paddle with ids that don't exist, and one left `completed` keeps its account Pro on live.

```sql
begin;

-- Who held a purchase, so their plans can be re-derived once the purchases are gone.
create temp table sandbox_buyers on commit drop as
  select distinct user_id from public.purchases where user_id is not null;

-- Every purchase so far is the sandbox's. Their purchase_adjustments rows go
-- with them (on delete cascade).
delete from public.purchases;
delete from public.webhook_events;
delete from public.checkout_leases;

-- Back to what the purchases now say, free, and touch the buyers' rooms so
-- open devices reload their limits.
select b.user_id, public.recompute_plan(b.user_id) from sandbox_buyers b;

-- Check before committing:
select (select count(*) from public.purchases)            as purchases,
       (select count(*) from public.purchase_adjustments) as adjustments,
       (select count(*) from public.webhook_events)       as events;   -- all 0
select plan, count(*) from public.entitlements group by plan;            -- no 'pro'

commit;
```

**3. Supabase secrets** (`supabase secrets set …`, run by hand; the build never pushes them):
- [ ] `PADDLE_ENV=production`
- [ ] `PADDLE_API_KEY`: the live key (contains `_live_`; a mismatch with `PADDLE_ENV` refuses to run)
- [ ] `PADDLE_WEBHOOK_SECRET`: the live destination's secret
- [ ] `PADDLE_PRICE_ID`: the live `pri_…`
- [ ] `SENTRY_DSN`

**4. Vercel (Production)**: `NEXT_PUBLIC_PADDLE_ENV=production`, the live client token (`live_…`), and `NEXT_PUBLIC_PADDLE_PRICE_ID`. Then redeploy, so the build picks them up.

**5. Sentry**: an alert rule that notifies on new and regressed issues, warnings included. The warnings are how a dead webhook shows up.

**6. One real purchase and one full refund, watched end to end:**

```sql
select event_id, event_type, outcome, reason, processed_at
  from public.webhook_events order by received_at desc limit 10;
```

- [ ] The purchase appears as `transaction.completed` with an **`evt_…`** id (not `sync:…`), outcome `applied`, and the account turns Pro.
- [ ] The refund appears as `adjustment.created` (`pending_approval` → `ignored`, `not_approved`). On approval, which can take days on live, it appears as `adjustment.updated` → `applied`, the purchase is `refunded`, and the account is free again.
- [ ] No warning in Sentry says the purchase came from a payment check.
