-- ---------------------------------------------------------------------------
-- A refund is full by its money, not by Paddle's label (2026-11-30).
--
-- Found in the sandbox run. The owner refunded a whole $60.00 test purchase
-- from Paddle's dashboard; Paddle showed "Full refund issued" and an adjusted
-- total of $0.00, yet both adjustment events arrived with type "partial" at
-- the top level — Paddle defaults `type` to partial whenever an adjustment
-- lists items, which a dashboard refund does. apply_paddle_event trusted the
-- label, ignored both, and the account stayed Pro.
--
-- This redefines apply_paddle_event with one change, in the adjustment branch:
-- an approved refund, chargeback, chargeback warning or chargeback reversal
-- counts as full when its totals.total covers the purchase's charged total in
-- the same currency, or its top-level type says full, or — with no money to
-- compare — every item says full. Everything else is unchanged from
-- 20261124112531_phase3c_purchases.sql, which is already applied in
-- production and so is not edited again. The rule is spelled out where it is
-- applied, below.
--
-- Deliberately NOT done here: reprocessing the refund that was ignored. Its
-- webhook_events row is marked processed, so a replay from Paddle would come
-- back `duplicate`; that one is fixed by hand (delete the row, replay the
-- notification — see the PR), not by a migration quietly rewriting history.
--
-- create or replace keeps the function's existing privileges; they are
-- restated at the end anyway, so this file says on its own who may call it.
-- ---------------------------------------------------------------------------

create or replace function public.apply_paddle_event(p_event jsonb, p_price_id text)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_event_id    text := p_event->>'event_id';
  v_event_type  text := p_event->>'event_type';
  v_data        jsonb := coalesce(p_event->'data', '{}'::jsonb);
  v_occurred_at timestamptz;
  v_processed   timestamptz;
  v_outcome     text;
  v_txn         text;
  v_purchase    public.purchases%rowtype;
  v_found       boolean := false;
  v_user        uuid;
  v_action      text;
  v_adj_total   bigint;
  v_adj_currency text;
  v_full        boolean;
  v_adj_status  text;
  v_status      text;
  v_old_plan    text;
  v_new_plan    text;
  v_changed     boolean := false;
  v_state       text;
  v_message     text;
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

  -- Step 1: record the delivery. On a redelivery the conflicting row is locked
  -- by the upsert, so two copies of one event arriving at once queue up here:
  -- the second waits for the first to commit, then reads its processed_at.
  insert into public.webhook_events as w (event_id, event_type, occurred_at, payload)
  values (v_event_id, v_event_type, v_occurred_at, p_event)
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
  -- event did — the purchase, the plan, the room touch — but not step 1, so the
  -- payload survives together with the error that stopped it.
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

      if coalesce(v_data->>'status', 'completed') <> 'completed'
         or not (
           v_found
           or exists (
             select 1
               from jsonb_array_elements(coalesce(v_data->'items', '[]'::jsonb)) i
              where i->'price'->>'id' = p_price_id)
         ) then
        v_outcome := 'ignored';

      elsif v_found and v_purchase.last_event_at is not null
            and v_occurred_at < v_purchase.last_event_at then
        v_outcome := 'stale';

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

      -- The refund policy: only an APPROVED refund, chargeback, chargeback
      -- warning or chargeback reversal can change anything, and only when it
      -- is FULL — which is decided further down, by its money. A refund
      -- pending approval, a rejected one, a credit and a warning's reversal
      -- are ignored here. (Decided 2026-11-24, chargeback warnings brought in
      -- on 2026-11-30, fullness by amount from 2026-11-30; see ROADMAP §7.)
      if v_adj_status is distinct from 'approved'
         or coalesce(v_action, '') not in
              ('refund', 'chargeback', 'chargeback_warning', 'chargeback_reverse') then
        v_outcome := 'ignored';
      else
        if v_txn is null then
          raise exception 'Adjustment without a transaction_id'
            using errcode = '22023';
        end if;

        perform pg_advisory_xact_lock(hashtextextended('paddle:' || v_txn, 0));

        select * into v_purchase
          from public.purchases
         where provider_transaction_id = v_txn
           for update;

        -- Fails rather than being ignored, because the likeliest cause is
        -- ordering: the transaction.completed this refunds has not arrived yet.
        -- Failing answers 500, Paddle retries, and by then it has. Since
        -- fullness is judged against the purchase, this now covers every
        -- approved adjustment, whatever its label — an ignored one could never
        -- be applied once its purchase did arrive.
        if not found then
          raise exception
            'No purchase for transaction % — its transaction.completed may not have arrived yet',
            v_txn
            using errcode = 'P0002';
        end if;

        -- FULL BY MONEY, NOT BY LABEL (2026-11-30). The owner refunded a whole
        -- purchase from Paddle's dashboard and both events arrived as
        -- type "partial": Paddle defaults `type` to partial whenever items
        -- are listed, so the label alone can't be trusted. An adjustment is
        -- full when:
        --   * its top-level type says "full"; or
        --   * its money covers the purchase: totals.total at least the
        --     purchase's `total`, in the same currency. Both are
        --     tax-inclusive minor units — totals.total is subtotal + tax, and
        --     `total` is the grand_total the buyer was charged — so a refund of
        --     the pre-tax price alone stays partial; or
        --   * there is no money to compare — the purchase has no recorded total
        --     (a pending row whose transaction.completed hasn't landed), or the
        --     adjustment's amount or currency is missing — and EVERY item says
        --     "full". This is the conservative reading: with neither the money
        --     nor all the items saying so, the buyer keeps Pro rather than lose
        --     it on a guess.
        -- Anything else is a partial adjustment and changes nothing: the
        -- approved policy. CASE, not AND, wherever a later test could raise on
        -- input an earlier one ruled out — SQL doesn't promise AND's order.
        v_adj_total := case
          when v_data->'totals'->>'total' ~ '^[0-9]{1,18}$'
          then (v_data->'totals'->>'total')::bigint
        end;
        v_adj_currency := coalesce(v_data->'totals'->>'currency_code',
                                   v_data->>'currency_code');
        v_full := coalesce(v_data->>'type', '') = 'full'
          or case
               when v_purchase.total is not null
                    and v_adj_total is not null
                    and v_adj_currency is not null
                    and v_purchase.currency_code is not null
               then v_adj_currency = v_purchase.currency_code
                    and v_adj_total >= v_purchase.total
               else case
                      when jsonb_typeof(v_data->'items') = 'array'
                      then jsonb_array_length(v_data->'items') > 0
                           and not exists (
                             select 1 from jsonb_array_elements(v_data->'items') i
                              where i->>'type' is distinct from 'full')
                      else false
                    end
             end;

        if not coalesce(v_full, false) then
          v_outcome := 'ignored';
        elsif v_purchase.last_event_at is not null
           and v_occurred_at < v_purchase.last_event_at then
          v_outcome := 'stale';
        else
          v_status := case v_action
            when 'refund'     then 'refunded'
            -- Paddle raises a warning on an early fraud alert and refunds the
            -- buyer itself to head the chargeback off, so it is recorded as the
            -- refund it is. That is also what keeps a chargeback_reverse from
            -- restoring it below: a reversal returns what a chargeback held,
            -- and a warning held nothing — the buyer already has the money.
            when 'chargeback_warning' then 'refunded'
            when 'chargeback' then 'chargeback'
            -- A won dispute restores only what the dispute took.
            else case when v_purchase.status = 'chargeback'
                      then 'completed' else v_purchase.status end
          end;

          update public.purchases
             set status        = v_status,
                 revoked_at    = case
                                   when v_status in ('refunded', 'chargeback')
                                     then coalesce(revoked_at, v_occurred_at)
                                   when v_status = 'completed' then null
                                   else revoked_at
                                 end,
                 last_event_at = v_occurred_at
           where id = v_purchase.id;

          v_user := v_purchase.user_id;
          v_outcome := 'applied';
        end if;
      end if;

    else
      v_outcome := 'ignored';
    end if;

    -- Recompute the plan from purchases. Skipped when the account is gone
    -- (user_id SET NULL): there is no plan left to change.
    if v_outcome = 'applied' and v_user is not null then
      -- The per-account lock, keyed exactly as transfer_room_ownership keys
      -- its own. Two events about DIFFERENT transactions of one buyer — a
      -- refund of one purchase racing the completion of another — would each
      -- recompute from a snapshot missing the other's write, and the last to
      -- commit would win. Taken after the purchase write, so whichever waits
      -- re-reads a total that includes the other's.
      perform pg_advisory_xact_lock(hashtextextended(v_user::text, 0));

      v_old_plan := public.account_plan(v_user);
      v_new_plan := case
        when exists (
          select 1 from public.purchases
           where user_id = v_user and status = 'completed')
        then 'pro' else 'free'
      end;

      if v_new_plan is distinct from v_old_plan then
        -- enforce_pro_requires_account (Phase 3b) fires here, with no
        -- service_role exemption: an anonymous buyer makes this raise 23514,
        -- which lands in the handler below with the payload kept.
        insert into public.entitlements as e (user_id, plan, updated_at)
        values (v_user, v_new_plan, now())
        on conflict (user_id) do update
           set plan = excluded.plan, updated_at = excluded.updated_at;

        -- How open rooms find out without `entitlements` being published:
        -- `sessions` already is, so every device in these rooms — the
        -- courtside tablet included, which is not the owner and could never
        -- read `entitlements` — gets an UPDATE and reloads its limits.
        -- Touched only when the plan actually moved, so a replay or a no-op
        -- refresh does not make every open room reload for nothing.
        update public.sessions
           set updated_at = now()
         where owner_id = v_user;

        v_changed := true;
      end if;
    end if;

    update public.webhook_events
       set processed_at = now(),
           outcome      = v_outcome,
           error        = null
     where event_id = v_event_id;

  exception when others then
    get stacked diagnostics v_state = returned_sqlstate, v_message = message_text;
    update public.webhook_events
       set outcome = 'failed',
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
    'event_id', v_event_id,
    'event_type', v_event_type,
    'transaction_id', v_txn,
    'user_id', v_user,
    'plan', v_new_plan,
    'plan_changed', v_changed);
end;
$$;

-- Postgres grants EXECUTE to PUBLIC by default and Supabase's default ACL adds
-- anon and authenticated by name; only service_role may call this.
revoke execute on function public.apply_paddle_event(jsonb, text)
  from public, anon, authenticated;
grant execute on function public.apply_paddle_event(jsonb, text) to service_role;
