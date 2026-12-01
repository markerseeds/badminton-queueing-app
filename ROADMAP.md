# Badminton Queue — Product Roadmap

> **Living document.** This is the single source of truth for turning this app from a personal
> tool into a commercial, professional product with a free tier and a one-time paid unlock.
> Update the **Status** columns as you go. Add notes, dates, and decisions at the bottom.
>
> **Backend:** **migrated** from Firebase Firestore → **Supabase** (Postgres + Auth + Realtime
> + Row-Level Security). _Decision 2026-07-03 · migration shipped 2026-07-04._
>
> _Last reviewed: 2026-11-24_

---

## How to use this doc

Phases are ordered by **dependency**, not just priority — each one unlocks the next. They're
sized for **solo, nights-and-weekends** work, so effort is given in rough "weekend" units. Every
phase has a goal, a scope, and a **"Done when"** checklist so you always know when to move on.

Don't try to do it all at once. **Phases 0–2 are the ones that actually block commercialization**
(clean base → Supabase + isolated sessions → accounts) — everything else is easier once those land.

---

## 1. Where the app is today

**Current stack:** Next.js 16, React 19, **Supabase** (Postgres + Realtime + Row-Level Security),
Tailwind CSS 4. _(Migrated off Firebase Firestore 2026-07-04; unused `framer-motion` removed.)_

**Checkout via Edge Functions landed 2026-11-24 (Phase 3c)** — `supabase/functions/` now holds the
Paddle webhook, checkout and "Verify purchase", and Pro is derived from purchases in Postgres. It goes
live once the owner's Paddle account is set up and approved; see Phase 3c. _(Authentication and owner-scoped authorization landed
2026-08-03 — rooms have owners, RLS is owner-aware, and organizers can lock a room. Google sign-in
is wired but needs OAuth credentials; see Phase 2. **Entitlements and free-tier limits landed
2026-09-12** — there is a `plan` per account and the caps are enforced in Postgres. **The identity
chain landed 2026-09-12 too** — signing in now carries an organizer's rooms across in every case, and
Postgres refuses to record Pro against an anonymous account, so all that's missing is a way to pay.)_

**What it does:** One live "room" where an organizer adds players (with a skill level), sets the
court count, builds a queue, and auto-picks fair, skill-matched groups of 4. It tracks games played,
supports batch-add, shuffle-teams, delete-all, and syncs in real time across devices. Rooms can be
**named** (2026-09-12), so a regular organizer can tell Tuesday's club from Saturday's juniors
without decoding a share code. Since 2026-09-12 the court and player counts are **capped by the room
owner's plan** (free: 2 courts, 10 players; Pro: 6 courts, unlimited players), enforced server-side.

**What's genuinely good:**

- Real-time multi-device sync works — Supabase Realtime (Postgres Changes) now drives it, replacing
  the Firestore `onSnapshot` subscription with no change in behaviour for users.
- The auto-pick logic is thoughtful — fewest games played first, then keeps the four players within
  one skill band, with a sensible fallback. **This logic is DB-agnostic and carries over as-is.**
- Confirmation modals on destructive actions; clean Tailwind UI; batch import.

**The core limitation — now resolved:** it *was* built as a **single, shared room for one club**
(`sessionId` hardcoded to `"club-session-1"`). As of 2026-07-04 this is fixed: the Supabase migration
shipped a multi-tenant schema with shareable-code rooms (`/s/CODE`), so every club runs an
independent, real-time room. This was the spine of the roadmap — Phase 1 is done.

---

## 2. Audit findings

Grouped by severity. Locations reference the current `app/page.tsx` unless noted. Each item notes
**→ how the plan fixes it** (most map to the Supabase migration).

> **Status (2026-07-04):** Phases 0 & 1 shipped, resolving **C1, H1, H2, H3, M1, M2, M3, M4** and the
> low-severity **metadata**, **dark-mode**, and **framer-motion** items. **C2** is partially
> addressed — RLS is enabled on every table, but with a permissive capability-URL policy (any
> anon-key holder can read/write any room; a room's only gate is its unguessable code); it tightens
> to owner-scoped RLS in Phase 2. **C3** (auth) and **C4** (payments) remain (Phases 2–3).
>
> **Status (2026-08-03):** **C3 is resolved** — every room now has an `owner_id` backed by a real
> `auth.users` row, so Phase 3 has something to hang an entitlement on. **C2 is closed as far as the
> product allows**: the blanket `using (true)` policies are gone, replaced by owner-aware policies
> plus column-level grants that make `owner_id` / `share_code` / `locked` unwritable through the API.
> An *unlocked* room's contents are still reachable by anyone with the code — that is the deliberate
> product choice (club night needs shared editing), and the per-room **lock** is the opt-in ceiling
> for organizers who want one. **C4** (payments) remains (Phase 3).
>
> **Status (2026-09-12):** **C4 is half closed.** Phase 3a shipped the entitlement layer and the
> feature gates — there is now a `plan` to hang a purchase on, and free-tier limits enforced in
> Postgres rather than in the client. Phase 3b then shipped the *identity* to hang it on: an
> organizer's rooms follow her across a Google sign-in in every case, and Postgres refuses to record
> Pro against an anonymous account at all. What remains is taking the money: checkout, the webhook
> that writes `plan = 'pro'`, and refunds (Phase 3c).
>
> **Status (2026-11-24):** **C4 is closed in code.** Phase 3c shipped a server-created Paddle checkout,
> a signed webhook, refunds and chargebacks, and error monitoring on the functions that take money.
> What's left is the owner's side: the Paddle account, keys, and the sandbox run (see Phase 3c).

### 🔴 Critical — these block commercialization outright

| # | Finding | Where | Why it matters → Fix |
|---|---------|-------|----------------------|
| C1 | **Every user shares ONE session.** `sessionId` is hardcoded to `"club-session-1"`. | `page.tsx:89` | Any two clubs read/write the **same** row and overwrite each other. → **Phase 1**: multi-tenant Supabase schema (`sessions` table) + shareable codes. |
| C2 | **No database security rules.** No `firestore.rules` exists. | repo (verified absent) | The DB is currently unprotected. → **Phases 1–2**: **Supabase Row-Level Security (RLS)** scoped first to session, then to authenticated owner. RLS replaces Firestore rules and is more powerful. |
| C3 | **No authentication.** No concept of a user. | whole app | Can't identify who paid or who owns what. → **Phase 2**: **Supabase Auth** (built in — no separate provider needed). |
| C4 | **No payment or entitlement layer.** | — | Nothing to sell or gate yet. → **Phase 3**: `entitlements`/`plan` in Postgres + a webhook (Supabase Edge Function). |

> **Note on public keys:** exposing Firebase's `apiKey` today — and Supabase's `anon` key after the
> migration — is **normal and expected**. Both are public identifiers, not secrets; the real
> protection is **RLS + Auth**, which is exactly what we're adding. Don't waste time "hiding" keys.

### 🟠 High — will bite you as soon as you have real, concurrent users

| # | Finding | Where | Why it matters → Fix |
|---|---------|-------|----------------------|
| H1 | **Read-modify-write on the whole document.** Every action rebuilds the full `players`/`queue`/`games` arrays from local state and writes them back. | via `updateSession` | Two organizers acting at once = **lost updates**. → **Largely resolved by Phase 1**: with relational rows you mutate specific records, and Postgres handles concurrency with row locking / transactions. |
| H2 | **Everything lives in one growing document.** | data model | Firestore's 1 MiB doc limit; every write re-sends the whole doc. → **Resolved by Phase 1**: separate `sessions` / `players` / `games` tables, no document-size ceiling. |
| H3 | **Config is hardcoded, not env-driven.** No `process.env` usage. | `firebase.ts` | Blocks clean dev/prod split. → **Phase 0**: move Supabase URL + anon key to `NEXT_PUBLIC_*` env vars. |

### 🟡 Medium — quality and maintainability

| # | Finding | Where | Why it matters → Fix |
|---|---------|-------|----------------------|
| M1 | **No error handling on any DB call.** | all writes | Failures are silent; the organizer thinks it saved. → **Phase 0**: try/catch + a small toast. Applies equally to Supabase calls. |
| M2 | **IDs use `Math.random`** (9-char base36). | `page.tsx:160` | Collision-prone. → **Resolved by Phase 1**: Postgres generates keys (`uuid default gen_random_uuid()`). |
| M3 | **`useEffect` missing-dependency warning** (`sessionRef`). | `page.tsx:138` | Benign now, a footgun once the session ID is dynamic. → **Phase 0** during refactor. |
| M4 | **Monolithic 867-line `page.tsx`.** | `page.tsx` | UI, state, logic, and data access all in one component. → **Phase 0**: split into components, `types.ts`, a `useSession` hook, and a **data-access service module** (this makes the Supabase swap a near drop-in). |
| M5 | **No match results / history / scores.** | data model | Limits your best paid features. → **Phase 4**, made easy by the relational schema. |
| M6 | **No persistent roster.** "Delete All" wipes everything. | app | Clubs re-enter the same people weekly. → **Phase 4** (a `players` table tied to the owner makes this trivial). |

### ⚪ Low — polish for a professional launch

- **Metadata:** description is still `"Generated by create next app"`; README is the default template. Set real title/description/OG tags.
- **Dark-mode bug:** `globals.css` defined dark background vars, but `body` forced black text and cards were `bg-white` — broken in dark mode. **Resolved twice:** Phase 0 took the cheap option and deleted the dark vars; **Phase 2.6 (2026-09-11) built a real dark theme** off design tokens, following the OS.
- **Accessibility:** emoji-as-icons, low-contrast text, missing `aria-label`s, unlabeled number input — **largely addressed 2026-07-06** (aria labels/roles, dialog semantics, disclosure menu, WCAG-AA contrast); **emoji-as-icons cleared 2026-09-11** (replaced by an inline SVG set), and the skill `<select>` became a labelled radio group. _Remaining before launch:_ full modal focus-trapping / return-focus.
- **No landing / pricing pages** — **both now exist.** Phase 2.6 gave the landing route a real hero and value proposition; Phase 3a (2026-09-12) added `/pricing`, which reads its own numbers out of `plan_limits()` so it can't advertise a ceiling the server would refuse, and says plainly that Pro isn't purchasable yet. _Remaining:_ screenshots, FAQ, OG tags and a marketing surface beyond those two pages (Phase 4).
- **No analytics, error monitoring, or PWA/offline** — all matter for a professional launch, especially offline resilience (courtside wifi is unreliable). **Error monitoring has moved up to Phase 3c**, ahead of the first sale: a webhook that 500s is a customer who paid and got nothing. _(Automated **tests + CI** exist — a vitest suite of pure-logic, local-Supabase RPC/RLS and Edge Function HTTP tests, 290 as of 2026-11-30. **Correction:** the GitHub Actions workflow added on 2026-07-06 never passed once until 2026-11-24 — it handed the tests a quoted `API_URL` — so every earlier count here was measured locally only.)_

**Verification run:** `tsc --noEmit` passes clean; `eslint` reports only the one `useEffect`
warning (M3); no security-rules file found; no `process.env` usage; `framer-motion` confirmed unused.

---

## 3. Product & monetization strategy

### The model

**Free tier + one-time paid "Pro" unlock.** You've chosen a one-time purchase to lower the barrier
and attract users — a reasonable launch strategy for an indie tool.

**One honest caveat to keep in view (not to act on yet):** a one-time price earns revenue *once*,
but cloud costs recur *forever* per retained user. At small scale this is a non-issue — Supabase's
free tier will likely cover you. Two cheap insurance policies for later:

1. **Keep the free tier genuinely limited** so free users stay cheap to serve.
2. **Store the plan as a field** (`plan: "free" | "pro"`), *not* a boolean — so a future
   subscription or team tier needs no migration.

> **Supabase free-tier reality check:** 500 MB database, 50k monthly active auth users, 200
> concurrent realtime connections, 2M realtime messages/month — ample for early clubs. **Gotcha:**
> free projects **pause after ~1 week of inactivity**, so once you have real users you'll want the
> $25/mo Pro plan (or a scheduled keep-alive ping). Budget for that around launch.

### Who pays

The **organizer / session host** pays. Players never need an account — they just watch the screen
or open a shared room. Keep player-side friction at zero.

### Recommended free vs Pro split

Free should be enough to run *one small club night* and fall in love. Pro should be what a *regular*
organizer needs.

| Capability | Free | Pro (one-time) | Live? |
|---|:---:|:---:|:---:|
| Core queue + auto-pick | ✅ | ✅ | ✅ |
| Courts | 2 | 6 | ✅ 3a |
| Players per room | 10 | unlimited | ✅ 3a |
| Saved rooms | 2 | unlimited | ✅ 3a |
| Persistent player roster (reuse weekly) | — | ✅ | Phase 4 |
| Match history & score tracking | — | ✅ | Phase 4 |
| Stats (games played, fairness, win/loss) | basic | full | Phase 4 |
| Courtside "TV mode" big-screen display | — | ✅ | Phase 4 |
| CSV export | — | ✅ | Phase 4 |
| Custom skill labels / club name | — | ✅ | Phase 4 |

**The three enforced rows changed on the way in** _(2026-09-12)_. This table originally proposed
2 courts / ~16 players / 1 saved session; what shipped is **2 / 10 / 2** — tighter on players, looser
on rooms. Tighter because §3's own argument says a one-time price means free users must stay cheap to
serve; looser because "1 saved room" walls a returning organizer on their second ever tap, and
"Create a room" is the landing page's primary CTA. Pro's court number is **6, not "unlimited"**:
`sessions.courts` carries a `check (courts between 1 and 6)`, so anything higher would be a promise
the table itself rejects.

_(Still a starting point — validate against how real clubs use it. They live in one `plan_limits()`
function, so re-tuning is a one-line migration.)_

### Pricing

A one-time unlock in the **~$20–40** range (adjust for region) is a sensible starting hypothesis.
Consider a lower **founder's price** at launch to seed reviews. Keep it simple: **one unlock per
account.** Treat the number as a hypothesis to test.

### Payment mechanics (Supabase-native)

- **Chosen: Paddle, as merchant-of-record** _(2026-11-24)_ — global sales tax / VAT handled for you
  (a real burden lifted off a solo developer). Lemon Squeezy closed to new sellers on 2026-11-16 and
  shuts down on 2027-03-31; Stripe, including Stripe Managed Payments, doesn't accept businesses
  based in the Philippines. See §7.
- **Alternative:** **Stripe Checkout** (one-time mode) — more control, but you own tax compliance.
- **Flow:** checkout succeeds → provider webhook hits a **Supabase Edge Function** → the function
  (using the service-role key) sets `plan: "pro"` on the user's row / `entitlements` table → the
  client reads the entitlement via RLS-protected query and unlocks features. Refunds flip it back to
  `free`. Nice bonus: the webhook lives on the same platform as your DB.

---

## 4. The roadmap

**Status legend:** ⬜ Not started · 🟨 In progress · ✅ Done
**Effort:** rough "weekend" units for solo, part-time work.

---

### Phase 0 — Foundations & safety `✅`  *(DB-agnostic — done 2026-07-04)*

**Goal:** clean up the current app so the Supabase migration is a smooth swap, not a rewrite.

**Scope**

- **Refactor** `page.tsx` into components (`Court`, `Queue`, `PlayerList`, modals), a `types.ts`, a
  `useSession` hook, and — most important — a **single data-access service module** that wraps every
  read/write. Migrating to Supabase then means changing *one* module, not the whole app (M4).
- Add **error handling + a small toast** around every data write (M1).
- Fix the **`useEffect` dependency** warning (M3).
- Move config to **env vars** (`NEXT_PUBLIC_*`) (H3).
- Housekeeping: real **metadata**, rewrite the **README**, fix the **dark-mode** conflict, remove
  unused **framer-motion**.
- **Security note:** since this is a new, not-yet-public app, don't invest in hardening the current
  Firestore — just keep it private until Phase 1. (If you *do* expose it before migrating, add a
  temporary locked-down rule.)

**Done when:** all data access goes through one service module; writes fail gracefully with user
feedback; no config inline; app builds clean.

**✅ Done (2026-07-04):** `page.tsx` split into `CourtBoard` / `QueuePanel` / `PlayerList` / modals /
`ui` components, a `useSession` hook, `lib/types.ts` + `lib/constants.ts` + `lib/logic.ts`, and the
single data-access module `lib/sessionStore.ts`. Per-write `try/catch` surfacing a dismissible error
banner; `useEffect` dep fixed; config moved to `NEXT_PUBLIC_*`; dark-mode conflict fixed; real
metadata; README rewritten; `framer-motion` removed. `tsc` / `eslint` / `build` all clean.

**Effort:** ~2 weekends.

---

### Phase 1 — Migrate to Supabase + multi-tenant schema `✅`  *(the critical unlock — done 2026-07-04)*

**Goal:** move onto Supabase **and** fix the single-shared-session problem in one move, by designing
the schema multi-tenant from day one. Fixes **C1, H1, H2** together.

**Scope**

- Stand up a **Supabase project**; add the client SDK; wire the anon key via env.
- Design the **relational schema**, multi-tenant from the start:
  - `sessions` (id, share_code, courts, owner_id [nullable until Phase 2], created_at)
  - `players` (id, session_id → sessions, name, skill, games_played)
  - `games` / `court_state` (id, session_id, court_no, player_ids / positions)
  - (roster/results tables come later)
- Point the **Phase 0 data-access module** at Supabase; replace the `onSnapshot` subscription with a
  **Supabase Realtime** subscription on the session's rows.
- **Shareable rooms via code/URL** (e.g. `/s/ABC123`) — no login required yet. Create a room, share
  the link, everyone who opens it joins the same live room.
- Turn on **Row-Level Security** with an initial policy scoped to the session/share-code.
- Migrate the auto-pick, queue, and games logic unchanged (it's pure client logic).

**Done when:** two browsers with different codes have fully independent, real-time state; the global
`club-session-1` doc is gone; RLS is on; the app runs entirely on Supabase.

**✅ Done (2026-07-04):** Two-table schema `sessions` + `players`, where a player's `status` /
`queue_position` / `court_no` / `court_slot` columns carry queue and court state (simpler than the
separate `games`/`court_state` table originally sketched; a match-history table stays a Phase 4
concern). RLS on with the capability-URL policy; Supabase Realtime (Postgres Changes filtered by
`session_id`, with `REPLICA IDENTITY FULL` so filtered DELETEs propagate) replaced `onSnapshot`; a
create/join landing plus `/s/CODE` rooms; the auto-pick / queue / games logic carried over unchanged.
`useSession` also refetches after each write for resilience if realtime lags. Verified end-to-end
against the live DB (CRUD, RLS, constraints, cascade, realtime INSERT/UPDATE/DELETE). **Bonus:**
migrations auto-apply on Vercel **production** builds via a gated build step (`supabase db push`).

**Effort:** ~3–4 weekends (the biggest phase — new schema + realtime + routing).

---

### Phase 2 — Accounts & ownership `✅`  *(done 2026-08-03)*

**Goal:** organizers get a persistent identity so data and entitlements attach to them (C3), and
RLS can enforce real ownership (C2).

**Scope**

- Add **Supabase Auth** (email magic-link and/or Google — lowest friction). Support anonymous →
  account upgrade so people can try before signing up.
- Set `sessions.owner_id` on creation; add a **"My sessions"** list.
- Tighten **RLS**: owners manage their sessions; shared-code users operate or view-only (decide the
  role model).
- **Harden multi-row writes** `✅ 2026-07-06` — `startGame` / `enqueue` / `shuffleQueueFront` /
  `setCourts` are now **transactional Postgres RPCs** (one transaction + a per-session advisory lock),
  so a partial failure can't leave half-applied state and concurrent organizers can't clobber each
  other. Landed ahead of the rest of Phase 2; see the 2026-07-06 changelog entry.

**Done when:** a user signs in, creates and saves multiple sessions tied to their account, and RLS
stops anyone editing sessions they don't own.

**✅ Done (2026-08-03):** ownership, the room lock, owner-aware RLS, column grants, "My rooms", and
Google sign-in. The migration is applied to production and both providers are live there
(`/auth/v1/settings` reports `anonymous_users: true`, `google: true`).

Verified end-to-end against the **production** project, not just locally — anonymous sign-in, room
creation with `owner_id`, a stranger editing an unlocked room (the club-night guarantee), the owner
locking it, the stranger then being blocked (42501), the owner still editing, an ownership-hijack
attempt rejected by the column grants (42501), and the room appearing under "My rooms".

_Config note:_ `supabase/config.toml` governs the **local** stack only — production auth is
configured in the dashboard. For local Google testing, set
`SUPABASE_AUTH_EXTERNAL_GOOGLE_CLIENT_ID` / `_SECRET`, flip `[auth.external.google] enabled = true`,
and add `http://localhost:3000/**` to the dashboard's **Redirect URLs**.

Email magic-link remains a deliberate later addition.

**Effort:** ~2 weekends (Supabase Auth + RLS does most of the heavy lifting).

---

### Phase 2.5 — Edit player name & skill `✅`  *(inserted ahead of Phase 3 — done 2026-08-08)*

**Goal:** let an organizer correct a player's name or skill band in place, instead of deleting and
re-adding them.

**Why it jumped the queue.** Slotted in before Phase 3 deliberately, and it earns the slot: skill is
not cosmetic. `getSkillIndex` drives the ±1 band window in `pickFourPlayers`, so a player entered at
the wrong level distorts who they get matched with for the rest of the night. The only remedy was
delete-and-re-add — which discards `games_played`, the very number the fewest-games-first auto-pick
ordering runs on. A typo therefore cost you either fair matching or fair rotation, with no third
option. Cheap to fix, and it makes the tool feel finished in a way that matters before anyone is
asked to pay for it.

**Scope**

- A pencil affordance on each row of the Players panel, opening a small **Edit Player** dialog
  (name field + skill dropdown, Cancel/Save).
- `updatePlayer` in `sessionStore` and a matching `useSession` action.
- `normalizePlayerName` / `normalizeSkill` in `lib/logic.ts`, unit-tested.

**Done when:** an organizer can rename a player and change their skill without losing their games
count; the change reaches other devices; a locked room refuses the edit.

**✅ Done (2026-08-08):** pencil → `EditPlayerModal` (a near-copy of `AddPlayerModal`, seeded from
the player), `sessionStore.updatePlayer`, and a `useSession.updatePlayer` action that re-normalizes
its input and short-circuits a no-op save. **No migration was needed** — and confirming that was most
of the analysis. Unlike `sessions`, whose UPDATE is revoked and re-granted on `(courts, updated_at)`
only, `players` carries a plain full-column grant gated solely by the `players_write` policy's
`session_is_editable(session_id)` predicate, so `name` and `skill` were already writable in an
unlocked room and already blocked in a locked one. Realtime needed nothing either.

**Two subtleties worth remembering.** (1) `Player.skill` is typed `string`, not the `Skill` union, so
rows can hold values outside `SKILLS` — and a native `<select>` handed an unknown value silently
reports its *first* option, meaning a legacy player would have been demoted to "new" just by opening
and saving the dialog. The modal prepends the current value to the option list when it isn't
recognized, and `normalizeSkill` returns an unknown skill unchanged rather than coercing it.
(2) `updatePlayer` uses the `.select("id")`-and-throw idiom from `deleteRoom` rather than a bare
`run()`: a lock-blocked UPDATE matches no rows *without* erroring, so a rename would otherwise appear
to save and then quietly revert on the next reload.

**TDD'd**: the pure-logic tests were written first and watched fail. Two RLS cases added to
`tests/rls/room_ownership.test.ts` — a stranger renaming in an unlocked room (asserting
`games_played` survives, which is the whole point) and being blocked in a locked one (0 rows, no
error — the usual UPDATE semantics).

**Effort:** ~0.5 weekend.

---

### Phase 2.6 — UI redesign: design tokens, dark mode, phone-first layout `✅`  *(done 2026-09-11)*

**Goal:** stop looking like a scaffold before Phase 3 starts asking people for money.

**Why it jumped the queue.** Phase 3 puts a price on this app, and the UI it would have been sold
with had a 24px touch target as its *base button size* (`px-3 py-1`, inherited by every control),
Delete sitting a thumb-width from Queue on every player row, no dark mode at all, and a webfont that
was downloaded on every page load and never rendered — `globals.css` hardcoded `font-family: Arial`
on `body`, overriding the `next/font` wiring. None of that is fatal on its own; together they are
the difference between a tool someone pays $30 for and one they assume is abandoned.

**Scope**

- **Design tokens** in [globals.css](app/globals.css) replacing 39 hardcoded colour utilities spread
  across 11 files — where red meant Team 2 *and* destructive *and* error, and blue meant Team 1
  *and* link.
- **Dark mode**, following the OS. There was none.
- **Phone-first layout rework**: 44px targets throughout, destructive behind an overflow menu, a
  sticky Start-game bar in the thumb zone, courts as a swipe rail, an explicit "up next", and skill
  as an ordinal badge instead of grey lowercase text in brackets.
- Rewritten [ui.tsx](app/components/ui.tsx) primitives with a `variant` API, an SVG icon set
  replacing emoji, and a radio-based skill picker replacing the native `<select>`.

**Done when:** every screen uses tokens, dark mode works, no touch target is under 44px, and
`sessionStore` / the hooks / the migrations are untouched.

**✅ Done (2026-09-11):** all of the above. Direction chosen from a four-way interactive mockup kept
at [docs/design/redesign-mockup.html](docs/design/redesign-mockup.html), which is now the spec —
its `--mk-*` variables are a 1:1 rename of the app's `--bq-*`, so the two stay diffable.

**The subtle part was which tokens can exist at all.** `@theme` exposes only `--color-*` and
`--font-*`, because those are the two namespaces `tailwind-merge` arbitrates for names it has never
seen. A `--radius-card` would generate a `rounded-card` that does *not* conflict with `rounded-lg`
— both survive and stylesheet order decides, silently breaking the `cn()` override contract the
whole component library rests on. A `--text-lbl` is worse: tailwind-merge scores an unknown
`text-*` as a *colour*, so a later `text-ink` deletes the font size with no warning. Radius, shadow
and sizing therefore stay raw variables consumed by component classes. Second subtlety:
`@theme inline` is load-bearing — it compiles `bg-surface` to `var(--bq-surface)` rather than
`var(--color-surface)`, which is the only reason re-pointing a variable under a dark selector
reaches the utilities. Plain `@theme` would have snapshotted the light value and dark mode would
have silently done nothing.

**Two regressions caught before they shipped.** The mockup replaced the games counter with static
text, dropping the typeable input and its `parseGamesPlayedInput` / `clampGamesPlayed` backing —
kept the input instead. And the mockup's six-button skill grid had no slot for a band outside
`SKILLS`; the old `<select>` needed a special case there because it silently reports its first
option for an unknown value, and while a radio grid can't demote silently, it *can* show six
unselected bands and tell the organizer nothing. New [skillDisplay.ts](app/lib/skillDisplay.ts)
renders an out-of-range band as its own option, derived from the saved value rather than the current
selection so a mis-tap is recoverable.

**Also fixed:** the Geist/Arial bug — and note the trap, since deleting the Arial line alone is not
enough. Preflight sets `font-family` on `html` while `next/font` put the variable on `<body>`, so
the declaration was invalid at computed-value time; the variables moved to `<html>` and the
fallbacks moved inside the `var()`.

**TDD'd**: 6 `cn()` assertions written first and watched fail on the button-variant case, plus 14
`skillDisplay` tests. 35 pure tests pass, up from 21. `tsc` / `eslint` / `next build` clean.

**Deliberately not done:** TV mode (a new route and a Phase 4 *Pro* feature — building it now means
shipping a paid feature free, then taking it away), a manual theme toggle (the `[data-theme]` hooks
ship dormant so it's purely additive later), and the QR code / per-court timers the mockup's footer
already marks out of scope.

**Follow-up (2026-09-11):** the loading placeholders this phase tokenised were measured *invisible*
— `bg-surface-2` against the ground is 1.21:1 in dark and 1.05:1 in light, and `animate-pulse` moves
opacity only. Fixed with a `.skel` component class, and the dormant reduced-motion block turned out
to have real teeth; see the changelog entry of the same date.

**Effort:** ~1 weekend.

---

### Phase 3 — Free vs Paid + payments `🟨`

**Goal:** actually sell the Pro unlock (C4).

**Split into three, 2026-09-12.** What was one phase is really three subsystems, and only the first
is shippable without choosing a payment provider. Splitting them means the free-tier numbers get
validated against real club nights *before* a price is committed to — which is what the open
question in §7 asks for — and keeps every piece runnable in the existing CI, which a checkout flow
would not be.

- **3a — entitlements & server-enforced limits** `✅ 2026-09-12`
- **3b — the identity chain at the paywall** `✅ 2026-09-12`
- **3c — checkout, webhook & error monitoring** `🟨 built 2026-11-24, sandbox check pending`

---

#### Phase 3a — Entitlements & server-enforced limits `✅` *(done 2026-09-12)*

**Goal:** build the gate that Phase 3c's checkout will flip. No money changes hands; `pro` is
writable only by `service_role`, which is enough to exercise every limit end-to-end.

**Shipped:** free = **2 courts, 10 players per room, 2 saved rooms**; pro = 6 courts (the table's
`CHECK` ceiling) and unlimited players and rooms. An `entitlements` table, a `plan_limits()` /
`account_plan()` / `room_owner_plan()` predicate family, `session_limits()` + `my_limits()` as the
UI's honest mirror, a `/pricing` page that reads its own numbers out of `plan_limits()` so it
cannot advertise a ceiling the server would refuse, and upgrade affordances at each gate.

**The rule the whole design encodes:** a limit follows the room's **owner**, not the caller.
`session_is_editable()` asks "may *you* write here?"; a cap asks "what plan does this room's owner
have?" — with no reference to `auth.uid()`, because the person changing courts on club night is
usually a stranger holding the share code and `set_courts` stays open to them on purpose.

**Three mechanics that were forced rather than chosen** — each one a wrong turn avoided:

1. **The court cap cannot live inside `set_courts`.** Phase 2 granted `anon`/`authenticated` a
   column-level `UPDATE (courts, updated_at)` — that is what lets the RPC stay `SECURITY INVOKER`
   and open to non-owners — so `courts` is writable straight through PostgREST and a check inside
   the function would be one `PATCH` away from bypass. It lives in the `sessions_update`
   `with check`, which covers both paths. Being a `with check` rather than a `using` also makes the
   failure honest: a `using` miss matches no rows silently, while a with-check violation raises
   42501 and takes `set_courts`' player-idling UPDATE down with it. *(Verified over HTTP: a direct
   `PATCH {"courts":5}` on a free room is refused.)*
2. **The player cap cannot be a `with check` or a `BEFORE ROW` trigger.** `addPlayers` sends the
   batch as one INSERT, and under READ COMMITTED every row is checked against the statement's
   opening snapshot — so all 15 pasted names independently see "0 players, fine" and all land.
   **Measured, not assumed:** the test was written first and watched do exactly that. It needs an
   `AFTER … FOR EACH STATEMENT` trigger, which is the only place the real total exists.
3. **Policies for courts and rooms, a trigger for players — and the asymmetry costs a line.**
   Policies exempt `service_role` automatically, which the test helpers and the Phase 3c webhook
   both need; a trigger does not, so the exemption is written out in its body.

**Two things Postgres refused along the way**, both worth remembering: transition tables can't be
used on a multi-event trigger, *or* on a trigger with a column list (`0A000` either way). So the
"move a player into a full room" route is closed by a **column grant** instead — `players` had a
plain full-column UPDATE grant, and `session_id` / `id` / `created_at` are now revoked, since
nothing has ever written them. Same mechanism Phase 2 used for `owner_id`, and it costs nothing on
`enqueue_players` / `start_game` / the games counter, which a catch-all UPDATE trigger would have
taxed all night.

**Also settled:** an **ownerless room resolves to `pro`**, for the same reason it falls back to
*open* for editing — a deleted account shouldn't truncate a club from 6 courts to 2 mid-night. That
is only safe because `sessions_insert` **lost its `owner_id is null` arm** in the same migration;
otherwise a free unlimited tier would be one `curl` away. The arm stays in the *editability*
predicates, where it is still right.

**Grandfathering:** a room above its cap keeps its courts until someone changes them, then ratchets
down. The stepper's `−` jumps straight to the ceiling rather than one step at a time, because every
intermediate value is still over the cap and would be rejected the whole way down.

**TDD'd**: `tests/rls/plan_limits.test.ts` written first and watched fail — 16 cases including the
bulk-insert one above, both directions of "the owner's plan, not the caller's", the ownerless
carve-out, the grandfathered ratchet, and the `service_role` exemption. **89 tests pass**, up from
73. One pre-existing test needed the owner marked Pro: its subject is a stranger being *allowed* to
act, not the cap. `tsc` / `eslint` / `next build` clean, and the gates re-verified over real HTTP.

**Shipped to production the same day** and re-verified against the live project, as Phase 2 was.
All five existing rooms resolve their limits — which matters more than it sounds, because
`getSessionByCode` now *throws* if `session_limits()` returns no row, so a broken predicate would
have taken every room page down rather than degrading quietly:

| room | owner | resolves to | |
|---|---|---|---|
| 6 courts | ownerless | `pro`, max 6 | the carve-out working on real data |
| 3 courts | owned | `free`, max 2 | grandfathered |
| 2 courts | owned | `free`, max 2 | already compliant |
| 3 courts | owned | `free`, max 2 | grandfathered |
| 6 courts | owned | `free`, max 2 | grandfathered |

Three of the five sit above their cap and keep every court, exactly as intended. The direct
`PATCH {"courts":5}` bypass was confirmed refused (42501) and the 11th player refused (23514) with
the human-readable message, both against a real room over HTTP rather than through the test client.

**Deliberately not done:** anything that takes money (3b/3c below), and publishing `entitlements` to
Realtime — while upgrades are manual a plan change need not reach an open room live, though 3c will
want it.

**Nobody is grandfathered, including the author** _(decided 2026-09-12, at deploy)_. Every existing
account starts on free, and no `pro` row is seeded. Two reasons: these numbers are an explicit
hypothesis, and the fastest way to find out whether 2 courts and 10 players actually fit a club
night is to run one under them; and a grandfathered cohort would be permanently invisible in the
data, indistinguishable from people who paid once 3c ships. The cost is real — existing rooms sit
above their cap until someone lowers them (they keep playing; see the ratchet above) — and it is
accepted rather than overlooked.

---

#### Phase 3a.1 — Room names `✅` *(inserted — done 2026-09-12)*

**Goal:** let an organizer tell their rooms apart.

**Why it jumped the queue.** A room's only identity was its share code, and a code from an
unambiguous alphabet is built to be unguessable — which makes it unmemorable by construction.
`/rooms` showed `DW5WDMZE` over `6 courts · Aug 9, 2026`, which says nothing about whether that is
the Tuesday club or the Saturday juniors. Phase 3a made this worse in the same week by capping free
accounts at 2 saved rooms, so each one is now worth keeping and telling apart. Independent of the
identity chain, and it touches `sessions` — the table 3b's `transfer_room_ownership` will also touch
— so doing it first meant one migration against a settled schema rather than two racing ones.

**Shipped:** an optional `sessions.name`, a pencil beside it in the room header, and the name on all
three surfaces a room is identified by — the header, the `/rooms` rows, and `document.title`.
Renaming is gated by `session_is_editable()`, **not** ownership: a name is content, like the court
count and player names, where `locked` and `owner_id` are security controls.

**The mechanic was forced, and the reason is worth keeping.** The obvious build — add the column,
extend the `UPDATE (courts, updated_at)` grant, write it with a PostgREST `.update()` the way
`updatePlayer` does — **is broken on most of the rooms that exist.** Phase 3a's `sessions_update`
`with check` carries the plan court cap, and a `with check` is evaluated against the NEW row on
*every* update, not only ones touching the column it names. Three of the five production rooms are
grandfathered above their cap and deliberately keep their courts, so for them `courts <= max_courts`
is false and **any** update is refused 42501 — a pure rename included. RLS cannot reference `OLD`,
so the clause cannot be made conditional on `courts` changing; and a second permissive policy
carving out renames would be a security hole, since permissive policies are OR'd and cannot be
column-scoped, so a court raise would simply pass through it. What remains is a `SECURITY DEFINER`
RPC. `set_room_name` is therefore the second `DEFINER` function after `set_room_lock`, and for a
different reason: the lock re-checks ownership, this re-checks editability.

**Measured, not assumed.** The trap is now characterized by a test in `tests/rls/plan_limits.test.ts`
— a bare `updated_at` touch on a 5-court free room raises 42501 — deliberately filed there rather
than with the RPC, because the person retuning limits is the one who needs to know a rename depends
on it. CLAUDE.md carries the general form: **any future writable column on `sessions` needs the same
treatment.**

**Two smaller things that would have shipped as bugs.** `normalizeRoomName` truncates by **code
point**, not `.slice()` — slicing counts UTF-16 units, so a name one emoji over the 60-char cap loses
half a surrogate pair and Postgres rejects the lone surrogate as invalid UTF-8 (22021), i.e. a raw
encoding error in the user's error banner. And it strips C0 control characters, which JS `\s` does not
match and which reach Postgres the same way. It also collapses internal whitespace where
`normalizePlayerName` only trims, because the value lands in `document.title` and in single-line
`truncate` elements — and it returns `null` rather than `""` for blank, which is the *opposite* of
`normalizePlayerName`'s empty-means-don't-write contract: a player must be called something, a room
need not be, so clearing the name has to be reachable. That is also why the modal's Save is never
disabled.

**TDD'd**: `tests/logic/room_name.test.ts` (10 cases, written and watched fail) and
`tests/rpc/set_room_name.test.ts` (10, likewise) — including the load-bearing one, that a
grandfathered room can still be renamed, which fails against the column-grant build. Plus a
`session_columns` case proving `name` stayed ungranted, so the RPC really is the only door, and the
`plan_limits` characterization above. **111 tests pass**, up from 89. `tsc` / `eslint` /
`next build` clean, and the migration re-applied a second time against the same database to prove
`if not exists` / `do $$` / `create or replace` hold.

**Deliberately not done:** renaming from `/rooms` (the overflow menu has everything it needs — ~15
lines — but the pencil in the room is the discoverable path, and it's worth seeing whether the
placeholder on that list actually bothers anyone first); naming a room at creation, which would put a
form in front of the one-tap create path; the name in OG/share metadata, which needs a server-side
read this app has never had and belongs with Phase 4's metadata work; and a name in the URL —
`/s/CODE` stays the capability URL, and a name is a label, never an address.

---

#### Phase 3b — The identity chain at the paywall `✅` *(done 2026-09-12)*

**Goal:** an anonymous organizer can sign in with Google at any moment and keep her rooms — including
when the Google account already exists as its own user. Phase 3c then has a real account to attach a
purchase to.

**Shipped:** a `room_claims` ticket table, the `transfer_room_ownership` RPC, a single `/auth/return`
landing route that redeems and recovers, a sign-in affordance at every plan gate, a pending-claim
banner on `/rooms`, and the `plan = 'pro' ⇒ is_anonymous = false` invariant enforced in Postgres.

**The finding that reshaped the phase: the fallback §7 describes never ran.** `linkIdentity` calls
`window.location.assign` and returns `error: null` before Google is consulted, so `auth.ts`'s
`if (!error) return;` always returned and the `signInWithOAuth` fallback below it was dead code. The
real refusal is decided *after* the redirect back, lands on auth-js's `initializePromise`, and is
awaited-and-discarded by all ~15 internal consumers — it never reaches `onAuthStateChange` and never
reached `useAuth`. An organizer hitting this landed on `/rooms`, still anonymous, **with nothing shown
at all.** The one surviving trace is the URL: `_getSessionFromURL` clears the fragment on success but
throws before that on error, so `error_code=identity_already_exists` is still readable when we get
control. That is what `/auth/return` and `parseOAuthError` exist for — and the parser merges hash
*and* query with query winning, mirroring auth-js's own `parseParametersFromURL`.

**Worse than documented, and worth checking on the project:** `enable_manual_linking` is **off by
default in Supabase**. While it is off, `linkIdentity` fails *synchronously*, so the orphaning path
isn't an edge case — it is what happens to **every** anonymous organizer who signs in. The local
stack's flag is now on, and **production was enabled at deploy** (2026-09-13) along with the exact
`/auth/return` entry in the Dashboard's Redirect URLs — without that entry Supabase falls back to
`site_url`, so the session would still establish but the claim would never be redeemed.

**Three mechanics that were forced, each measured rather than assumed:**

1. **The over-cap refusal must raise, not return.** Moving rooms into an account that would exceed
   `max_rooms` is refused all-or-nothing — and raising is what *guarantees the ticket survives*, since
   the exception rolls the claim back with everything else. Built the return-based version
   deliberately: it consumed the ticket and reported success-with-zero, stranding the rooms with no
   error shown. The claim is also written after the check, so the property doesn't rest on rollback
   alone.
2. **`SECURITY DEFINER` for the same two reasons as `set_room_name`, and the second one was
   isolated.** Granting `owner_id` and running as INVOKER moves a 2-court room fine and refuses a
   6-court grandfathered one with 42501 — the only difference being the court count, which pins it on
   `sessions_update`'s with-check carrying the plan cap.
3. **A replayed ticket returns 0 rather than raising** — React's dev double-effect and a second tab
   both land there, and raising would show an error after a transfer that actually worked.

**A security bug caught by measurement, and a correction to CLAUDE.md.** The migration originally had
`grant insert (nonce, from_user_id)` and nothing else, mirroring Phase 2's column-grant idiom — but
**Supabase's default privileges grant `anon` full DML on every new `public` table**, so the narrow
grant was purely additive and restricted nothing: a client could set its own `expires_at` and mint a
permanent standing claim. Phase 2 got this right for `sessions` by *revoking* first; this had skipped
it. CLAUDE.md claimed the opposite ("`supabase start` does not reproduce Supabase's platform default
privileges"), which is measurably false — `pg_default_acl` carries them. Now corrected, with the rule
stated: **a narrow column grant restricts nothing unless you revoke first.** `entitlements` was
revoked in the same migration — it was protected only by RLS-with-no-policies, not by the absent grant
Phase 3a's comment claimed.

**TDD'd**: `tests/logic/auth_return.test.ts` (20 cases) written and watched fail before the module
existed; then 27 DB cases across `tests/rpc/transfer_room_ownership.test.ts`,
`tests/rls/room_claims.test.ts` and `tests/rls/pro_requires_account.test.ts`, watched fail, with the
three load-bearing ones re-confirmed against deliberately wrong builds. **158 tests pass**, up from
111. `tsc` / `eslint` / `next build` clean; the migration re-applied a second time against the same
database to prove re-runnability. The whole chain and all four refusals were re-verified **over real
HTTP** with the exact payloads the client sends, as Phase 3a's gates were.

**Not verified: the browser round trip.** Google is disabled on the local stack and there is no
credential, so the OAuth redirect cannot run locally; the environment is `node` with no DOM, so the
hook and page have no component tests. The routes serve and compile, and every layer beneath them is
tested — but the click-through is a production check (see the changelog).

**Deliberately not done:** sweeping discarded anonymous `auth.users` rows and expired tickets (both
want `pg_cron`, and `supabase/snippets/` is the natural home — 3c); a shared auth context so
`LimitNote` / `AccountBar` / `RoomClient` stop each mounting their own `useAuth`; and migrating to
PKCE + `@supabase/ssr` + a server callback route, which was tempting so a server route could redeem
the ticket, but means cookies, middleware and an SSR client this app has never had — and would breach
the single-browser-client containment.

---

#### Phase 3c — Checkout, webhook & error monitoring `🟨` *(built 2026-11-24 — sandbox verification waits on the owner's Paddle keys)*

**Before starting.** Two structural things are easy to get wrong and cheaper to settle first:

- **There is no `supabase/functions/` yet**, and [vercel-migrate.mjs](scripts/vercel-migrate.mjs)
  only runs `db push` — so function deploys and `supabase secrets set` need their own build step.
  `supabase/config.toml` also has no `[functions.*]` block, so a webhook endpoint needing
  `verify_jwt = false` (providers can't send a Supabase JWT) has no precedent in the file.
- **Error monitoring belongs before the first sale, not in Phase 5** — a webhook that 500s is a
  customer who paid and got nothing. Pair it with a `webhook_events` table keyed on the provider's
  event id; providers retry, so idempotency is a requirement, and keeping the raw payloads turns
  "I paid and nothing happened" into a two-minute lookup.

**Scope**

- **Checkout:** Lemon Squeezy / Paddle (recommended) or Stripe; a **Supabase Edge Function** webhook
  verifies the purchase and writes `entitlements.plan = 'pro'` with the service-role key. Phase 3a
  already made that the *only* way in: `entitlements` has RLS on, no policies, and no DML grant to
  `anon`/`authenticated`. Provider customer ids and receipt data go in their own table with an
  owner-only policy, **not** on `sessions` — `sessions_select` is `using (true)`, so anything stored
  there is world-readable.
- The **`plan = 'pro' ⇒ is_anonymous = false`** invariant is already enforced in Postgres by Phase
  3b's `enforce_pro_requires_account` trigger, with **no `service_role` exemption** — so a replayed
  webhook or a hand-made checkout URL is refused 23514 by the database, not merely by the function.
  Assert it in the Edge Function too if you like, but the gate is already there and tested.
- Handle **restore / verify** across devices and **refunds** (flip back to free).
- Publish `entitlements` to Realtime, or reload on upgrade — Phase 3a left it unpublished because a
  manual plan change needn't reach an open room live, but a purchase should.
- Wire the `/pricing` page's Pro card to real checkout (the page, its limits and the upgrade
  affordances at each gate already exist).

**Done when:** a test purchase flips the account to Pro and unlocks features; the entitlement
survives refresh and works across devices; a replayed webhook is a no-op. _(Added at planning: a
failing webhook alerts the owner before a customer has to.)_

**🟨 Built (2026-11-24); the sandbox run is the owner's next step.** Provider: **Paddle** (see §7 for
why). What shipped:

- **`purchases`** (one row per Paddle transaction, owner-readable, unwritable by clients),
  **`webhook_events`** (every verified delivery, raw, service_role only) and
  **`apply_paddle_event(p_event, p_price_id)`**, the single path from any Paddle event to a plan.
- **Pro is derived, not toggled**: `pro` whenever the account holds a completed, unrefunded purchase,
  recomputed after every event. Out-of-order delivery, buying twice and partial refunds therefore
  need no special cases.
- Three Edge Functions:
  - **`paddle-webhook`** (signature-verified, `verify_jwt = false`);
  - **`create-checkout`**, which refuses anonymous and already-Pro accounts *before* anyone pays,
    and records the transaction as pending;
  - **`sync-purchase`** ("Verify purchase"), which feeds Paddle's own view of a pending transaction
    through the same function.
- **Sentry** on those functions, and the production build now deploys them after `db push`.
- **`/pricing` sells Pro**: a localized price from Paddle.js, a server-created checkout, then a
  ~30 s poll of `my_limits()` and a fallback "payment received, Pro is on its way". The
  **`/terms`, `/privacy` and `/refunds`** pages Paddle's site review reads were published with the
  owner's details on 2026-12-01.

**The rules that make a webhook safe** (each one tested):

1. **Duplicates.** The event id is the dedupe key, so a redelivery changes only an attempt counter,
   and two copies arriving at once queue on one row.
2. **Failures stay retryable.** A failure keeps the payload and the error but leaves the event
   *unprocessed*, so Paddle's retry runs it again.
3. **Ordering.** An event older than its purchase's `last_event_at` is stale. A refund for a
   transaction never seen therefore *fails* and succeeds on retry, rather than being ignored.
4. **Buying twice.** create-checkout reconciles pending purchases with Paddle before starting
   another, so a lost webhook can't become a double charge.

**Open rooms update with no new subscription.** The transaction that changes a plan touches the
owner's rooms, and every device already watching `sessions` reloads its limits. That includes the
courtside tablet, which could never have read `entitlements`.

**Measured along the way:**

- **CI had never passed.** All 21 runs since 2026-07-06 failed with a quoted `API_URL`; fixed first,
  in its own PR.
- **Supabase's default privileges** still grant new tables and functions to the API roles on CLI
  3.3.0. CLAUDE.md was right; `config.toml`'s comment was stale.
- **Supabase CLI 3.x** deprecates `db push --db-url` (4.x removes it), so the deploy script now pins
  the CLI to CI's version.
- **Deno 2.9** refuses packages published under 24 h ago.
- **The first production deploy after the CI fix failed**, because the production Supabase project
  had been paused or removed: its hostname returned NXDOMAIN, so `db push` couldn't connect. The
  live app can't reach its database either until it's back. The owner is restoring it.

**TDD'd.** **290 tests pass**, up from 158. The new ones:

- 26 DB tests: `apply_paddle_event` and `purchases` RLS;
- 18 for signatures and event parsing;
- 43 for the function handlers;
- 11 over real HTTP against the local gateway and edge runtime;
- 9 for the deploy script;
- 25 for the buyer-side logic.

The caller-refusal test first passed *for the wrong reason*, so it was tightened and re-proven against
a deliberately re-granted build (see CLAUDE.md). `tsc` / `eslint` / `next build` / `deno check` are
clean, the migration was applied twice, and CI is green on both PRs, with the HTTP suite running there
too.

**Not verified until the owner's Paddle sandbox keys exist:**

- the real checkout overlay;
- a real webhook signature;
- a sandbox refund;
- Sentry receiving an event;
- the browser side of `/pricing`. Vitest runs in `node` with no DOM, so the hook and page have no
  component tests, though the sequence they run does.

**Deliberately not done:**

- sweeping old anonymous users and expired claim tickets. Deleting an anonymous owner leaves ownerless
  rooms, which resolve to Pro, so a careless sweep would hand out Pro. That needs its own change.
- a scheduled job that checks pending purchases. Verify purchase and the alerts cover it.
- a Paddle customer portal, and subscriptions.
- app-wide Sentry, which stays in Phase 5.

**Effort:** ~2 weekends (3a took the gates off the top).

---

### Phase 4 — Make it feel professional `⬜`

**Goal:** the things that make strangers trust it, enjoy it, and tell other clubs.

**Scope**

- **Landing page** polish (screenshots, FAQ), proper metadata/OG, favicon, real name. _(The hero landed in Phase 2.6 and `/pricing` in Phase 3a — don't re-scope either here; what's missing is the marketing around them.)_
- **Onboarding**, empty states, optional sample data.
- **Courtside "TV mode"** — big-screen view of courts + who's up next _(Pro)_.
- **Match history + score tracking + basic stats** _(Pro)_ — add results tables (M5).
- **Persistent roster** — save players between nights _(Pro)_ (M6).
- **CSV export** _(Pro)_.
- **PWA + offline resilience**, and finishing the **a11y pass** (labels / roles / dialog semantics / AA contrast done 2026-07-06, emoji icons replaced 2026-09-11; **modal focus-trapping** remains). _(Mobile-layout polish and dark mode both landed in Phase 2.6 — don't re-scope them here.)_

**Done when:** a brand-new user lands, understands it, runs a full club night on their phone, and the
Pro features are genuinely worth paying for.

**Effort:** ongoing — sequence by feedback. ~4–6 weekends, spread out.

---

### Phase 5 — Launch & iterate `⬜`

**Goal:** get real users, learn, improve.

**Scope**

- **Privacy-friendly analytics** + **error monitoring** (e.g. Sentry).
- A **feedback channel** and a lightweight changelog.
- **Launch** to local badminton communities, subreddits, clubs, Product Hunt.
- Watch **free → paid conversion**; tune the split and price. Revisit a subscription/team tier
  **only if** costs or demand justify it.

**Done when:** real clubs use it weekly, you have a feedback loop, and you've made your first sales.

**Effort:** ongoing.

---

## 5. Roadmap at a glance

| Phase | Goal | Unlocks | Effort | Status |
|---|---|---|---|:---:|
| 0 | Foundations & safety (DB-agnostic) | A clean base + easy migration | ~2 wknds | ✅ |
| 1 | **Migrate to Supabase + multi-tenant schema** | Multiple clubs, real DB | ~3–4 wknds | ✅ |
| 2 | Accounts & ownership (Supabase Auth + RLS) | Identity for entitlements | ~2 wknds | ✅ |
| 2.5 | Edit player name & skill _(inserted)_ | Fix a typo without losing games played | ~0.5 wknd | ✅ |
| 2.6 | **UI redesign** _(inserted)_ | Tokens, dark mode, 44px targets — something you can charge for | ~1 wknd | ✅ |
| 3a | **Entitlements & server-enforced limits** | Something to sell, and gates that hold | ~1 wknd | ✅ |
| 3a.1 | Room names _(inserted)_ | Tell two rooms apart without decoding a share code | ~0.5 wknd | ✅ |
| 3b | Identity chain at the paywall | A purchase that survives the browser | ~1 wknd | ✅ |
| 3c | Checkout, webhook & error monitoring | Revenue | ~2 wknds | 🟨 |
| 4 | Professional polish | Trust + Pro value | ~4–6 wknds | ⬜ |
| 5 | Launch & iterate | Users + learning | ongoing | ⬜ |

---

## 6. Quick wins for this weekend

**✅ All done (2026-07-04)** — these landed as part of Phase 0; kept here for the record:

1. **Extract all data access into one service module** — the single highest-leverage step; it turns
   the Supabase swap into a one-file change.
2. **Add error toasts** to every write — stop silent failures (M1).
3. **Fix the dark-mode CSS conflict** — quick visual-credibility win.
4. **Set real page metadata + rewrite the README.**
5. **Remove unused `framer-motion`** (or actually use it).

---

## 7. Decisions & open questions

Track choices here so the "why" isn't lost.

- [x] **Database / backend** — ✅ **Supabase** (Postgres + Auth + Realtime + RLS), replacing Firestore. _(2026-07-03)_
- [x] **Payment provider — Paddle**, as merchant of record, so global sales tax and VAT are Paddle's
  problem rather than a solo developer's. Each alternative closed itself:
  - Lemon Squeezy closed to new sellers on 2026-11-16 and shuts down on 2027-03-31.
  - Stripe, Stripe Managed Payments included, doesn't accept businesses based in the Philippines.

  Paddle does, and it has a sandbox. _(2026-11-24)_
- [x] **The checkout is created by the server, not the browser.** `create-checkout` refuses
  anonymous and already-Pro accounts *before* anyone pays, and records the Paddle transaction as a
  pending purchase so a missed webhook can be recovered ("Verify purchase"). It also checks pending
  purchases with Paddle before starting another, so a late webhook can't turn into a double charge.
  The browser only ever holds a transaction id. Paddle.js shows the price but never decides what is
  sold. _(2026-11-24)_
- [x] **Pro is derived from purchases, never switched on and off.** `plan = 'pro'` exactly when the
  account holds a completed, unrefunded purchase, recomputed after every event. Out-of-order
  delivery, buying twice and partial refunds then need no special cases. A plan set by hand is
  overwritten by the next event for that account. _(2026-11-24)_
- [x] **Refund policy:**
  - An approved full refund, a chargeback, or a chargeback warning turns Pro off.
  - A partial refund doesn't.
  - A chargeback the seller wins (`chargeback_reverse`) turns Pro back on — unless the buyer was
    refunded as well (see "a refund sticks" below).
  - A refund still pending approval changes nothing.

  The chargeback warning was added on 2026-11-30. Paddle raises one on an early fraud warning and
  has already refunded the buyer by then, and it's often fraud. So it's recorded as the refund it
  is, and a later `chargeback_reverse` doesn't restore it: a reversal only returns what a
  chargeback held. A warning's own reversal is still ignored. All of this is enforced in one
  condition inside `apply_paddle_event`. _(2026-11-24, revised 2026-11-30)_

  **"Full" means the money, not Paddle's label** _(2026-11-30, from the sandbox run)_. A
  whole-purchase refund made from Paddle's dashboard arrived as `type: "partial"`, since Paddle
  defaults `type` to partial whenever items are listed, and was ignored. An adjustment now counts as
  full when its `totals.total` covers what the buyer was charged (tax-inclusive) in the same
  currency, or it says `type: "full"`. If there's no amount to compare, every item must say "full".
  Anything less is partial and keeps Pro.

  **Refunds count together** _(2026-11-30, the owner's decision on the payment review's M3)_. Each
  approved refund is recorded once — keyed by Paddle's adjustment id, so the same refund arriving
  approved in both `adjustment.created` and `adjustment.updated` counts once — and when the
  approved refunds on a purchase add up to the full price, Pro turns off. A single partial refund
  that leaves money paid still keeps Pro. A chargeback counts with them: a small refund followed by
  a dispute for the rest returns everything, so it ends Pro too (and if the bank finds for the
  seller, the buyer has paid again, less the refund, and Pro comes back).

  **A refund sticks** _(2026-11-30, review M1)_. Once a purchase is refunded, no later chargeback
  or reversal brings Pro back: "refunded" is its own fact (`refunded_at`), and chargebacks and
  reversals are ordered only against each other. Before, a chargeback overwrote the refund and a won
  dispute restored Pro to a buyer who had every penny back.
- [x] **A `chargeback_warning` turns Pro off — decided.** Paddle raises one on an early fraud
  warning and refunds the buyer automatically. It was first built as *ignored*, which let such a
  buyer keep Pro; the owner ruled it ends Pro like any full refund (see the refund policy above).
  _(raised 2026-11-24, decided 2026-11-30)_
- [x] **Nothing is taken back from rooms after a refund.** The account goes back to free, but rooms
  above the free caps keep their courts until someone changes them. This is the same grandfathering
  3a applies everywhere. Accepted cost: a small refund-abuse window, chosen over cutting a club's
  courts mid-night. _(2026-11-24)_
- [x] **Open rooms learn about a plan change by being touched, not by publishing
  `entitlements`.** The transaction that changes a plan bumps `updated_at` on the owner's rooms.
  Every device already subscribed to `sessions` reloads its limits, including the courtside tablet,
  which isn't the owner and could never read `entitlements`. The buyer's own page polls
  `my_limits()` once Paddle reports the checkout complete. _(2026-11-24)_
- [x] **Error monitoring is Sentry in the Edge Functions only**, because that's where a failure
  costs a customer money. `webhook_events` keeps every payload alongside — without card details
  or addresses since 2026-11-30, which the privacy policy depends on. App-wide monitoring stays in
  Phase 5. _(2026-11-24)_
- [x] **Testing before go-live runs on the production Supabase project, connected to Paddle's
  sandbox.** Test purchases are refunded or removed afterwards so nobody stays Pro, in keeping with
  3a's nobody-is-grandfathered decision. _(2026-11-24)_
- [x] **Auth method** — **Google first**, email magic-link later. Magic links break on phones (the
  link opens in the mail app's in-app browser, so the session lands in the wrong one) and this is a
  phone-first courtside tool. Supabase links identities by email, so adding email later is additive.
  _(2026-08-03)_
- [x] **How a room gets its owner** — **anonymous sign-in on create.** "Create a room" stays one tap;
  the app signs the organizer in anonymously so `owner_id` is set from the first moment, and
  `linkIdentity` later upgrades that same user id to Google without orphaning their rooms. Only room
  *creators* get an `auth.users` row — joiners stay unauthenticated, so MAU tracks organizers, not
  players. _(2026-08-03)_
- [x] **Paying requires a real account** — **anonymous accounts are permanently free tier.** An
  anonymous user is a real `auth.users` row with no email and no credential; its only proof of
  identity is a refresh token in one browser's `localStorage`. Attaching a one-time purchase to that
  means the purchase dies with the browser profile — cleared site data, a new phone, or Safari's ITP
  evicting script-written storage after ~7 days idle — and nothing can recover it afterwards, because
  the merchant knows an email the database has never seen. There is no join key. So the invariant is
  **`plan = 'pro'` implies `is_anonymous = false`**, asserted in the checkout Edge Function and not
  only in the UI, so a replayed webhook or a hand-made checkout URL can't violate it. _(2026-09-11)_
- [x] **When the sign-in happens — at the paywall, just-in-time.** No earlier nudge: anonymous
  organizers use the app exactly as they do today until they hit a gate. Accepted cost: the entire
  identity chain (OAuth redirect → `linkIdentity` → possible fallback → room transfer) then runs at
  the worst possible moment — courtside, mid-session, wanting a third court *now* — so a hiccup there
  costs the sale rather than costing nothing. Chosen anyway, to keep the zero-friction create path
  undiluted. Revisit if conversion at the gate turns out poor. _(2026-09-11)_
- [x] **Rooms follow the sign-in** — when `linkIdentity` falls back to a plain sign-in (because the
  Google account already exists as its own user), every room owned by the discarded anonymous id
  moves to the account just signed into. **Not keyed off the share code** — a code proves *access*,
  not ownership, so that would be exactly the hijack the column grants exist to block. Instead the
  anonymous user writes a single-use, expiring claim ticket *before* the redirect (RLS forces
  `from_user_id = auth.uid()`, so the row's existence is the proof); afterwards a `SECURITY DEFINER`
  RPC redeems the nonce and reassigns `owner_id`. `SECURITY DEFINER` is forced regardless — `owner_id`
  is ungranted at the column level, so PostgREST cannot write it at all. Moves **all** her rooms, not
  just the one she's standing in, and runs before checkout, so there is no window in which she is Pro
  but the room in front of her is not. _(2026-09-11)_
- [x] **What plan does an ownerless room get? — `pro`.** `owner_id` is `ON DELETE SET NULL`, so a
  Pro owner deleting their account leaves rooms with no owner and therefore no plan. Falling back to
  *free* would truncate a club from 6 courts to 2 mid-night, on a room whose owner is already gone;
  ownerless therefore falls back to permissive, never punitive, exactly as it already does for
  *editing*. That is only safe because `sessions_insert` lost its `owner_id is null` arm in the same
  migration — otherwise an uncapped room would be mintable by anyone straight against the API. The
  arm stays in the *editability* predicates, where it is still right. _(2026-09-12)_
- [x] **Free-tier limits — 2 courts, 10 players per room, 2 saved rooms.** Deliberately tighter than
  the table in §3 sketched (2/16/1), on the reasoning in §3 that a free tier has to stay cheap to
  serve when the revenue is one-time. Still a hypothesis: they live in one `plan_limits()` function
  and nothing else — not the policies, not the UI, not the pricing page — so re-tuning them after
  real club nights is a one-line migration. Note the consequence that forced a second change: a free
  cap of 2 made `createSession`'s hardcoded `courts: 3` illegal, so new rooms now start at 2 and
  every pre-existing room is above its cap (it keeps its courts, and ratchets down). _(2026-09-12)_
- [x] **Who may rename a room — anyone who can edit, not just the owner.** A name is *content*, like
  the court count and player names; `locked` and `owner_id` are the security controls. So renaming is
  gated by `session_is_editable()` and the pencil is hidden on `readOnly`, **not** on `isOwner` — the
  courtside tablet and a co-organizer hold the code, not the account, and making the organizer the
  only person who can fix a typo would be the bottleneck the whole open-by-default model exists to
  avoid. Accepted cost: a stranger holding the code can rename the room, and the remedy is the same
  as for every other edit — the per-room lock. _(2026-09-12)_
- [x] **A room's name is never its address.** `/s/CODE` stays the capability URL; the name is a label
  on top of it, nullable, and changeable by anyone who can edit. Putting it in the URL would make a
  rename break every shared link, and would leak a club's name into a thing people paste around.
  Same reason the name is not in OG/share metadata yet — that needs a server-side read this app has
  never had (Phase 4). _(2026-09-12)_
- [x] **An over-cap transfer is refused whole, never split.** When the rooms moving across would put
  the target account over `max_rooms`, none move. A partial transfer was the tempting middle ground
  and is worse: it splits one organizer's rooms across two identities, one of which she can no longer
  sign in as, so she could not even *see* what was left behind. The refusal **raises**, which is what
  leaves the ticket redeemable — she deletes a room and redeems the same nonce, prompted by a banner
  on `/rooms`. **How often this fires depends entirely on `enable_manual_linking`.** While it was off
  (Supabase's default), every anonymous sign-in went through a transfer, and since nobody is Pro —
  every account caps at 2 rooms — a returning organizer with 2 saved plus 1 anonymous hit the refusal
  routinely. With it enabled in production on 2026-09-13, `linkIdentity` keeps the user id and no
  transfer happens at all in the ordinary case; the refusal is now reachable only when the Google
  account already exists as its own user *and* the rooms don't fit. Rare, but not rare enough to go
  unhandled — and if that flag is ever turned back off it becomes the common path again.
  _(2026-09-12, revised 2026-09-13)_
- [x] **Signing in can make you a stranger to your own locked room** — accepted, with a remedy.
  `readOnly` is computed from `ownerId === user.id`, so an anonymous organizer who locked a room and
  then hit an over-cap refusal can't edit it until the transfer completes, and the identity that could
  unlock it is gone. That is precisely why the `/rooms` banner is mandatory rather than a nicety, and
  why the over-cap screen is terminal and explicit instead of a redirect that hopes she finds it.
  _(2026-09-12)_
- [ ] **Should an over-cap organizer get to choose which rooms to keep?** Open, and worth revisiting
  once there is usage: the all-or-nothing refusal above is the right default, but if it turns out to
  be the *usual* outcome rather than an occasional one, picking two of three rooms beats deleting one
  to make space. Deliberately not built now — it needs a room-picker UI at the worst possible moment,
  courtside and mid-sign-in. _(raised 2026-09-12)_
- [ ] **Price point** — the one-time number + whether to run a founder's price.
- [x] **Roles (Phase 1)** — shared-code users can **fully edit** (capability-URL model); a room's
  only gate is its unguessable code. Revisit view-only / owner-only roles in Phase 2. _(2026-07-04)_
- [x] **Roles (Phase 2)** — **open by default, owner-lockable.** Anyone with the code keeps full edit
  rights, because club night depends on it: the tablet by the courts and a co-organizer's phone must
  both be able to queue players, and owner-only editing would make the organizer a bottleneck for the
  whole session. Owners get a per-room **lock** that restricts writes to them alone — a real security
  ceiling when wanted, and a natural Pro feature later. _(2026-08-03)_
- [x] **Editing a player — pencil opens a modal, not an inline field.** The games counter on the
  same row edits inline, so inline was the obvious parallel — but the row is a `p-3` card with
  Queue/Delete already on it, two per line at `sm:`, and a text field plus a skill dropdown don't fit
  on a phone. The deciding argument was semantics, not space: commit-on-blur is unambiguous for a
  number, but for a `<select>` it isn't, and a mistyped rename with no Cancel is a worse failure than
  a mistyped games count. Scope is the **Players panel only** — queued and on-court players aren't
  listed there, so they stay uneditable until their game ends. Revisit if that bites in practice.
  _(2026-08-08)_
- [x] **A loading placeholder must be legible with no motion at all.** `globals.css` applies
  `animation-duration: 0.01ms !important` to everything under `prefers-reduced-motion`, and a
  component class can't outrank it. Worse, that doesn't *stop* an infinite animation — it samples it
  at an arbitrary point every frame, which flickers. So a skeleton's **colour** has to carry the
  meaning on its own, and any animation is decoration layered on top, removable with `display: none`
  (a property that block doesn't touch). Hence `.skel` is a static fill plus a sweep on `::after`,
  never an animated background, and any future animation in this codebase inherits the same
  constraint. `--bq-skel` / `--bq-skel-hi` also stay out of `@theme` deliberately: a `bg-skel`
  utility would let someone paint a static box that looks like a loading bar without being one.
  _(2026-09-11)_
- [x] **Migrations on deploy** — auto-applied on Vercel **production** builds via a gated step
  (`supabase db push`); preview/local builds skip so they never touch prod. _(2026-07-04)_
- [ ] **One-time vs subscription** — revisit after launch, once you see real usage costs (and the Supabase Pro $25/mo threshold).

---

## Changelog

- **2026-12-01** — **The legal pages are published** (review finding H1, the last code step before
  applying for a live Paddle account). `app/lib/legal.ts` now holds the owner's confirmed details:
  seller East Konbini, contact mark.see86@gmail.com, the laws of the Philippines, a 14-day refund
  window. `draft` is false, so the "Draft for review" banner and the placeholder highlighting are
  gone. The privacy policy was re-read against what the app keeps after the payments hardening:
  - it now says "we never store your card details", rather than "never see or store", because
    Paddle's notifications do carry partial card details, which are stripped before storage;
  - it names the Google profile data sign-in brings (name and picture, which aren't used) and what
    Sentry is sent (identifiers, not payloads or emails).

  The terms state the refund window too, read from the same constant as the refund policy, and the
  refund policy says that refunds add up. `tests/lib/legal.test.ts` fails if a placeholder or the
  draft flag comes back.
- **2026-11-30** — **Payments hardening, part 2: alerts and operations** (review M2, L5–L8, the
  ops items and the cleanups). Only `failed` events used to reach Sentry; now a person also hears
  about:
  - an approved refund, chargeback or reversal on one of our purchases that came back ignored or
    stale, or that left Pro on (the 2026-11-30 dashboard refund was silent for exactly this
    reason);
  - a second payment on an account that already had Pro;
  - Pro arriving by Verify purchase or create-checkout's payment check rather than the webhook, and
    a pending purchase found paid and refunded. Both mean the webhook was late or isn't arriving,
    which otherwise shows nowhere.

  The other direction: unsigned or stale requests to the public webhook URL are only logged, and
  the reporter's own function tag can no longer be overridden by a call site. The production build
  now **smoke-tests the deployed webhook** and fails unless the handler itself refuses an unsigned
  request with 401. The misleading `adjustment.type` field is gone, the duplicated function
  wiring is shared, and the pricing page shows one Verify button at a time.
  [docs/runbooks/payments.md](docs/runbooks/payments.md) covers the alerts, recovering a missed
  or wrongly ignored event, correcting a purchase by hand with `recompute_plan`, and the
  sandbox-to-live switch, including the SQL that clears the sandbox's rows.
- **2026-11-30** — **Payments hardening, part 1: money correctness** (from the pre-live payment
  review, findings M1, M3–M5 and L1–L4). Before this, a buyer could keep Pro after getting their
  money back in four ways, and two kinds of refund went missing quietly:
  - **A refund sticks.** A chargeback overwrote an earlier refund, and its reversal then restored
    Pro. Refunds are now their own fact (`refunded_at`, set once, never cleared, tied to the
    status by a constraint), and chargebacks and reversals are ordered only against each other.
  - **Refunds add up**, per the owner's decision. Every approved adjustment is recorded once, by
    Paddle's adjustment id, in the new `purchase_adjustments`; Pro ends when the refunds reach the
    price, or when a chargeback takes what the refunds left.
  - **Another product's refunds are ignored**, not failed for two days, when its completion was
    already ignored. **A refund that lands before its purchase completes fails and is retried**
    rather than being judged by Paddle's labels.
  - **No card details or addresses are stored**, from now on and in the rows already kept.
  - **Verify purchase** skips a transaction whose adjusted totals show the money went back, and
    dates its event by `billed_at`.
  - **create-checkout fails closed** (503) when it can't confirm an earlier payment, **reuses** a
    checkout that is still open instead of creating another, cancels older open ones, and holds a
    30-second per-account lease so two tabs can't both create one.
  - **`recompute_plan(user_id)`**, service_role only, factored out of `apply_paddle_event` for
    operators; and the function now says *why* it ignored an event (`reason`, kept on the event
    row), what became of the purchase, and when a completion is a second payment.

  Two new migrations; the production ones are untouched. TDD'd: every behaviour test, including the
  review's probes A–H, was watched fail on the old function first. Alerts, the deploy smoke test and
  the payments runbook follow in part 2.
- **2026-11-30** — **Hotfix: a full refund from Paddle's dashboard left the buyer Pro.** In the sandbox
  run, the owner refunded the whole $60.00 purchase. Paddle said "Full refund issued", but both
  adjustment events carried `type: "partial"` at the top level (with one item marked `"full"`), and
  `apply_paddle_event` trusted the label. It now decides "full" by **money**: `totals.total` at least
  the purchase's tax-inclusive `total`, in the same currency (6000 against 6000 here: 5357 plus 12%
  VAT). A top-level `"full"` still counts. With no amount to compare, all items must say "full",
  the conservative reading.

  Fullness needs the purchase now, so an approved adjustment for an unseen transaction fails and is
  retried rather than ignored and lost. The fix is in a **new** migration,
  `20261130073159_refund_full_by_amount.sql`, which redefines the function with `create or
  replace`; the 3c migration is already in production and wasn't touched.

  **TDD'd** against a fixture built from the real payload (fake ids). Three behaviour tests were
  watched fail first, with four guards for partial, pre-tax-only and other-currency refunds and the
  conservative fallback. One existing guard was re-sized: it had relabelled a whole-amount warning
  as partial, which is now correctly full. **304 tests pass.**

  The refund that was already ignored is fixed by hand: delete its `webhook_events` row, then replay
  the notification from Paddle.
- **2026-11-30** — **Hotfix: `Sentry.init` was crashing every Edge Function in production.** After
  #4 deployed, `paddle-webhook` answered `500 WORKER_ERROR` to every request, a junk POST included,
  and `create-checkout` and `sync-purchase` share the same module. With a real DSN set, init ran at
  module load and started Sentry's client-report timer. `@sentry/deno` 11.16.0 hands that timer to
  `Deno.unrefTimer`, and Supabase's edge runtime rejects it (`TypeError: expected f64`), killing the
  worker. It hid because no local or CI run had a DSN, so init never ran. **The local edge runtime
  reproduces it exactly** once one is set. Fixed twice over:
  - `sendClientReports: false`, which skips the timer;
  - every Sentry call wrapped so a failure is logged and the function keeps answering (new
    `_shared/monitoring.ts`, with 7 unit tests).

  The HTTP suite now runs with a dummy DSN, locally and in CI. It failed 11/11 before the fix and
  passes after, and the try/catch alone was shown to survive the real crash. **297 tests pass.**
  Proof in production comes from the owner's DSN, which stays set.
- **2026-11-30** — **A chargeback warning now turns Pro off** (owner's decision). Paddle raises one on
  an early fraud warning and has already refunded the buyer, so `apply_paddle_event` records it as a
  refund. A later `chargeback_reverse` therefore doesn't restore it, while a real chargeback's
  reversal still does. A partial warning is ignored like a partial refund. The 3c migration was
  changed in place, since it hasn't reached production. TDD'd: two tests written and watched fail,
  plus one guard that a partial warning stays ignored. **290 tests pass**.
- **2026-11-24** — **Phase 3c: Pro is on sale, through Paddle** (built; the sandbox run waits on the
  owner's keys). What shipped:
  - a server-created checkout;
  - a signature-verified webhook that applies every event through one SQL function,
    `apply_paddle_event`;
  - Pro **derived from purchases** rather than toggled;
  - refunds and chargebacks;
  - "Verify purchase" for a webhook that never arrived;
  - Sentry on the three Edge Functions;
  - a production build that deploys them after `db push`;
  - `/pricing` selling Pro at Paddle's localized price;
  - draft `/terms`, `/privacy` and `/refunds` for Paddle's site review.

  **The webhook's safety rules, each tested:**
  - a redelivery is a no-op (dedupe on the event id);
  - a failure keeps the payload and error but stays unprocessed, so the retry runs it again;
  - an event older than its purchase's last one is stale;
  - a refund for a transaction never seen *fails*, so the retry succeeds once
    `transaction.completed` lands.

  Open rooms update by having their `updated_at` touched in the same transaction, so the
  courtside tablet picks up a purchase without `entitlements` ever being published.

  **Step 0, its own PR: CI passed for the first time ever.** All 21 runs since 2026-07-06 had failed.
  The workflow appended `supabase status -o env` to `$GITHUB_ENV`, which keeps the CLI's quotes, so
  every DB test file received `"http://127.0.0.1:55321"` with the quote marks included. The CLI is
  now pinned to 3.3.0, Node is 22, and `.env.test` is written exactly as a local run writes it.
  `pg_default_acl` was re-measured on that CLI: new tables and functions are still born granted to
  the API roles. CLAUDE.md was right; `config.toml`'s comment was the stale one.

  **Other findings:**
  - CLI 3.x deprecates `db push --db-url` and 4.x removes it, so the deploy script now pins the same
    CLI as CI, and a test enforces the match.
  - Deno 2.9 refuses packages younger than 24 h.
  - The first production deploy after the CI fix **failed** because the production Supabase project
    had been paused or removed (NXDOMAIN). The owner is restoring it.

  **TDD'd:** 287 tests (290 after the 2026-11-30 change), up from 158, including 11 over real
  HTTP against the local edge runtime, and all of them run in CI. `tsc` / `eslint` / `next build` / `deno check` are clean, and the
  migration was applied twice.

  **Not verified:** the real Paddle round trip, and the browser side of `/pricing` (there is no DOM
  test environment). Both are the sandbox check.

  New files:
  - `supabase/migrations/20261124112531_phase3c_purchases.sql`
  - `supabase/functions/*`
  - `app/lib/paddle.ts`, `app/lib/purchase.ts`, `app/lib/functionError.ts`, `app/lib/legal.ts`
  - `app/hooks/usePurchase.ts`
  - `app/components/SiteFooter.tsx`, `app/components/LegalPage.tsx`
  - `app/{terms,privacy,refunds}/page.tsx`

  **Deliberately not done:** sweeping old anonymous users (ownerless rooms resolve to Pro, so a
  careless sweep hands out Pro), a scheduled pending-purchase check, a customer portal, and
  subscriptions.
- **2026-09-12** — **Phase 3b: the identity chain at the paywall.** An anonymous organizer can now
  sign in with Google and keep her rooms in every case, including the one that used to lose them
  silently. New `room_claims` ticket table, a `transfer_room_ownership` RPC, a single `/auth/return`
  landing route, a sign-in affordance at every plan gate, a pending-claim banner on `/rooms`, and
  `plan = 'pro' ⇒ is_anonymous = false` enforced in Postgres rather than only in the checkout function
  3c will write. **The fallback §7 has described since August never actually ran.** `linkIdentity`
  calls `window.location.assign` and returns `error: null` before Google is consulted, so `auth.ts`'s
  `if (!error) return;` always returned and the `signInWithOAuth` fallback under it was dead code —
  the real refusal is decided after the redirect back, lands on auth-js's `initializePromise`, and is
  awaited-and-discarded by every internal consumer, so it never reached `onAuthStateChange` or
  `useAuth`. Someone hitting it landed on `/rooms`, still anonymous, **with nothing shown at all**.
  The one surviving trace is the URL: `_getSessionFromURL` clears the fragment on success but throws
  before that on error. Hence the new route and `parseOAuthError`, which merges hash *and* query with
  query winning, mirroring auth-js's own `parseParametersFromURL`. **And it is worse than documented:**
  `enable_manual_linking` is **off by default in Supabase**, and while it is off `linkIdentity` fails
  *synchronously* — so the orphaning path is not an edge case but what happens to every anonymous
  organizer who signs in. Local is now on, and **production was enabled at deploy** (2026-09-13),
  together with the exact `https://<domain>/auth/return` entry in the Dashboard's Redirect URLs —
  without that entry Supabase falls back to `site_url`, so a sign-in would still establish a session
  but land somewhere that never redeems the claim.
  **Three mechanics were forced, each measured against a deliberately wrong build:** (1) the over-cap
  refusal must **raise**, because the exception is what rolls the claim back and leaves the ticket
  redeemable — the return-based version ate the ticket and reported success-with-zero, stranding the
  rooms with no error shown; (2) `SECURITY DEFINER` for the same two reasons as `set_room_name`, and
  the second was *isolated* — granting `owner_id` and running as INVOKER moves a 2-court room fine and
  refuses a 6-court grandfathered one with 42501, the only difference being the court count; (3) a
  replayed ticket returns 0 rather than raising, since React's dev double-effect and a second tab both
  land there. **A security bug caught by measurement, and a correction to CLAUDE.md:** the migration
  first carried `grant insert (nonce, from_user_id)` and nothing else, copying Phase 2's column-grant
  idiom — but Supabase's `pg_default_acl` grants `anon` **full DML on every new `public` table**, so
  the narrow grant restricted nothing and a client could set its own `expires_at`, minting a permanent
  standing claim on an identity's rooms. Phase 2 got this right for `sessions` by *revoking* first;
  this had skipped it. CLAUDE.md asserted the opposite ("`supabase start` does not reproduce
  Supabase's platform default privileges") and was measurably wrong; it now carries the rule that **a
  narrow column grant restricts nothing unless you revoke first**. `entitlements` was revoked in the
  same migration — Phase 3a's comment claimed it had "no DML grant to anon/authenticated at all" when
  in fact only RLS-with-no-policies was protecting it. **TDD'd**: 20 pure cases in
  `tests/logic/auth_return.test.ts` written and watched fail before the module existed, then 27 DB
  cases across `transfer_room_ownership` / `room_claims` / `pro_requires_account`. **158 tests pass**,
  up from 111; `tsc` / `eslint` / `next build` clean; the migration re-applied a second time against
  the same database; and the whole chain plus all four refusals re-verified **over real HTTP** with
  the exact payloads the client sends, the way Phase 3a's gates were. New: `app/auth/return/page.tsx`,
  `app/hooks/useAuthReturn.ts`, `app/lib/authReturn.ts`, `app/lib/claimTicket.ts`,
  `supabase/migrations/20260912180000_phase3b_identity_chain.sql`. The gate affordance went into
  `LimitNote` alone rather than into `CourtBoard`/`PlayerList`/`BatchAddModal` — all four gates
  already funnel through it, so the branch can't drift and no props thread through three components.
  **Not verified: the browser round trip** — Google is disabled on the local stack with no credential,
  so the OAuth redirect can't run locally, and the vitest environment is `node` with no DOM. Every
  layer beneath the hook is tested and all four routes compile and serve, but the click-through is a
  production check: sign in from a room with a Google account that already exists, confirm the rooms
  move; then repeat against an account already holding 2 rooms, confirm the over-cap screen, delete a
  room and confirm **Move them now** finishes with the same nonce. **Deliberately not done:** sweeping
  discarded anonymous `auth.users` rows and expired tickets (both want `pg_cron`; `supabase/snippets/`
  is the natural home — 3c), a shared auth context, and PKCE + `@supabase/ssr` + a server callback
  route, which would breach the single-browser-client containment.
- **2026-09-12** — **Room names (inserted after Phase 3a).** A room can now be named, and the name
  shows in the three places a room is identified: the header (with a pencil beside it), the `/rooms`
  rows, and the browser tab. A code from an unambiguous alphabet is unguessable by design and so
  unmemorable by construction — and Phase 3a had just capped free accounts at 2 saved rooms, making
  each one worth telling apart. Renaming is gated by `session_is_editable()`, **not** ownership: a
  name is content, like courts and player names, where `locked` and `owner_id` are security
  controls. **The mechanic was forced.** The obvious build — add the column, widen the
  `UPDATE (courts, updated_at)` grant, write it through PostgREST like `updatePlayer` — is broken on
  most existing rooms: Phase 3a's `sessions_update` `with check` carries the court cap, and a
  `with check` is evaluated against the NEW row on **every** update, not only ones touching the
  column it names. Three of the five production rooms are grandfathered above their cap and keep
  their courts on purpose, so for them *any* update raises 42501 — a pure rename included. RLS can't
  reference `OLD`, and a second permissive policy carving out renames would be a hole (permissive
  policies are OR'd and can't be column-scoped, so a court raise would pass through it). What
  remains is a `SECURITY DEFINER` RPC — `set_room_name`, the second after `set_room_lock`, and for a
  different reason: the lock re-checks ownership, this re-checks editability. The trap is now
  **characterized** by a test in `tests/rls/plan_limits.test.ts` rather than left to be rediscovered,
  filed there because whoever retunes the limits is who needs to know; CLAUDE.md carries the general
  rule that **any future writable column on `sessions` needs the same treatment**. **Two bugs caught
  before shipping:** `normalizeRoomName` truncates by **code point**, since `.slice()` counts UTF-16
  units and a name one emoji over the cap loses half a surrogate pair, which Postgres rejects as
  invalid UTF-8 (22021) — a raw encoding error in the user's banner; and it strips C0 controls, which
  JS `\s` doesn't match and which arrive the same way. It also returns `null` rather than `""` for
  blank — the *opposite* of `normalizePlayerName`'s empty-means-don't-write contract, because a
  player must be called something and a room need not be, which is likewise why the rename modal's
  Save is never disabled. **TDD'd**: 20 new tests written and watched fail, including the
  load-bearing one — a grandfathered room can still be renamed — plus a `session_columns` case
  proving `name` stayed ungranted so the RPC is the only door. **111 tests pass**, up from 89;
  `tsc` / `eslint` / `next build` clean, and the migration re-applied against the same database to
  prove it's re-runnable. **Not verified: how it looks** — there are no component tests and the
  vitest environment is `node`, so layout, dark mode and a 60-character name at phone width were
  checked by hand against a dev server, not asserted. **Two things learned about the machine, not the
  code:** the 44px touch floor nearly got broken (the pencil started at 36px before the design review
  caught it), and the DB suite's flakiness was traced to a `npm run dev` left running against the
  local stack — enough on its own to time out 16 tests. `npx vitest run --no-file-parallelism` is the
  reliable whole-suite signal, now in CLAUDE.md in place of the per-file advice. Diagnose before
  reaching for it: *timeouts with zero assertion errors* is contention, assertion errors are a real
  regression. New: `app/components/RenameRoomModal.tsx`,
  `supabase/migrations/20260912120000_room_names.sql`. `.roomrow .rc` was deleted rather than left
  dead once the share code moved off the primary line. **Deliberately not done:** renaming from
  `/rooms`, naming at creation, the name in OG metadata, and a name in the URL — `/s/CODE` stays the
  capability URL, and a name is a label, never an address.
- **2026-09-12** — **Phase 3a: entitlements and server-enforced free-tier limits.** The app now has
  something to sell and gates that hold. Free gets **2 courts, 10 players per room, 2 saved rooms**;
  Pro lifts all three. New `entitlements` table, writable only by `service_role` — RLS on, no
  policies, no DML grant to `anon`/`authenticated` at all, the same "make the wrong write impossible"
  philosophy as the ungranted `locked` column — plus a `plan_limits()` / `account_plan()` /
  `room_owner_plan()` predicate family and `session_limits()` / `my_limits()` as the UI's mirror, the
  way `readOnly` mirrors `session_is_editable()`. **The rule underneath all of it:** a limit follows
  the room's *owner*, not the caller, because the person changing courts on club night is usually a
  stranger holding the code. **Three mechanics were forced, not chosen.** (1) The court cap can't
  live in `set_courts`: Phase 2's column-level `UPDATE (courts, updated_at)` grant means `courts` is
  writable straight through PostgREST, so a check in the RPC is one `PATCH` from bypass — it lives in
  the `sessions_update` `with check`, which also raises 42501 instead of silently matching no rows,
  taking the RPC's player-idling UPDATE down with it. (2) The player cap can't be a `with check` or a
  `BEFORE ROW` trigger: `addPlayers` is one INSERT, and under READ COMMITTED all 15 pasted names see
  the statement's opening snapshot and all land — **measured first, then fixed** with an
  `AFTER … FOR EACH STATEMENT` trigger. (3) Courts and rooms are policies but players is a trigger,
  and policies exempt `service_role` automatically while a trigger does not — so that exemption is
  written out, or every helper that seeds a full board breaks. **Two Postgres refusals worth
  remembering:** transition tables are rejected on a multi-event trigger *and* on one with a column
  list (`0A000`), so "move a player into a full room" is closed by **revoking the `session_id`
  column grant** instead — nothing has ever written it, and a catch-all UPDATE trigger would have
  taxed `enqueue_players` / `start_game` / the games counter all night. **Also:** an ownerless room
  resolves to `pro` (a deleted account shouldn't truncate a club mid-night), which is only safe
  because `sessions_insert` lost its `owner_id is null` arm in the same migration; `createSession`
  now starts rooms at 2 courts, since 3 is no longer legal on free; and `/pricing` reads its own
  numbers out of `plan_limits()` so it can't advertise a ceiling the server would refuse. **TDD'd**:
  `tests/rls/plan_limits.test.ts` written first and watched fail — 16 cases, including both
  directions of owner-not-caller, the ownerless carve-out, the grandfathered ratchet and the
  `service_role` exemption. 89 tests pass, up from 73; one pre-existing test needed its owner marked
  Pro, since its subject is a stranger being *allowed* to act. `tsc` / `eslint` / `next build` clean,
  and the gates re-verified over real HTTP — including that the direct `PATCH {"courts":5}` bypass is
  refused. New: `app/pricing/page.tsx`, `app/components/LimitNote.tsx`. **Shipped to production the
  same day** and re-verified there: all five existing rooms resolve their limits (which matters,
  since `getSessionByCode` now throws if `session_limits()` returns nothing — a broken predicate
  would have taken every room page down), the one ownerless room resolves to `pro` with its 6 courts
  intact, and three owned rooms sit grandfathered above the new cap. **Nobody was grandfathered into
  Pro, the author included** — deliberately, so the limits get tested by living under them; see §7.
  **Deliberately not done:** anything that takes money, and publishing `entitlements` to Realtime.
  **Unrelated but discovered:** local ports moved off the CLI's `5432x` defaults to `5532x` so this
  stack can coexist with another local Supabase project (local only — CI and production are
  untouched), and the DB suite is **flaky under file parallelism on a machine running two stacks** —
  proven pre-existing by reproducing it on the pre-Phase-3a schema with the migration removed
  entirely, so it is a resource-contention problem, not a regression. Both are written up in
  CLAUDE.md, along with the per-file workaround that gives a trustworthy signal. _(Superseded
  2026-09-12: `npx vitest run --no-file-parallelism` gives the same trustworthy signal for the
  **whole** suite in one command — see the room-names entry above.)_
- **2026-09-11** — **Loading states that actually read as loading.** The `/rooms` placeholder
  rendered as two blank rounded rectangles. It used `bg-surface-2` — the *recessed* tone — with no
  border, plus Tailwind's `animate-pulse`, which animates opacity only. Measured, the bar sat at
  **1.21:1** against the dark ground and **1.05:1** against the light one: an empty box in *both*
  themes, not just dark. Replaced by a `.skel` class carrying a static fill plus a travelling sheen
  on `::after`. **That split is forced, not stylistic** — the global `prefers-reduced-motion` block
  sets `animation-duration: 0.01ms !important`, which a component class cannot outrank, and which
  does not *stop* an infinite animation but samples it at an arbitrary point every frame. So the
  fill has to carry the state alone, and the sheen is removed with `display: none`, a property that
  block doesn't touch. The `/rooms` placeholder **reuses `.roomrow` itself**, so surface, border and
  the 4rem height can't drift from the real row and nothing shifts when the rows land; bars are
  sized to the content they wait on (an 8-char share code is 88px, not 72px). **Also fixed a real
  bug this exposed:** on a failed fetch `rooms` stayed `null` forever, so the error banner and an
  animating skeleton sat on screen together indefinitely — the skeleton is now gated on there being
  no error, and the banner gained a **Try again**, where the only way out had been a page reload.
  Same treatment on `RoomClient`, and on `AccountBar`'s reserved strip — the other blank patch while
  auth resolved. No migration, no `sessionStore`, no hooks, no `@theme` change. **Verified** beyond
  `eslint` / 35 pure tests / `next build`: against the *built* CSS, `--bq-skel` appears 3× (light
  plus **both** dark blocks — the duplication trap the file warns about) and `bq-skel-sweep` 2×,
  confirming `@keyframes` survives inside `@layer components`. Not verified: how it looks — there
  are no component tests and the environment is `node`. **Deliberately not done:** shortening the
  wait itself (`useAuth` resolves `getUser()`, then `listMyRooms` runs its *own* before the select,
  and `AccountBar` a third — three auth round-trips, two of them in series ahead of the query; safe
  to collapse, since `sessions_select` is `using (true)` and the `.eq("owner_id", …)` filter is not
  the security boundary, but it touches both containment modules and is its own change), a
  `Skeleton` primitive in `ui.tsx`, and a delay before showing the skeleton to avoid a flash on fast
  loads.
- **2026-09-11** — **Phase 2.6 (inserted): the UI redesign.** Design tokens in `globals.css`
  replace 39 hardcoded colour utilities across 11 files, ending the collisions where red meant Team
  2 *and* destructive *and* error; dark mode exists for the first time, following the OS; every
  touch target clears 44px, up from the `px-3 py-1` (~24px) base every control used to inherit;
  Delete moves off the player row into an overflow menu, away from the Queue button it sat beside;
  Start Game gets a sticky bar in the thumb zone; courts become a swipe rail on a phone; "up next"
  is stated rather than inferred from row tinting; and skill becomes an ordinal badge instead of
  grey lowercase text in brackets. Also: the Geist webfont now actually renders — it had been
  downloaded on every page load and overridden by a hardcoded `font-family: Arial` since Phase 0.
  **The subtle part was which tokens can exist**: `@theme` exposes only `--color-*` and `--font-*`,
  because those are the only namespaces `tailwind-merge` arbitrates for unknown names. A
  `--radius-card` would produce a `rounded-card` that doesn't conflict with `rounded-lg`, quietly
  breaking the `cn()` override contract; a `--text-lbl` is worse, since tailwind-merge scores an
  unknown `text-*` as a colour and a later `text-ink` would delete the font size. And `@theme
  inline` is what makes dark mode possible at all — it compiles `bg-surface` to `var(--bq-surface)`
  rather than `var(--color-surface)`, so re-pointing one variable moves every utility, with zero
  `dark:` variants in the codebase. **Two regressions caught before shipping**: the mockup had
  quietly dropped the typeable games counter, and its six-button skill grid had no slot for a band
  outside `SKILLS` — new `lib/skillDisplay.ts` keeps a legacy value visible and recoverable.
  **TDD'd**: `cn()` assertions written first and watched fail on the button-variant case, plus 14
  `skillDisplay` tests; 35 pure tests pass, up from 21. New: `icons.tsx`, `SkillBadge.tsx`,
  `SkillPicker.tsx`, `lib/skillDisplay.ts`, and the four-way mockup at
  `docs/design/redesign-mockup.html` that the direction was chosen from. `sessionStore`, the hooks,
  `logic.ts` and the migrations were not touched. **Deliberately not done:** TV mode (a new route
  and a Phase 4 Pro feature), a manual theme toggle (hooks ship dormant), QR join codes, and
  per-court timers (that one needs a `started_at` column).
- **2026-08-08** — **Phase 2.5 (inserted): edit a player's name and skill.** A pencil on each Players
  row opens an **Edit Player** dialog — name field, skill dropdown, Cancel/Save — so a typo or a
  wrong skill band no longer means delete-and-re-add. That mattered because re-adding resets
  `games_played`, which is what the fewest-games-first auto-pick ordering runs on, while a wrong
  skill distorts the ±1 band window in `pickFourPlayers` all night: previously you could fix the
  matching or keep the rotation fair, never both. **No migration** — `players` turns out to carry a
  plain full-column UPDATE grant gated only by `session_is_editable(session_id)`, unlike `sessions`
  whose UPDATE is column-restricted to `(courts, updated_at)`; `name`/`skill` were already writable
  in an unlocked room and already blocked in a locked one, and Realtime needed nothing. **The subtle
  part was the `<select>`**: `Player.skill` is a plain `string` on purpose so legacy rows can hold
  values outside `SKILLS`, and a native select handed an unknown value silently reports its first
  option — so merely opening and saving the dialog would have demoted such a player to "new". The
  modal prepends the current value when it isn't recognized, and `normalizeSkill` returns an unknown
  skill unchanged instead of coercing it. `updatePlayer` also uses `deleteRoom`'s
  `.select("id")`-and-throw idiom rather than a bare `run()`, because a lock-blocked UPDATE matches
  no rows *without* erroring — a rename would otherwise appear to save and then revert on reload.
  **TDD'd**: 8 pure-logic tests written and watched fail before the helpers existed, plus 2 RLS cases
  (a stranger renaming in an unlocked room, asserting `games_played` survives; and being blocked in a
  locked one). 59 tests pass, up from 49; `tsc` / `eslint` clean. New: `EditPlayerModal.tsx`,
  `tests/logic/player_details.test.ts`. **Deliberately not done:** editing a player who is queued or
  on court — they aren't listed in the Players panel, and putting a pencil on the courtside display
  would clutter the view it exists to keep readable.
- **2026-08-03** — **Phase 2: accounts & ownership.** Rooms now belong to someone. Tapping "Create a
  room" signs the organizer in **anonymously** (`ensureUser` in the new `lib/auth.ts`) and stamps
  `owner_id`, so a room has an owner from the first tap with no sign-in wall; `linkIdentity` later
  upgrades that same user id to Google, so their rooms come with them. Only *creators* get an
  `auth.users` row — opening a shared link never creates an account, keeping MAU to organizers.
  **The Phase 1 blanket `using (true)` policies are gone**, replaced by per-operation owner-aware
  policies and a new per-room **lock**: open by default (the club-night guarantee — the courtside
  tablet and co-organizers keep editing), owner-only once locked. **The subtle part was `set_courts`**:
  it's `SECURITY INVOKER` and writes `sessions`, so a naive owner-scoped UPDATE policy would have
  broken court changes for every non-owner. Fixed with **column-level grants** — UPDATE is granted
  only on `(courts, updated_at)`, leaving `owner_id` / `share_code` / `locked` unwritable through
  PostgREST regardless of the row policy — so `locked` is toggled through a `SECURITY DEFINER`
  `set_room_lock` RPC that re-checks ownership itself. Ownerless rooms (legacy, or whose owner
  deleted their account — `owner_id` is `ON DELETE SET NULL`) deliberately fall back to *open* rather
  than becoming rooms nobody can edit. New **"My rooms"** page (`/rooms`) with owner-only delete, an
  account strip on the landing page, and a lock toggle + read-only mode in the room (a `readOnly`
  prop threaded through `CourtBoard` / `QueuePanel` / `PlayerList` so no control is offered that RLS
  would reject). **TDD'd**: 22 new tests written before the migration across `tests/rls/` and
  `tests/rpc/set_room_lock.test.ts` — including the no-regression case that a stranger can still run
  an unlocked room, and proof that an anonymously signed-in creator gets full ownership powers. All
  49 tests pass and the four pre-existing RPC suites are unchanged. `tsc` / `eslint` clean (also
  eslint-ignored the `supabase/.temp` bundle that `supabase start` generates). The migration was
  then applied to **production** and the whole flow re-verified against the live project — anonymous
  sign-in, owned room creation, a stranger editing an unlocked room, the lock, the stranger being
  blocked, the owner still editing, an ownership-hijack rejection, and "My rooms". **Still
  deferred:** email magic-link sign-in, and a `transfer_room_ownership` RPC for the case where an
  anonymous user links a Google account that already exists.
- **2026-07-06** — **Deferred polish: number-input UX, className merge, and an a11y pass.**
  Cleared three items parked since Phases 0/1. **(1) Games counter** is now a `GamesCounter`
  component — a `type="text"` + `inputMode="numeric"` field (no more native spinner clashing with
  the −/+ buttons) that keeps what you type instead of snapping to 0 mid-edit, commits a clamped
  value on blur/Enter, and floors at 0 so the − stepper can't go negative. Backed by two new pure
  functions (`clampGamesPlayed`, `parseGamesPlayedInput`) in `lib/logic.ts`, **TDD'd** with a new
  `tests/logic/games_played.test.ts`; `useSession.setGamesPlayed` now clamps at the source too.
  **(2) className merge:** a `cn()` helper (`clsx` + `tailwind-merge`) replaces string-concat in the
  `Card`/`Button`/`Input`/`Select` primitives, so a passed class reliably overrides the base —
  also fixed a latent bug where `Input`/`Select` silently *dropped* any passed `className` (e.g. the
  courts `<Select className="w-20">`). Contract covered by `tests/lib/cn.test.ts`. **(3) a11y pass**
  across the interactive surface: associated the courts + join-code labels, `aria-label`ed the games
  input and its steppers, gave the players dropdown a disclosure pattern (`aria-expanded` /
  `aria-haspopup`), marked decorative emoji/SVGs `aria-hidden`, added `role="dialog"` / `aria-modal` /
  `aria-labelledby` + autofocus + Escape-to-close to all three modals (via a shared `useEscapeKey`
  hook), `role="alert"` on error banners, and bumped low-contrast grays to meet WCAG AA. `tsc` /
  `eslint` / `next build` clean; 13 pure-logic tests pass. **Still deferred:** full modal
  focus-trapping / return-focus (autofocus + Escape landed; Tab-cycling within the dialog did not).
- **2026-07-06** — **Auto-pick fairness fix.** `pickFourPlayers` sorted by games played and
  then shuffled the *whole* pool, discarding that ordering — so a player who'd already played
  10 games was just as likely to be auto-picked as one who'd played none. Swapped to the correct
  idiom: **shuffle first, then a *stable* sort** by `gamesPlayed` (JS `Array.prototype.sort` is
  stable, ES2019+), so the pool now runs fewest-games-first with ties still broken randomly.
  Skill-band windowing and the fallback are unchanged. Added the repo's **first pure-logic unit
  test** (`tests/logic/pick_four_players.test.ts`) — DB-free, so it runs under `vitest run`
  without a local Supabase stack — including a regression case that fails on the old ordering
  and passes on the new. Clears the auto-pick fairness tweak deferred on 2026-07-04.
- **2026-07-06** — **Transactional multi-row RPCs shipped** — a Phase 2 hardening item, landed early.
  Replaced the four client-side multi-write mutations (`enqueue`, `startGame`, `shuffleQueueFront`,
  `setCourts`) with `plpgsql` RPCs, each running as one transaction under a per-session advisory lock:
  a partial failure can no longer leave half-applied state, and two organizers acting at once can't
  clobber each other (closes the **H1** read-modify-write race for these paths). Derived values (next
  queue position, first empty court, front four, games+1) are computed inside the transaction; the
  auto-pick skill-matching stays client-side. `SECURITY INVOKER`, so RLS still applies and Phase 2
  owner-scoping is inherited for free. Added the repo's **first automated tests** — a vitest suite
  against a local Supabase stack (per-RPC correctness + two race tests + a rollback/atomicity test,
  each verified to fail without the fix) — and a **GitHub Actions** workflow that runs them on every
  PR. Also made the `anon` / `authenticated` / `service_role` table grants **explicit** so a fresh
  `supabase start` (local + CI) matches production. **Still deferred to Phase 2:** Supabase Auth,
  `owner_id` ownership, and owner-scoped RLS.
- **2026-07-04** — **Phases 0 & 1 shipped.** Refactored `page.tsx` into components + a `useSession`
  hook + `lib/` modules (types, constants, logic, `sessionStore` data-access, `supabase` client).
  Migrated Firestore → Supabase: multi-tenant `sessions` / `players` schema, RLS (capability-URL
  model), Realtime (with `REPLICA IDENTITY FULL`), shareable `/s/CODE` rooms + create/join landing;
  removed Firebase and `framer-motion`; fixed dark-mode, metadata, README, and the `useEffect`
  warning. Added auto-migration on Vercel production builds. Ran a full-branch code review and
  applied the safe fixes (batch line numbers, `getAvailablePlayers` dedupe, `setCourts` write order);
  **deferred:** transactional multi-row RPCs and owner-scoped RLS (Phase 2), the auto-pick fairness
  tweak, the number-input UX, and the `className`-merge cleanup.
- **2026-07-03** — Backend decision: **migrate to Supabase**. Reworked Phase 1 into the Supabase
  migration + multi-tenant schema; auth/authorization now via Supabase Auth + RLS; payment webhook
  via Supabase Edge Functions.
- **2026-07-03** — Initial roadmap created from full-codebase audit.
