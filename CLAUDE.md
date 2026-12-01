# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A real-time badminton court queueing tool for club nights. An organizer creates a room (`/s/CODE`),
adds players with skill levels, sets 1–6 courts, and the app auto-picks fair groups of four. State
syncs live across every device in the room.

Product direction, phase status, and the "why" behind past decisions live in [ROADMAP.md](ROADMAP.md) —
read its **Decisions & open questions** section before changing anything about rooms, auth, or roles.

## Commands

```bash
npm run dev            # dev server
npm run build          # production build
npm run lint           # ESLint
npm test               # full suite (vitest run)
npm run test:watch     # watch mode
```

Local Supabase stack (Docker required — needed for most of the test suite):

```bash
npm run db:start                      # boots the stack, applies supabase/migrations/*
npx supabase status -o env > .env.test  # write connection details the tests read
npm test
npm run db:reset                      # re-apply all migrations from scratch
npm run db:stop
```

Single test file / single test:

```bash
npx vitest run tests/rpc/start_game.test.ts
npx vitest run -t "lets a stranger add, queue and delete players"
```

Edge Functions (Deno — see "Edge Functions" below):

```bash
npm run functions:check                 # deno check; the only type check they get
npx supabase functions serve --env-file tests/fixtures/functions.env   # serve with the test fixture
set -a; . tests/fixtures/functions.env; set +a; npx vitest run tests/functions   # HTTP suite
```

Only `tests/logic/` and `tests/lib/` run without the local stack; `tests/rpc/` and `tests/rls/` need it,
and `tests/functions/` also needs the functions served as above — it **skips itself** unless
`FUNCTIONS_URL` and the fixture's `PADDLE_WEBHOOK_SECRET` are both in the environment, so a plain
`npm test` stays green without them. CI serves them and loads the fixture on every run.

**If a served function answers `503 BOOT_ERROR`**, read the serve log: on a machine behind a
TLS-intercepting proxy or antivirus (this owner's has Avast's HTTPS scanning), the edge-runtime
container rejects the re-signed certificate (`invalid peer certificate: UnknownIssuer`) while fetching
the functions' `npm:` packages, and it ignores `DENO_CERT`. What works: run `npm run functions:check`
on the host (whose Deno trusts the system store) and copy its npm cache into the runtime's cache
volume —
`docker run --rm -v supabase_edge_runtime_badminton-queueing-app:/deno-dir -v "%LOCALAPPDATA%\deno\npm:/src:ro" alpine cp -r /src/registry.npmjs.org /deno-dir/npm/`
— then serve again. Local only; CI and production fetch directly.

CI ([.github/workflows/test.yml](.github/workflows/test.yml)) boots the stack on a **pinned** CLI
(3.3.0) and writes `.env.test` with the same `supabase status -o env > .env.test` a local run uses.
It used to append that output to `$GITHUB_ENV` instead, which keeps the CLI's quotes — `API_URL`
arrived as `"http://127.0.0.1:55321"`, quote marks included, supabase-js refused it in every DB test
file, and no CI run passed until 2026-11-24. Locally `npx supabase` resolves to the *latest* CLI, so
when CI fails and local doesn't, compare `npx supabase --version` with the pin first.

The local stack listens on **55321–55329**, not the CLI's default 54321–54329, so it can run
alongside another local Supabase project (only one stack can own a port, and every project gets the
same defaults). Local only — CI boots its own stack and production is unaffected — but it does mean
`.env.local` needs the shifted API URL for `npm run dev` against local, and `.env.test` must be
regenerated after any port change.

If DB tests fail *en masse* with 20s timeouts rather than assertion errors, suspect resource
contention rather than your change: vitest runs files in parallel, and a machine hosting a second
Supabase stack — or a `npm run dev` pointed at the local one — can't keep up. Check the failure
*kind* first; timeouts with zero assertion errors is the tell. Then:

```bash
npx vitest run --no-file-parallelism   # whole suite, serialized — the reliable signal
```

That's usually enough. `npx vitest run <one file>` narrows further if it isn't.

## Architecture

### Containment modules

Everything that touches the database goes through [app/lib/sessionStore.ts](app/lib/sessionStore.ts);
everything that touches Supabase Auth goes through [app/lib/auth.ts](app/lib/auth.ts). No component,
hook, or page calls `supabase.*` directly. Preserve this — a new feature that needs data adds a
function to `sessionStore`, it does not import the client. That includes the Edge Functions: the
browser reaches them only through `sessionStore.createCheckout` / `syncPurchase`
(`supabase.functions.invoke`).

Phase 3c added a third: [app/lib/paddle.ts](app/lib/paddle.ts) is the only importer of
`@paddle/paddle-js`. It runs the checkout overlay and localizes the price, and that is all it is
trusted with — what is *sold* is decided server-side (see "Purchases" below).

Layering: pages/components → [useSession](app/hooks/useSession.ts) / [useAuth](app/hooks/useAuth.ts) / [usePurchase](app/hooks/usePurchase.ts) → `sessionStore` / `auth` / `paddle` → Supabase / Paddle.

### The data model is players-only

There is no queue table and no courts table. A `players` row's `status` (`idle` / `queued` / `playing`)
plus `queue_position`, `court_no`, `court_slot` **is** the queue and court state.
`assembleSession()` in `sessionStore` derives the in-memory `SessionState` (`queue[]`, `games[]`) from
those columns each load. So a queue or court feature is almost always a change to player columns and
to `assembleSession`, not a new table.

Row shapes are `snake_case`; the app's types ([app/lib/types.ts](app/lib/types.ts)) are `camelCase`.
`sessionStore` is the only place that translation happens.

### Multi-row writes must be RPCs

Any mutation that reads-then-writes, or touches multiple rows whose consistency matters, lives as a
Postgres function in [supabase/migrations/](supabase/migrations/) — `enqueue_players`, `start_game`,
`shuffle_queue_front`, `set_courts`. Each takes `pg_advisory_xact_lock` on the session id so two
organizers acting at once serialize instead of clobbering each other (two devices tapping "Start game"
must fill different courts, not double-book one).

These are `SECURITY INVOKER` **on purpose**: the function runs as the caller, so table RLS still
applies and ownership rules are inherited for free. Three exceptions are `SECURITY DEFINER`, all
because they write a column no caller may write directly, so each re-checks its own rule in its body:
`set_room_lock` re-checks **ownership**; `set_room_name` re-checks **editability**
(`session_is_editable`) — a name is content, open to anyone holding the code, where the lock is a
security control; and `transfer_room_ownership` re-checks a **claim ticket** plus the room cap. The
latter two have a second, independent reason to bypass RLS; see the plan-limits section below.

Single-row writes (add player, set games played, remove from queue, end game) go through PostgREST
directly and don't need an RPC.

### No optimistic updates

`useSession`'s `act()` wrapper awaits the write, then reloads the whole session; Realtime propagates
the change to *other* devices. Failures surface as a dismissible error banner. A new mutation is added
to the `actions` object in `useSession` and wrapped in `act` — don't hand-roll local state patching.

### Security model: capability URL, open by default, owner-lockable

- **SELECT is open** on both tables to `anon`. A visitor must be able to resolve a share code before
  anything is known about them. Locking restricts writes, never reads.
- **Writes are open by default** even to strangers holding the code. This is the product, not an
  oversight: on club night the organizer's phone, the courtside tablet, and a co-organizer all need
  to edit. Player writes are gated by `session_is_editable(session_id)`.
- **Ownerless rooms stay open.** `owner_id` is `ON DELETE SET NULL`, so a locked room whose owner
  deleted their account would otherwise be editable by nobody. Every predicate carries an
  `owner_id is null` arm. Keep it.
- **Column grants, not policies, protect ownership.** `anon`/`authenticated` hold `UPDATE (courts,
  updated_at)` on `sessions` and nothing else, so `owner_id`, `share_code`, `locked` and `name`
  cannot be written through PostgREST at all. That's what lets `set_courts` stay open to non-owners
  safely.
  `players` is grant-restricted the same way: `UPDATE` covers name, skill, games_played, status,
  queue_position, court_no and court_slot, so `session_id` can't be rewritten to walk a player into
  another room past its player cap.

`RoomClient`'s `readOnly` flag mirrors `session_is_editable()` in SQL. If you change one, change the
other — the SQL is the real gate, the flag just keeps the UI honest.

### Plan limits are a second predicate family, asking a different question

`session_is_editable(session_id)` asks *"may the caller write here?"*. A plan cap asks *"what plan
does this room's **owner** have?"* — with no reference to `auth.uid()`, because the person changing
courts on club night is usually a stranger holding the share code. Don't bolt a plan clause onto
`session_is_editable`; the two answer different questions.

The numbers live in exactly one place, `plan_limits(plan)`. Everything else derives:
`account_plan(user_id)` → the plan on an account, `room_owner_plan(owner_id)` → the same but `null`
owner means **`pro`** (ownerless falls back to permissive, as it does for editing), and
`session_limits(session_id)` / `my_limits()` → what the UI reads so its gates can't drift from the
server's. Retuning a limit should be a one-line migration and nothing else.

**Where each cap lives is forced, not stylistic:**

- **Courts → the `sessions_update` / `sessions_insert` `with check`.** Not inside `set_courts`:
  the column grant above means `courts` is writable straight through PostgREST, so a check in the
  RPC is one `PATCH` from bypass. A `with check` failure also *raises* 42501 (a `using` failure
  silently matches no rows), which is what rolls `set_courts`' player-idling UPDATE back with it.
- **Players → an `AFTER INSERT … FOR EACH STATEMENT` trigger.** `addPlayers` sends the batch as one
  INSERT, and under READ COMMITTED every row is checked against the statement's opening snapshot —
  so a count in a `with check` or a `BEFORE ROW` trigger sees "0 players" for all of them and the
  whole batch lands. Only a statement-level AFTER trigger sees the real total. It takes the same
  `pg_advisory_xact_lock` the RPCs take.
- **Rooms → the `sessions_insert` `with check`**, counting through `owned_room_count()`.

**The court cap's blast radius reaches every other column.** A `with check` is evaluated against the
NEW row on *every* UPDATE, not only ones touching the column it names — so on a **grandfathered** room
(above its owner's cap, which it deliberately keeps) an update that changes something else entirely is
refused 42501 too. RLS can't reference `OLD`, so the clause can't be made conditional on `courts`
actually changing, and a second permissive policy carving out the other column would be a hole:
permissive policies are OR'd and can't be column-scoped, so a court raise would pass through it. This
is why `set_room_name` is a `SECURITY DEFINER` RPC rather than a widened column grant, and why **any
future writable column on `sessions` needs the same treatment.** Characterized by "refuses an
unrelated update to a room already above the cap" in `tests/rls/plan_limits.test.ts`.

**Two asymmetries that will bite you.** RLS policies exempt `service_role` automatically; a trigger
does not, so `enforce_player_limit` checks `current_user` itself — without that, every test helper
seeding a full board breaks. And it is `SECURITY INVOKER` for that reason: inside a `SECURITY
DEFINER` function `current_user` is the function's *owner*, not the caller.

Postgres also refuses transition tables on a multi-event trigger **and** on a trigger with a column
list (`0A000` both ways). That's why there's no `update of session_id` trigger — the column grant
covers it instead, at no cost to the hot paths.

**`transfer_room_ownership` is the room cap's second consumer**, because `owned_room_count` is only
consulted by `sessions_insert` and a transfer is an UPDATE. It derives from the same
`owned_room_count()` + `plan_limits(account_plan(…))` rather than restating a number — but note the
off-by-one: the policy asks `count < max` (its own row isn't in yet), the transfer asks
`count + n <= max`. It refuses all-or-nothing and **raises**, which is what leaves the ticket
redeemable: the exception rolls the claim back, so the user can delete a room and retry the same
nonce. Measured — a build that refuses by *returning* eats the ticket silently
(`tests/rpc/transfer_room_ownership.test.ts`, "leaves the ticket unredeemed").

`enforce_pro_requires_account` on `entitlements` enforces `plan = 'pro' ⇒ is_anonymous = false` with
**no `service_role` exemption** — the opposite of `enforce_player_limit`, and for the opposite reason:
that one exempts `service_role` so helpers can seed past a product limit, this one is guarding against
`service_role` itself, since it holds the only grant on that table and a replayed Phase 3c webhook is
exactly what could violate the invariant. Exempting nobody is also what frees it to be `SECURITY
DEFINER` (required, to read `auth.users`): the `current_user`-is-the-owner trap only bites a function
that needs to know who is calling.

### Auth: anonymous-on-create only

`ensureUser()` is called from exactly one place — `createSession`. Creating a room signs the organizer
in anonymously so the room has an owner from the first tap with no sign-up wall; `linkIdentity` later
upgrades that same user id to Google, so their rooms come with them. **Someone who merely opens a
shared link stays unauthenticated** — that's deliberate (MAU counts organizers, not players). Don't
add `ensureUser` calls to join or view paths.

### The identity chain, and the one thing auth-js will not tell you

`linkIdentity` keeps the user id, so rooms follow. When it can't — the Google account already exists
as its own user, or manual linking is disabled on the project (**Supabase's default**, so check it
before assuming this path is rare) — the app falls back to a plain sign-in, which is a *different*
user id. `room_claims` + `transfer_room_ownership` are how the rooms catch up.

**The trap:** `linkIdentity` calls `window.location.assign` and returns `error: null` before the
provider is consulted. The real refusal is decided after the redirect back, lands on auth-js's
`initializePromise`, and is awaited-and-discarded by every internal consumer — so it never reaches
`onAuthStateChange` and never reaches `useAuth`. The **only** surviving evidence is the URL:
`_getSessionFromURL` clears the fragment on success but throws before that on error. Hence
[app/lib/authReturn.ts](app/lib/authReturn.ts) and the `/auth/return` route. Parse hash *and* query
with query winning, exactly as auth-js's own `parseParametersFromURL` does.

Two rules that keep the chain safe: **a ticket is written only immediately before `signInWithOAuth`,
never before `linkIdentity`** (so a stashed nonce doubles as the "already retried" flag and there's no
redirect loop); and **if writing the ticket fails, do not sign in** — that discards the identity with
no way back. Orchestration lives in [useAuth](app/hooks/useAuth.ts), not `auth.ts`, because it needs
both containment modules and `sessionStore` already imports `auth` (the reverse would be a cycle).

### Purchases: Pro is derived, and one function decides

Paddle is the merchant of record. `plan = 'pro'` is **never set directly**: it is recomputed after
every event as "this account holds at least one `purchases` row that is `completed`" — paid, not
refunded, not lost to a dispute. That is what lets out-of-order delivery, buying twice and partial
refunds need no special cases — there is no "turn Pro off" event that can overtake the "turn it on"
one. A plan written by hand into `entitlements` is overwritten by the next event for that account.
The recompute is its own function, **`recompute_plan(user_id)`** (service_role only), which is also
what an operator calls after correcting a purchase by hand.

Every path to a plan change goes through **`apply_paddle_event(p_event, p_price_id)`** — created by
[20261124112531_phase3c_purchases.sql](supabase/migrations/20261124112531_phase3c_purchases.sql) and
**currently defined by
[20261130180000_refunds_stick_and_add_up.sql](supabase/migrations/20261130180000_refunds_stick_and_add_up.sql)**:
the webhook, and "Verify purchase" (which wraps an API transaction as a made-up
`sync:<txn>:<updated_at>` event, dated by `billed_at`). It is `SECURITY INVOKER` and callable by
`service_role` alone. Its result carries a `reason` for every `ignored` or `stale` outcome (also kept
on the `webhook_events` row), the purchase's status afterwards, and `already_pro` for a second
payment on an account that had Pro — what the Edge Functions alert on. Rules a change must keep:

- **Dedupe on Paddle's `event_id`.** Step 1 upserts the payload into `webhook_events`
  (`attempts + 1` on conflict); an event with `processed_at` set returns `duplicate`. Two copies
  arriving at once serialize on that row.
- **No card details or addresses are stored** (2026-11-30). Step 1 stores
  `paddle_payload_for_storage(p_event)`: every payment's `method_details` (brand, last four, expiry,
  cardholder name) and `data.address` / `business` / `customer` removed, and an event type the app
  doesn't act on kept as a bare reference. Both paths store through it; the privacy policy depends
  on it.
- **A failed event stays unprocessed.** Step 2 runs in an inner `BEGIN … EXCEPTION`: on failure the
  effects roll back but the payload and `sqlstate: message` are kept, `processed_at` stays null, and
  the webhook answers 500 — so Paddle's retry (60 over ~2 days live, 3 over ~2 min in the sandbox)
  runs it again. Marking a failure processed would turn every retry into a silent `duplicate`.
- **Order by `occurred_at`, never by delivery — but only what can be overtaken.** A completion
  older than its purchase's `last_event_at` is `stale`; a chargeback or reversal older than the
  purchase's newest one is `stale`. **A refund is never stale**: money returned stays returned,
  whatever order it arrives in. (Judged against one `last_event_at`, a refund delivered after a
  newer chargeback was dropped, and the reversal then restored Pro.)
- **"Not ours" vs "not yet".** An approved adjustment with no completed purchase behind it is
  `ignored` (`not_ours`) when that transaction's `transaction.completed` was itself ignored —
  another product on the same Paddle account, whose refunds would otherwise fail for two days. Any
  other — a transaction never seen, or create-checkout's row still `pending` — **fails** (P0002),
  so Paddle's retry brings it back once the completion has landed: before that there is no amount
  to judge it against.
- **"Ours"** = sells `p_price_id` **or** create-checkout already wrote a pending row for it. The price
  is a parameter (it differs between sandbox and live and lives with the functions' secrets); the
  pending-row arm keeps a checkout opened just before a price change from being ignored after the
  customer paid.
- **The refund policy: refunds add up, and a refund sticks** (2026-11-30). Every approved refund /
  chargeback_warning / chargeback / chargeback_reverse on a completed purchase goes into
  `purchase_adjustments`, **once per Paddle adjustment id** — adjustment.created and
  adjustment.updated both report a refund, either may say approved. The purchase's status is
  derived from that ledger:
  - **`refunded`** once the refunds and chargeback warnings (Paddle refunds the buyer when it raises
    one), in the purchase's currency, reach its `total` — both tax-inclusive minor units; `total`
    stores `grand_total` — or any one of them Paddle itself called full (top-level `type` "full",
    or every item "full" when there is no amount to compare). `refunded_at` is set then and **never
    cleared**, and the constraint `purchases_refunded_at_matches_status` ties it to `status =
    'refunded'`: no chargeback, reversal, later function or one-column hand edit can count a
    refunded purchase toward Pro again.
  - **`chargeback`** while the newest dispute event is a chargeback that takes the whole price, or
    what the refunds left of it (a small refund, then a dispute for the rest).
  - **`completed`** otherwise — so a won dispute restores Pro, unless the buyer was refunded too.

  **"Full" is decided by money, never by Paddle's `type` label alone**: a whole-purchase refund
  made from Paddle's dashboard arrives as `type: "partial"` (Paddle defaults it whenever items are
  listed). A refund that leaves money paid keeps Pro and is still recorded — `applied`, purchase
  `completed` — because the next one may complete the sum. Pending and rejected adjustments,
  credits and a warning's reversal are `ignored`. Nothing is taken from rooms — grandfathering, as
  in 3a.
- **Open rooms learn by being touched.** When the plan moves, the same transaction bumps
  `updated_at` on the owner's rooms; `sessions` is already published, so every open device reloads
  its limits — the courtside tablet included, which isn't the owner and could never read
  `entitlements`. Touch only on a real change, or every replay reloads every room.
- `enforce_pro_requires_account` is still the last line: an anonymous buyer makes the entitlements
  write raise 23514, which lands as `failed` with the payload kept.

The buyer's side ([usePurchase](app/hooks/usePurchase.ts) → [lib/purchase.ts](app/lib/purchase.ts),
unit-tested): sign in → `createCheckout` → Paddle overlay → poll `my_limits()` ~1/s for 30 s → one
`syncPurchase` → otherwise "payment received, Pro is on its way". create-checkout's 409s
`already_pro` / `payment_processing` are good news — it reconciles pending purchases with Paddle
before creating a new transaction, which is what stops a late webhook from becoming a double charge.
That reconcile **fails closed**: an earlier payment it can't confirm answers 503
`payment_unconfirmed` instead of opening a checkout (a 404 — a transaction from the other Paddle
environment — is passed over). A transaction still `draft`/`ready` is **reused** rather than joined
by another, older open ones are cancelled, and `claim_checkout` leases the account for 30 s so two
tabs can't both create one (409 `checkout_in_progress`). Verify purchase skips a completed
transaction whose `adjusted_totals` show the money all went back.

**Operating it** — reading `webhook_events`, what each alert means, re-running a wrongly ignored
event, correcting a purchase by hand plus `recompute_plan`, and the sandbox-to-live switch with
the SQL that clears the sandbox's rows — is [docs/runbooks/payments.md](docs/runbooks/payments.md).

### Edge Functions

[supabase/functions/](supabase/functions/) holds `paddle-webhook` (`verify_jwt = false` in
config.toml — the Paddle-Signature HMAC is its authentication), `create-checkout` and
`sync-purchase`. **The request logic is pure TypeScript in `_shared/`** (`webhook.ts`,
`checkout.ts`, `sync.ts`, `paddleApi.ts`, `paddleSignature.ts`, `paddleEvents.ts`, `http.ts`,
`monitoring.ts`, `alerts.ts`) taking its database, Paddle, Sentry and reporter as arguments, so
vitest drives it with recorders (`tests/logic/`). Only `runtime.ts`, `sentry.ts` and the `index.ts`
entries touch `Deno.*` or `npm:` — keep it that way, or vitest can't import the logic. The wiring
the entries share (the lazy `paddle()` client, `syncDepsWith`) lives in `runtime.ts`, not in each
entry.

`supabase/functions/` is excluded from the root tsconfig and ESLint; `npm run functions:check`
(`deno check`) is its type check, and CI runs it. Pin `npm:` versions exactly. Deno 2.9 refuses a
package published less than 24 h ago (`@sentry/deno` 11.17.0 was, so 11.16.0 is pinned) — pick an
older release rather than disabling that guard.

Secrets (`PADDLE_ENV`, `PADDLE_API_KEY`, `PADDLE_WEBHOOK_SECRET`, `PADDLE_PRICE_ID`, `SENTRY_DSN`)
are set by hand with `supabase secrets set`; no build pushes them
([supabase/functions/.env.example](supabase/functions/.env.example)). `PADDLE_ENV` has **no default**
and must match the key's `_sdbx_`/`_live_` marker — misconfigured money fails loudly. Sentry is
Edge-Functions-only (app-wide monitoring is Phase 5): default integrations off, tags inside
`withScope`, `flush` before every response, a no-op without a DSN.

**What reaches Sentry is chosen, not everything** (2026-11-30). Before, only `failed` events did —
which is how a whole refund ignored as "partial" went unnoticed, and how a webhook that never
arrives would still: every buyer gets Pro from Verify purchase, and no refund is ever seen.
[alerts.ts](supabase/functions/_shared/alerts.ts) holds the warning rules, pure and shared by the
webhook and the payment check: an approved refund, chargeback or reversal on one of our purchases
that came back ignored or stale (a copy of a refund already counted excepted) or that left Pro
on; a second payment on an account that had Pro; Pro arriving by a payment check rather than the
webhook; a pending purchase found paid and refunded. The other direction matters as much: an
unsigned or stale request to the public webhook URL is **logged only** — scanners send them, and
so does the deploy's smoke test — and only a signature *mismatch* (a wrong secret) is an error.
The reporter always tags its own `function` name, whatever a call site passes: a hard-coded
`function: "sync-purchase"` once filed create-checkout's errors under the wrong function.

**Sentry must never be able to take a function down** ([monitoring.ts](supabase/functions/_shared/monitoring.ts)).
On 2026-11-30 every request to all three functions answered `500 WORKER_ERROR` in production — a
junk POST included — because `Sentry.init` ran at module load and its client-report timer crashed
the worker: `@sentry/deno` passes a `setInterval` result to `Deno.unrefTimer`, which Supabase's
edge runtime rejects (`TypeError: expected f64`). Hence `sendClientReports: false` (with it,
`startClientReportTracking` returns before the timer), and every Sentry call — env read, init,
capture, flush — inside a try that logs and carries on. Both layers were proven against the real
local runtime, each on its own. It hid because nothing local or in CI had a DSN, so init never ran:
**`tests/fixtures/functions.env` now carries a dummy one** (a closed local port), and the HTTP suite
fails without the fix. Don't remove it.

### Pure logic stays pure

[app/lib/logic.ts](app/lib/logic.ts) is DB-agnostic and unit-tested. In `pickFourPlayers` the order of
operations matters: shuffle first, *then* a stable sort by games played, so ties break randomly while
the list still runs fewest-games-first. Don't "simplify" that into one comparator.

## Migrations

Timestamped SQL in `supabase/migrations/`, applied locally by `npm run db:reset` and auto-pushed on
Vercel **production** builds only ([scripts/vercel-migrate.mjs](scripts/vercel-migrate.mjs), gated on
`VERCEL_ENV`). The same step then deploys the Edge Functions (`functions deploy --use-api` — the
build has no Docker). A failure in either aborts the build, so database, functions and app ship
together, in that order. It needs `SUPABASE_DB_URL`, `SUPABASE_ACCESS_TOKEN` and
`SUPABASE_PROJECT_REF` in Vercel's Production scope, and refuses to run without all three.

**Then it smoke-tests the webhook** (2026-11-30): an unsigned POST to
`https://<ref>.supabase.co/functions/v1/paddle-webhook` must come back `401` with the handler's own
`invalid signature` body — a 401 from the gateway instead is what losing `verify_jwt = false`
looks like — or the build fails. The Sentry-init crash deployed cleanly and answered 500 to
everything, and nothing noticed. If it fails, the broken functions are already live: redeploy the
last commit that worked (which deploys its functions); Vercel's Instant Rollback only reverts the
app.

The script pins the CLI (`SUPABASE_CLI`) to **the same exact version as CI**, and
`tests/lib/vercel_migrate.test.ts` fails if the two drift — bump them together. Unpinned, a deploy of
unchanged code picks up whatever CLI is newest that day: 3.x deprecates `db push --db-url` and 4.x
removes it. Both commands pass the CLI's own `--yes` (besides npx's): 3.x accepts only that, or
`SUPABASE_YES`, as confirmation for a change to a hosted project.

Write every migration to be safely re-runnable (`if not exists`, `drop policy if exists`, `do $$` blocks
for publication changes) — they get replayed against fresh stacks constantly.

**Never edit a migration that has reached production** — `db push` won't re-run it there, so the edit
would only ever exist locally and in CI. Redefine with `create or replace` in a new one instead, as
`20261130073159_refund_full_by_amount.sql` and `20261130180000_refunds_stick_and_add_up.sql` do
for `apply_paddle_event`.

A new table needs three things:

1. `replica identity full` — Realtime filters on `session_id`, a non-PK column, and filtered
   UPDATE/DELETE events are matched against the OLD image, which otherwise holds only the PK.
2. added to the `supabase_realtime` publication.
3. its grants thought about — see below.

Skip 1 and 2 when nothing subscribes to the table; `entitlements`, `room_claims`, `purchases`,
`webhook_events`, `purchase_adjustments` and `checkout_leases` all do, each saying so in a comment.

**On grants, a new table is born wide open, not locked down.** `pg_default_acl` carries
`alter default privileges in schema public grant all on tables to anon, authenticated, service_role`
— verified present on the local stack, so `anon` gets full INSERT/SELECT/UPDATE/DELETE on any table
you create without writing a single `grant`. (An earlier version of this file claimed the opposite;
it was measured wrong. `20260706110000_grant_public_table_access.sql` is belt-and-braces, not the
thing keeping local alive.)

**Re-measured 2026-11-24 on the CI-pinned CLI 3.3.0** (Postgres image `17.12.0.002`, fresh
`db reset`), by creating a probe table and function inside a rolled-back transaction: the table got
`arwdDxtm` for anon, authenticated and service_role; the function got EXECUTE for **PUBLIC, anon,
authenticated and service_role**. `supabase/config.toml` had carried an older CLI's comment saying
the opposite (unset `auto_expose_new_tables` = not exposed, permanently from 2026-10-30); the 3.3.0
template says unset = exposed, and that is what measures. Production's default can't be measured
from here, and two CLI releases have described the cloud default in opposite ways, so **write every
migration to hold under either default**: revoke what a role must not have, and grant explicitly what it
needs — `service_role` included.

Functions carry one more trap: EXECUTE goes to PUBLIC *and* to anon/authenticated by name, so
`revoke execute … from public` alone still leaves anon able to call it. A function only the service
role may call needs `revoke execute on function … from public, anon, authenticated;` then
`grant execute … to service_role;`.

The consequence is sharp: **a narrow column `grant` restricts nothing unless you `revoke` first.**
`revoke all on <table> from anon, authenticated;` *then* `grant insert (…)`. Phase 2 does this for
`sessions`, Phase 3b for `room_claims`, Phase 3c for `purchases` and `webhook_events`, and its
hardening for `purchase_adjustments` and `checkout_leases`. Revoking also
makes refusals honest — with no grant PostgREST raises 42501, where RLS-with-no-policy silently
matches zero rows.

When testing a revoke, assert the *message*, not just 42501 — layered grants can refuse for the wrong
reason. `apply_paddle_event`'s caller test first passed with EXECUTE deliberately re-granted to
anon, because the INVOKER function then died 42501 one layer down on the revoked `webhook_events`;
only matching `function apply_paddle_event` in the message pins the gate it is about.

## Tests

- `tests/logic/`, `tests/lib/` — pure unit tests, no DB. Includes the Edge Functions' `_shared/`
  logic, imported straight from `supabase/functions/`.
- `tests/rpc/` — RPC behavior, called through the anon client so the real RLS path is exercised.
  `apply_paddle_event` is the exception, called as service_role — the webhook's own position.
- `tests/rls/` — policy enforcement (ownership, locking, column grants).
- `tests/functions/` — the Edge Functions over real HTTP, through the local gateway and edge
  runtime. Skipped unless served (see Commands); CI serves them.

Paddle payloads are built from the sandbox-shaped fixtures in `tests/fixtures/paddle/` by
[tests/helpers/paddle.ts](tests/helpers/paddle.ts), which stamps a fresh event id on every call — a
replay has to be asked for by passing the same event back. `tests/fixtures/functions.env` holds the
dummy secrets the functions are served with; none of them is a credential.

Environment is `node`, not jsdom — there are no component tests, and adding one means adding a DOM
environment first.

[tests/helpers/db.ts](tests/helpers/db.ts) provides four clients. The convention: **act** through
`anonClient` / `authedClient` / `anonSignedInClient` (real RLS), **seed and verify** through
`serviceClient` (bypasses RLS). Tests that create users must delete them in `afterEach`.

RLS semantics gotcha that shapes assertions: a blocked INSERT raises `42501`, but a blocked
UPDATE/DELETE simply matches **no rows and returns no error**. Assert that nothing changed, not that
an error came back. (`deleteRoom` in `sessionStore` translates this into a real error for the UI.)

## Styling: tokens in CSS, layout in JSX

[app/globals.css](app/globals.css) holds the whole design system. The visual spec it implements is
[docs/design/redesign-mockup.html](docs/design/redesign-mockup.html) — an interactive mockup whose
`--mk-*` variables are a 1:1 rename of the `--bq-*` ones here, so the two stay diffable.

**One rule decides where a style goes:**

> If the mockup gave it a class name, it's a component class in `globals.css`. If it appears once,
> it's Tailwind utilities in the JSX. Tokens are only ever colours and fonts.

That split is forced, not stylistic. `@theme` exposes **only `--color-*` and `--font-*`**, because
those are the two namespaces `tailwind-merge` arbitrates for names it has never seen — `bg-surface`
correctly conflicts with `bg-danger`. A `--radius-card` would produce a `rounded-card` that does
*not* conflict with `rounded-lg` (both survive, stylesheet order decides), and a `--text-lbl` is
worse: tailwind-merge scores an unknown `text-*` as a colour, so a later `text-ink` would silently
delete the font size. Radius, shadow and sizing therefore stay raw `--bq-*` variables used by the
component classes; from JSX reach them as `rounded-(--bq-radius)`, which *is* arbitrated.
[tests/lib/cn.test.ts](tests/lib/cn.test.ts) pins all of this down — read it before adding a token.

`@theme inline` is load-bearing: it makes `bg-surface` compile to `background-color:
var(--bq-surface)` rather than `var(--color-surface)`, which is what lets the dark block re-point
every utility with **no `dark:` variants anywhere**. Plain `@theme` would snapshot the light value.

Dark mode follows the OS. The `[data-theme]` blocks are a dormant hook for a future toggle; the dark
values are deliberately duplicated between the media query and the attribute selector because CSS
can't share a block between them — **edit both**.

Tailwind declares `@layer theme, base, components, utilities`, so a utility passed through `cn()`
beats any component class regardless of specificity. That's why `cn("prow-acts", readOnly &&
"hidden")` works, and why base rules must stay inside `@layer base`.

## Conventions

- Comments explain *why*, not what — the codebase carries its rationale inline, especially around
  RLS, auth, and race safety. Match that density when touching those areas.
- `cn()` ([app/lib/cn.ts](app/lib/cn.ts)) merges class names so a passed utility beats the base one.
  Components in [app/components/ui.tsx](app/components/ui.tsx) all use it. `Button` takes a
  `variant` (`primary` / `ghost` / `quiet` / `danger` / `dangerSolid`) rather than a raw colour
  class; the variants are registered with tailwind-merge so a passed one still wins.
- Every touch target clears 44px (`--bq-touch`). Steppers relax to 34px from `md` up, where the
  input is a mouse. Don't reintroduce a control shorter than that on a phone.
- `Player.skill` is a plain `string`, not the `Skill` union, so a row can hold a band outside
  `SKILLS`. Anything that renders or offers a skill goes through
  [app/lib/skillDisplay.ts](app/lib/skillDisplay.ts), which keeps the legacy value visible instead
  of silently demoting it.
- Next.js 16: route `params` are async (`Promise<{ code: string }>`).
- Share codes are uppercase, from an unambiguous alphabet (no I/L/O/0/1); routes normalize with
  `.toUpperCase()`.
- `@/*` maps to the repo root in tsconfig, but the code uses relative imports throughout.
