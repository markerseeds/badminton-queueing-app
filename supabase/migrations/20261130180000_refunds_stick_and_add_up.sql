-- ---------------------------------------------------------------------------
-- Payments hardening before the live keys (2026-11-30): the database half.
--
-- A review of Phase 3c's money path found ways for a buyer to keep Pro after
-- getting their money back, and for refunds to go missing without a sound.
-- This migration fixes the parts that live in Postgres:
--
--   * A refund sticks (review M1). One `status` column held both "refunded"
--     and "disputed", so a chargeback overwrote an earlier refund and the
--     reversal of that chargeback restored Pro — to a buyer who already had
--     every penny back (and a refund delivered after a newer chargeback was
--     judged stale and dropped). A refund is now its own fact, `refunded_at`,
--     which no chargeback or reversal touches. Chargebacks and their reversals
--     are ordered only against each other.
--
--   * Refunds add up (M3; the owner's decision, 2026-11-30). Every approved
--     adjustment is recorded once in `purchase_adjustments`, keyed by Paddle's
--     adjustment id, so the same refund reported approved by both
--     adjustment.created and adjustment.updated counts once. When the approved
--     refunds reach the price, Pro ends. One partial refund that leaves money
--     paid still keeps it — the partial-refund policy itself is unchanged.
--
--   * "Not ours" is told apart from "not yet" (M4). A notification destination
--     covers the whole Paddle account, so another product's refunds arrive
--     here too, and an approved adjustment with no purchase used to fail —
--     60 retries over two days on a live account, each one a Sentry error.
--     When this app already ignored that transaction's completion as another
--     product's, its adjustments are ignored too.
--
--   * Nothing is judged before its purchase completes (L1). create-checkout's
--     pending row has no amount, so an adjustment landing before the
--     completion fell back to Paddle's labels — and a whole-amount refund
--     labelled partial was lost. It now fails and is retried, as an adjustment
--     for a transaction never seen already was.
--
--   * No card details or addresses are kept (M5). Paddle's payloads carry the
--     card's brand, last four digits, expiry and cardholder name, and the
--     API's can carry addresses; none of it decides anything, and the privacy
--     policy says we keep no card details. They are removed before a payload
--     is stored — from now on, and from every row already stored.
--
--   * recompute_plan(user_id), service_role only: the plan recompute that
--     apply_paddle_event always did inline, as its own function, so an operator
--     who corrects a purchase by hand can bring the plan and the open rooms up
--     to date (docs/runbooks/payments.md).
--
--   * apply_paddle_event's result says more, for the Edge Functions' alerts:
--     why an event was ignored or stale (`reason`, also kept on the event row),
--     what became of the purchase (`purchase_status`), and whether a
--     completion was a second payment on an account that already had Pro
--     (`already_pro`).
--
-- 20261124112531 and 20261130073159 are applied in production and are not
-- edited; apply_paddle_event is redefined here with create or replace. Every
-- new object restates its privileges, revoking before granting (CLAUDE.md, "On
-- grants").
-- ---------------------------------------------------------------------------

-- ===========================================================================
-- purchases: the refund as its own fact
-- ===========================================================================

-- When the purchase's approved refunds first reached its price. Set once and
-- never cleared by a chargeback or a reversal — that permanence is the fix.
alter table public.purchases add column if not exists refunded_at timestamptz;

-- Backfill from what the old function recorded. It wrote `refunded` for a full
-- refund or a chargeback warning and cleared it for nothing, so every such row
-- was refunded. (A refund that a later chargeback overwrote is lost from this
-- table; that sequence needs a live chargeback, and none has happened yet.)
update public.purchases
   set refunded_at = coalesce(revoked_at, last_event_at, completed_at, created_at)
 where status = 'refunded'
   and refunded_at is null;

-- The invariant as a constraint: `refunded` and `refunded_at` move together.
-- So a refunded purchase can never count toward Pro again — not by a future
-- function, and not by a hand edit that changes only one of them.
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'purchases_refunded_at_matches_status'
       and conrelid = 'public.purchases'::regclass
  ) then
    alter table public.purchases
      add constraint purchases_refunded_at_matches_status
      check ((status = 'refunded') = (refunded_at is not null));
  end if;
end $$;

-- ===========================================================================
-- purchase_adjustments: what refunds add up from
-- ===========================================================================

-- Every approved refund, chargeback warning, chargeback and chargeback
-- reversal applied to a purchase — the ledger its status is derived from.
create table if not exists public.purchase_adjustments (
  purchase_id   uuid not null references public.purchases (id) on delete cascade,
  -- Paddle's adj_… id. A refund is reported by adjustment.created and again by
  -- adjustment.updated, and either may already say approved, so the
  -- adjustment — not the event — is what makes a refund count once.
  adjustment_id text not null,
  action        text not null
                  check (action in ('refund', 'chargeback_warning', 'chargeback',
                                    'chargeback_reverse')),
  -- totals.total, in minor units and tax-inclusive like purchases.total; null
  -- when the payload carried no usable amount.
  amount        bigint,
  currency_code text,
  -- Paddle itself called the adjustment full: a top-level type of "full", or —
  -- when there was no amount to compare — every item "full".
  full_by_label boolean not null default false,
  occurred_at   timestamptz not null,
  event_id      text not null,
  -- clock_timestamp() at the insert, under the per-transaction lock, so it
  -- orders two adjustments with the same occurred_at the way they were applied.
  recorded_at   timestamptz not null,
  primary key (purchase_id, adjustment_id)
);

-- Deliberately NOT given `replica identity full` and NOT published to Realtime:
-- nothing subscribes. The webhook's working state, so service_role only — no
-- policies and no client grant, the same posture as webhook_events.
alter table public.purchase_adjustments enable row level security;
revoke all on public.purchase_adjustments from anon, authenticated;
grant select, insert, update, delete on public.purchase_adjustments to service_role;

-- A purchase the old function left charged back keeps its dispute: a
-- placeholder chargeback, full, dated when Pro was revoked, so a newer
-- reversal still restores it and an older one still doesn't. (None exist in
-- production yet — chargebacks need live money — but the rule must hold.)
insert into public.purchase_adjustments (
  purchase_id, adjustment_id, action, amount, currency_code, full_by_label,
  occurred_at, event_id, recorded_at)
select id, 'backfill:' || id::text, 'chargeback', total, currency_code, true,
       coalesce(revoked_at, last_event_at, completed_at, created_at),
       'backfill:20261130180000', now()
  from public.purchases
 where status = 'chargeback'
on conflict (purchase_id, adjustment_id) do nothing;

-- ===========================================================================
-- webhook_events: why, for which transaction, and without card details
-- ===========================================================================

-- Why an ignored or stale event was ignored or stale (see apply_paddle_event).
-- The first thing to read when deciding whether an event was wrongly ignored.
alter table public.webhook_events add column if not exists reason text;

-- The Paddle transaction an event is about, read from its payload: a
-- transaction's own id, or an adjustment's transaction_id. "Not ours" is
-- decided by looking it up (below), and so is every runbook query.
alter table public.webhook_events add column if not exists transaction_id text
  generated always as (
    case when event_type like 'transaction.%'
         then payload->'data'->>'id'
         else payload->'data'->>'transaction_id'
    end
  ) stored;

create index if not exists webhook_events_transaction_idx
  on public.webhook_events (transaction_id);

-- What webhook_events keeps of a Paddle payload. Removed:
--   * every payment's method_details — the card's brand, last four digits,
--     expiry and cardholder name;
--   * data.address, data.business and data.customer — the API includes them
--     when asked, and they hold addresses, names and emails.
-- An event about something this app never acts on (customer.*, address.*, …
-- if the destination is subscribed to more than it needs) is kept as a bare
-- reference: enough to dedupe it and to look it up in Paddle, nothing else.
-- Everything else is kept as sent: it is the evidence a support question is
-- answered from.
create or replace function public.paddle_payload_for_storage(p_event jsonb)
returns jsonb
language sql
immutable
set search_path = public
as $$
  select case
    when coalesce(p_event->>'event_type', '') not like 'transaction.%'
     and coalesce(p_event->>'event_type', '') not like 'adjustment.%'
      then jsonb_strip_nulls(jsonb_build_object(
             'event_id', p_event->'event_id',
             'event_type', p_event->'event_type',
             'occurred_at', p_event->'occurred_at',
             'notification_id', p_event->'notification_id',
             'data', case when jsonb_typeof(p_event->'data') = 'object'
                          then jsonb_strip_nulls(jsonb_build_object('id', p_event->'data'->'id'))
                     end))
    when jsonb_typeof(p_event->'data') is distinct from 'object'
      then p_event
    else jsonb_set(
           p_event,
           '{data}',
           ((p_event->'data') - array['address', 'business', 'customer'])
           || case
                when jsonb_typeof(p_event->'data'->'payments') = 'array'
                then jsonb_build_object('payments', (
                       select coalesce(
                                jsonb_agg(case when jsonb_typeof(pay) = 'object'
                                               then pay - 'method_details'
                                               else pay end
                                          order by ord),
                                '[]'::jsonb)
                         from jsonb_array_elements(p_event->'data'->'payments')
                              with ordinality as t(pay, ord)))
                else '{}'::jsonb
              end)
  end
$$;

revoke execute on function public.paddle_payload_for_storage(jsonb)
  from public, anon, authenticated;
grant execute on function public.paddle_payload_for_storage(jsonb) to service_role;

-- And the rows already stored: every payload goes through the same function.
-- Idempotent — a scrubbed payload scrubs to itself — so a replay is a no-op.
update public.webhook_events
   set payload = public.paddle_payload_for_storage(payload)
 where payload is distinct from public.paddle_payload_for_storage(payload);

-- ===========================================================================
-- recompute_plan: Pro, derived from purchases
-- ===========================================================================

-- An account is Pro exactly when it holds a purchase whose status is
-- `completed` — paid, not refunded, and not lost to a dispute. Writes the plan
-- and touches the owner's rooms only when the plan moves, so a replay or a
-- no-op recompute doesn't make every open room reload.
--
-- SECURITY INVOKER and service_role only, like apply_paddle_event, which calls
-- it after every applied event. An operator calls it after correcting a
-- purchase by hand. Returns {plan, plan_changed}.
create or replace function public.recompute_plan(p_user_id uuid)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_old text;
  v_new text;
begin
  if p_user_id is null then
    raise exception 'recompute_plan needs a user id' using errcode = '22023';
  end if;

  -- The per-account lock, keyed exactly as transfer_room_ownership keys its
  -- own. Two events about DIFFERENT transactions of one buyer — a refund of one
  -- purchase racing the completion of another — would each recompute from a
  -- snapshot missing the other's write, and the last to commit would win.
  -- apply_paddle_event calls this after its purchase write, so whichever waits
  -- re-reads purchases that include the other's.
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text, 0));

  v_old := public.account_plan(p_user_id);
  v_new := case
    when exists (
      select 1 from public.purchases
       where user_id = p_user_id and status = 'completed')
    then 'pro' else 'free'
  end;

  if v_new is not distinct from v_old then
    return jsonb_build_object('plan', v_new, 'plan_changed', false);
  end if;

  -- enforce_pro_requires_account (Phase 3b) fires here, with no service_role
  -- exemption: an anonymous account makes this raise 23514.
  insert into public.entitlements as e (user_id, plan, updated_at)
  values (p_user_id, v_new, now())
  on conflict (user_id) do update
     set plan = excluded.plan, updated_at = excluded.updated_at;

  -- How open rooms find out without `entitlements` being published: `sessions`
  -- already is, so every device in these rooms — the courtside tablet
  -- included, which is not the owner and could never read `entitlements` —
  -- gets an UPDATE and reloads its limits.
  update public.sessions
     set updated_at = now()
   where owner_id = p_user_id;

  return jsonb_build_object('plan', v_new, 'plan_changed', true);
end;
$$;

revoke execute on function public.recompute_plan(uuid) from public, anon, authenticated;
grant execute on function public.recompute_plan(uuid) to service_role;

-- ===========================================================================
-- apply_paddle_event
-- ===========================================================================
--
-- Unchanged in its contract: the one code path from a Paddle event to a plan,
-- SECURITY INVOKER, callable by service_role alone, deduped on the event id,
-- and a failure keeps the payload and leaves the event unprocessed so Paddle's
-- retry runs it again. What changed is spelled out where it happens.
--
-- Returns {outcome, reason, event_id, event_type, transaction_id, user_id,
-- plan, plan_changed, purchase_status, already_pro}:
--   outcome  applied | duplicate | ignored | stale | failed, as before. An
--            approved refund that leaves money paid is now `applied` — it is
--            recorded, because refunds add up — and `purchase_status` says
--            the purchase is still `completed`.
--   reason   why it was ignored or stale:
--              not_ours         another product's transaction, or an
--                               adjustment to one;
--              not_completed    a transaction.completed whose data isn't;
--              not_approved     an adjustment still pending, or rejected;
--              not_a_refund     a credit, or a reversal this app has no use
--                               for (a warning's, a credit's);
--              already_recorded this adjustment was already applied, under
--                               another event (created, then updated);
--              unhandled_event  an event type this app doesn't act on;
--              older_event      a completion older than the last one applied;
--              older_dispute    a chargeback or reversal older than the
--                               purchase's newest one.
--   plan, plan_changed  the account's plan after recompute_plan; null and
--            false unless the event was applied.
--   purchase_status     the purchase's status afterwards; null when the event
--            concerns no purchase of this app's.
--   already_pro         a completion that is NEW for its transaction, on an
--            account already holding another completed purchase: a second
--            payment, which the owner will want to refund.
-- ---------------------------------------------------------------------------

create or replace function public.apply_paddle_event(p_event jsonb, p_price_id text)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_event_id      text := p_event->>'event_id';
  v_event_type    text := p_event->>'event_type';
  v_data          jsonb := coalesce(p_event->'data', '{}'::jsonb);
  v_occurred_at   timestamptz;
  v_processed     timestamptz;
  v_outcome       text;
  v_reason        text;
  v_txn           text;
  v_purchase      public.purchases%rowtype;
  v_found         boolean := false;
  v_user          uuid;
  v_already_pro   boolean := false;
  v_action        text;
  v_adj_id        text;
  v_adj_status    text;
  v_adj_total     bigint;
  v_adj_currency  text;
  v_money_known   boolean;
  v_full_label    boolean;
  v_newest_dispute timestamptz;
  v_refunded_sum  bigint;
  v_refund_full   boolean;
  v_refunded      boolean;
  v_dispute       public.purchase_adjustments%rowtype;
  v_held          boolean;
  v_status        text;
  v_purchase_status text;
  v_plan          jsonb;
  v_state         text;
  v_message       text;
begin
  -- Without these there is nothing to dedupe on and nowhere to keep the
  -- payload, so this is the one refusal that raises rather than returning
  -- `failed`. The webhook only gets here with a signature-verified body.
  if v_event_id is null or v_event_type is null then
    raise exception 'Not a Paddle event: event_id and event_type are required'
      using errcode = '22023';
  end if;

  -- Parsed defensively so a malformed timestamp is still recorded, and then
  -- fails inside the protected block below with the payload kept.
  begin
    v_occurred_at := (p_event->>'occurred_at')::timestamptz;
  exception when others then
    v_occurred_at := null;
  end;

  -- Step 1: record the delivery — without the card details and addresses
  -- (paddle_payload_for_storage above). On a redelivery the conflicting row is
  -- locked by the upsert, so two copies of one event arriving at once queue up
  -- here: the second waits for the first to commit, then reads its
  -- processed_at.
  insert into public.webhook_events as w (event_id, event_type, occurred_at, payload)
  values (v_event_id, v_event_type, v_occurred_at,
          public.paddle_payload_for_storage(p_event))
  on conflict (event_id) do update
     set attempts = w.attempts + 1
  returning w.processed_at into v_processed;

  if v_processed is not null then
    return jsonb_build_object(
      'outcome', 'duplicate',
      'event_id', v_event_id,
      'event_type', v_event_type);
  end if;

  -- Step 2, inside its own exception block: a failure rolls back everything the
  -- event did — the purchase, the ledger, the plan, the room touch — but not
  -- step 1, so the payload survives together with the error that stopped it.
  begin
    if v_occurred_at is null then
      raise exception 'Event % has no usable occurred_at', v_event_id
        using errcode = '22023';
    end if;

    if v_event_type = 'transaction.completed' then
      v_txn := v_data->>'id';
      if v_txn is null then
        raise exception 'transaction.completed without a transaction id'
          using errcode = '22023';
      end if;
      -- Fail loudly rather than ignore: with no configured price, every
      -- purchase would be "not ours" and paying customers would get nothing
      -- while the webhook answered 200.
      if coalesce(p_price_id, '') = '' then
        raise exception 'apply_paddle_event needs the price id this app sells'
          using errcode = '22023';
      end if;

      -- Serializes every event about one transaction. Same 64-bit hash space as
      -- the per-session locks; a collision costs a wait, not correctness.
      perform pg_advisory_xact_lock(hashtextextended('paddle:' || v_txn, 0));

      select * into v_purchase
        from public.purchases
       where provider_transaction_id = v_txn
         for update;
      v_found := found;

      if coalesce(v_data->>'status', 'completed') <> 'completed' then
        v_outcome := 'ignored';
        v_reason := 'not_completed';

      -- "Ours" = sells the configured price, or create-checkout already wrote
      -- a pending row for it (which keeps a checkout opened just before a
      -- price change from being ignored after the customer paid).
      elsif not (
        v_found
        or exists (
          select 1
            from jsonb_array_elements(coalesce(v_data->'items', '[]'::jsonb)) i
           where i->'price'->>'id' = p_price_id)
      ) then
        v_outcome := 'ignored';
        v_reason := 'not_ours';

      elsif v_found and v_purchase.last_event_at is not null
            and v_occurred_at < v_purchase.last_event_at then
        v_outcome := 'stale';
        v_reason := 'older_event';
        v_user := v_purchase.user_id;

      else
        -- The buyer is whoever create-checkout wrote the pending row for. Only
        -- without one does custom_data speak, since a checkout can be opened by
        -- hand with any custom_data at all (which buys someone else Pro, at the
        -- buyer's own expense — harmless).
        v_user := v_purchase.user_id;
        if v_user is null then
          v_user := nullif(v_data->'custom_data'->>'user_id', '')::uuid;
        end if;
        -- Someone has paid and cannot be matched to an account. That is what
        -- monitoring is for, so it fails — and alerts — rather than recording a
        -- purchase nobody will ever see.
        if v_user is null then
          raise exception
            'Cannot tell who bought %: no pending purchase and no custom_data.user_id',
            v_txn
            using errcode = 'P0002';
        end if;

        -- A second payment (review L4): this completion is new for its
        -- transaction, and the account already holds another completed
        -- purchase. Under the per-account lock — the one recompute_plan takes,
        -- after this transaction's own, as before — so two purchases
        -- completing at once can't each miss the other.
        if not v_found or v_purchase.status = 'pending' then
          perform pg_advisory_xact_lock(hashtextextended(v_user::text, 0));
          v_already_pro := exists (
            select 1 from public.purchases
             where user_id = v_user
               and status = 'completed'
               and provider_transaction_id <> v_txn);
        end if;

        insert into public.purchases as p (
          user_id, provider_transaction_id, provider_customer_id, price_id,
          status, currency_code, subtotal, tax, total, completed_at, last_event_at)
        values (
          v_user,
          v_txn,
          v_data->>'customer_id',
          coalesce(v_purchase.price_id, p_price_id),
          'completed',
          v_data->>'currency_code',
          (v_data->'details'->'totals'->>'subtotal')::bigint,
          (v_data->'details'->'totals'->>'tax')::bigint,
          coalesce(v_data->'details'->'totals'->>'grand_total',
                   v_data->'details'->'totals'->>'total')::bigint,
          v_occurred_at,
          v_occurred_at)
        on conflict (provider_transaction_id) do update
           set user_id              = coalesce(p.user_id, excluded.user_id),
               provider_customer_id = coalesce(excluded.provider_customer_id,
                                               p.provider_customer_id),
               -- Only pending moves to completed. A refunded or charged-back
               -- purchase is not resurrected by a completion, even a newer one.
               status               = case when p.status = 'pending'
                                           then 'completed' else p.status end,
               currency_code        = excluded.currency_code,
               subtotal             = excluded.subtotal,
               tax                  = excluded.tax,
               total                = excluded.total,
               completed_at         = coalesce(p.completed_at, excluded.completed_at),
               last_event_at        = excluded.last_event_at;

        v_outcome := 'applied';
      end if;

    elsif v_event_type in ('adjustment.created', 'adjustment.updated') then
      v_txn        := v_data->>'transaction_id';
      v_action     := v_data->>'action';
      v_adj_status := v_data->>'status';
      v_adj_id     := v_data->>'id';

      -- Only an APPROVED refund, chargeback warning, chargeback or chargeback
      -- reversal can change anything. A refund pending approval, a rejected
      -- one, a credit and the reversal of a warning or a credit are ignored.
      -- (Decided 2026-11-24; chargeback warnings brought in, fullness by
      -- amount, and refunds adding up all from 2026-11-30 — see ROADMAP §7.)
      if v_adj_status is distinct from 'approved' then
        v_outcome := 'ignored';
        v_reason := 'not_approved';
      elsif coalesce(v_action, '') not in
              ('refund', 'chargeback_warning', 'chargeback', 'chargeback_reverse') then
        v_outcome := 'ignored';
        v_reason := 'not_a_refund';
      else
        if v_txn is null then
          raise exception 'Adjustment without a transaction_id'
            using errcode = '22023';
        end if;
        if v_adj_id is null then
          raise exception 'Adjustment without an id'
            using errcode = '22023';
        end if;

        perform pg_advisory_xact_lock(hashtextextended('paddle:' || v_txn, 0));

        select * into v_purchase
          from public.purchases
         where provider_transaction_id = v_txn
           for update;
        v_found := found;

        if not v_found then
          -- NOT OURS (review M4): this app already saw the transaction's
          -- completion and ignored it — another product's sale, on the same
          -- Paddle account — so no Pro was ever granted for it, and there is
          -- nothing for its refund to take back.
          if exists (
            select 1 from public.webhook_events
             where transaction_id = v_txn
               and event_type = 'transaction.completed'
               and outcome = 'ignored'
          ) then
            v_outcome := 'ignored';
            v_reason := 'not_ours';
          else
            -- NOT YET: the likeliest cause is ordering — the
            -- transaction.completed this adjusts has not arrived. Failing
            -- answers 500, Paddle retries, and by then it has; an ignored
            -- adjustment could never be applied once its purchase arrived.
            raise exception
              'No purchase for transaction % — its transaction.completed may not have arrived yet',
              v_txn
              using errcode = 'P0002';
          end if;

        elsif v_purchase.status = 'pending' then
          -- NOT YET, with a pending row (review L1): create-checkout wrote it,
          -- but the payment it records hasn't been reported completed, so
          -- there is no amount to judge this against. Fails and is retried,
          -- exactly as for a transaction never seen.
          raise exception
            'Purchase for transaction % is still pending — its transaction.completed may not have arrived yet',
            v_txn
            using errcode = 'P0002';

        else
          v_user := v_purchase.user_id;

          -- What this adjustment is worth. Both sides are tax-inclusive minor
          -- units: totals.total is subtotal + tax, and purchases.total is the
          -- grand_total the buyer was charged, so a refund of the pre-tax
          -- price alone doesn't cover it. The money decides whenever both
          -- sides have it (fullness by amount, not by Paddle's label, since
          -- 2026-11-30: Paddle defaults `type` to partial whenever items are
          -- listed). With no money to compare, only Paddle saying "full" —
          -- the top-level type, or every item — makes it full: the
          -- conservative reading, which never takes Pro away on a guess. CASE,
          -- not AND, wherever a later test could raise on input an earlier one
          -- ruled out — SQL doesn't promise AND's order.
          v_adj_total := case
            when v_data->'totals'->>'total' ~ '^[0-9]{1,18}$'
            then (v_data->'totals'->>'total')::bigint
          end;
          v_adj_currency := coalesce(v_data->'totals'->>'currency_code',
                                     v_data->>'currency_code');
          v_money_known := v_purchase.total is not null
                           and v_adj_total is not null
                           and v_adj_currency is not null
                           and v_purchase.currency_code is not null;
          v_full_label := coalesce(v_data->>'type', '') = 'full'
            or case
                 when v_money_known then false
                 when jsonb_typeof(v_data->'items') = 'array'
                 then jsonb_array_length(v_data->'items') > 0
                      and not exists (
                        select 1 from jsonb_array_elements(v_data->'items') i
                         where i->>'type' is distinct from 'full')
                 else false
               end;

          -- Disputes are ordered only against each other (review M1): a
          -- chargeback or reversal older than the purchase's newest one is
          -- stale. Refunds are never stale — money returned stays returned,
          -- whatever order Paddle delivers it in.
          if v_action in ('chargeback', 'chargeback_reverse') then
            select max(occurred_at) into v_newest_dispute
              from public.purchase_adjustments
             where purchase_id = v_purchase.id
               and action in ('chargeback', 'chargeback_reverse');
          end if;

          -- Recorded once per adjustment, whichever event reports it first.
          insert into public.purchase_adjustments (
            purchase_id, adjustment_id, action, amount, currency_code,
            full_by_label, occurred_at, event_id, recorded_at)
          values (
            v_purchase.id, v_adj_id, v_action, v_adj_total, v_adj_currency,
            v_full_label, v_occurred_at, v_event_id, clock_timestamp())
          on conflict (purchase_id, adjustment_id) do nothing;

          if not found then
            v_outcome := 'ignored';
            v_reason := 'already_recorded';

          elsif v_newest_dispute is not null and v_occurred_at < v_newest_dispute then
            -- Kept in the ledger, where it changes nothing: the newer dispute
            -- event still decides.
            v_outcome := 'stale';
            v_reason := 'older_dispute';

          else
            -- REFUNDED: once, for good. Every approved refund and chargeback
            -- warning counts — Paddle refunds the buyer when it raises a
            -- warning — added up in the purchase's own currency, and the
            -- purchase is refunded when they reach its price or when any one
            -- of them Paddle itself called full.
            select coalesce(sum(a.amount) filter (
                              where a.currency_code = v_purchase.currency_code), 0),
                   coalesce(bool_or(a.full_by_label), false)
              into v_refunded_sum, v_refund_full
              from public.purchase_adjustments a
             where a.purchase_id = v_purchase.id
               and a.action in ('refund', 'chargeback_warning');

            v_refunded := v_purchase.refunded_at is not null
              or v_refund_full
              or (v_purchase.total is not null and v_refunded_sum >= v_purchase.total);

            -- DISPUTED: decided by the newest chargeback or reversal alone. A
            -- chargeback holds money until it is reversed; it ends Pro when it
            -- takes the whole price, or what the refunds left of it — a small
            -- refund and a chargeback for the rest return everything.
            select * into v_dispute
              from public.purchase_adjustments a
             where a.purchase_id = v_purchase.id
               and a.action in ('chargeback', 'chargeback_reverse')
             order by a.occurred_at desc, a.recorded_at desc
             limit 1;

            v_held := found
              and v_dispute.action = 'chargeback'
              and (v_dispute.full_by_label
                   or (v_purchase.total is not null
                       and v_dispute.currency_code = v_purchase.currency_code
                       and v_refunded_sum + coalesce(v_dispute.amount, 0) >= v_purchase.total));

            -- A purchase counts toward Pro only if it is paid, not refunded,
            -- and not lost to a dispute. Refunded wins over disputed: a
            -- reversal returns what the dispute held, never a refund.
            v_status := case
              when v_refunded then 'refunded'
              when v_held then 'chargeback'
              else 'completed'
            end;

            update public.purchases
               set status        = v_status,
                   refunded_at   = case when v_refunded
                                        then coalesce(refunded_at, v_occurred_at) end,
                   revoked_at    = case when v_status = 'completed' then null
                                        else coalesce(revoked_at, v_occurred_at) end,
                   last_event_at = greatest(last_event_at, v_occurred_at)
             where id = v_purchase.id;

            v_outcome := 'applied';
          end if;
        end if;
      end if;

    else
      v_outcome := 'ignored';
      v_reason := 'unhandled_event';
    end if;

    -- Recompute the plan from purchases. Skipped when the account is gone
    -- (user_id SET NULL): there is no plan left to change.
    if v_outcome = 'applied' and v_user is not null then
      v_plan := public.recompute_plan(v_user);
    end if;

    if v_txn is not null and (v_found or v_outcome = 'applied') then
      select status into v_purchase_status
        from public.purchases
       where provider_transaction_id = v_txn;
    end if;

    update public.webhook_events
       set processed_at = now(),
           outcome      = v_outcome,
           reason       = v_reason,
           error        = null
     where event_id = v_event_id;

  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_message = message_text;
    update public.webhook_events
       set outcome = 'failed',
           reason  = null,
           error   = v_state || ': ' || v_message
     where event_id = v_event_id;
    return jsonb_build_object(
      'outcome', 'failed',
      'event_id', v_event_id,
      'event_type', v_event_type,
      'transaction_id', v_txn,
      'user_id', v_user,
      'sqlstate', v_state,
      'error', v_message);
  end;

  return jsonb_build_object(
    'outcome', v_outcome,
    'reason', v_reason,
    'event_id', v_event_id,
    'event_type', v_event_type,
    'transaction_id', v_txn,
    'user_id', v_user,
    'plan', v_plan->>'plan',
    'plan_changed', coalesce((v_plan->>'plan_changed')::boolean, false),
    'purchase_status', v_purchase_status,
    'already_pro', v_already_pro);
end;
$$;

-- Postgres grants EXECUTE to PUBLIC by default and Supabase's default ACL adds
-- anon and authenticated by name; only service_role may call this.
revoke execute on function public.apply_paddle_event(jsonb, text)
  from public, anon, authenticated;
grant execute on function public.apply_paddle_event(jsonb, text) to service_role;
