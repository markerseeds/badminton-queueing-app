import { createClient, type SupabaseClient } from "@supabase/supabase-js";

// Test helpers for the RPC + RLS integration suites. Three clients:
//   - anonClient    → CALLS the RPCs, exercising the real RLS path (like the app).
//   - serviceClient → bypasses RLS, used only for deterministic seed/teardown/reads.
//   - authedClient  → a signed-in user, so `auth.uid()` is set in RLS policies.

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `Missing ${name}. Start the local stack and run:\n` +
        `  npx supabase status -o env > .env.test`,
    );
  }
  return value;
}

const clientOptions = {
  auth: { persistSession: false, autoRefreshToken: false },
} as const;

export function anonClient(): SupabaseClient {
  return createClient(requireEnv("API_URL"), requireEnv("ANON_KEY"), clientOptions);
}

export function serviceClient(): SupabaseClient {
  return createClient(
    requireEnv("API_URL"),
    requireEnv("SERVICE_ROLE_KEY"),
    clientOptions,
  );
}

// A client carrying a real user's JWT, so `auth.uid()` resolves inside RLS
// policies. Created through the admin API (pre-confirmed) and signed in on a
// fresh anon-key client — the same path the browser app takes.
export async function authedClient(
  svc: SupabaseClient,
): Promise<{ client: SupabaseClient; userId: string }> {
  const email = `test-${uniqueSuffix()}@example.com`;
  const password = "test-password-1234";

  const { data, error } = await svc.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
  });
  if (error) throw error;

  const client = createClient(
    requireEnv("API_URL"),
    requireEnv("ANON_KEY"),
    clientOptions,
  );
  const { error: signInError } = await client.auth.signInWithPassword({
    email,
    password,
  });
  if (signInError) throw signInError;

  return { client, userId: data.user.id };
}

// An anonymously signed-in client — the exact path "Create a room" takes. Such
// users carry the `authenticated` role (with an is_anonymous claim), so they own
// rooms and may lock them just like a Google-linked account.
export async function anonSignedInClient(): Promise<{
  client: SupabaseClient;
  userId: string;
}> {
  const client = createClient(
    requireEnv("API_URL"),
    requireEnv("ANON_KEY"),
    clientOptions,
  );
  const { data, error } = await client.auth.signInAnonymously();
  if (error) throw error;
  return { client, userId: data.user!.id };
}

export async function deleteUser(
  svc: SupabaseClient,
  userId: string,
): Promise<void> {
  const { error } = await svc.auth.admin.deleteUser(userId);
  if (error) throw error;
}

export type SeedPlayer = {
  name: string;
  skill: string;
  status?: "idle" | "queued" | "playing";
  queue_position?: number | null;
  court_no?: number | null;
  court_slot?: number | null;
  games_played?: number;
};

export type PlayerRow = {
  id: string;
  session_id: string;
  name: string;
  skill: string;
  games_played: number;
  status: "idle" | "queued" | "playing";
  queue_position: number | null;
  court_no: number | null;
  court_slot: number | null;
};

// Collision-resistant across parallel test workers — used for both share codes
// and test-user emails.
function uniqueSuffix(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export function uniqueCode(): string {
  return `T${uniqueSuffix()}`.toUpperCase();
}

// Grants or revokes Pro. `entitlements` has RLS on with no policies and no DML
// grant to anon/authenticated, so service_role is the only thing that can write
// it — which is exactly the Phase 3c checkout function's position.
export async function setPlan(
  svc: SupabaseClient,
  userId: string,
  plan: "free" | "pro",
): Promise<void> {
  const { error } = await svc
    .from("entitlements")
    .upsert({ user_id: userId, plan }, { onConflict: "user_id" });
  if (error) throw error;
}

// `owner` / `locked` default to the pre-Phase-2 shape (an unowned, open room),
// so the existing RPC suites keep exercising the permissive path unchanged.
export async function createTestSession(
  svc: SupabaseClient,
  courts = 3,
  opts: { ownerId?: string; locked?: boolean } = {},
): Promise<string> {
  const { data, error } = await svc
    .from("sessions")
    .insert({
      share_code: uniqueCode(),
      courts,
      owner_id: opts.ownerId ?? null,
      locked: opts.locked ?? false,
    })
    .select("id")
    .single();
  if (error) throw error;
  return data.id as string;
}

export async function seedPlayers(
  svc: SupabaseClient,
  sessionId: string,
  players: SeedPlayer[],
): Promise<PlayerRow[]> {
  const rows = players.map((p) => ({ session_id: sessionId, ...p }));
  const { data, error } = await svc.from("players").insert(rows).select("*");
  if (error) throw error;
  return data as PlayerRow[];
}

export async function getPlayers(
  svc: SupabaseClient,
  sessionId: string,
): Promise<PlayerRow[]> {
  const { data, error } = await svc
    .from("players")
    .select("*")
    .eq("session_id", sessionId);
  if (error) throw error;
  return data as PlayerRow[];
}

export async function getSession(svc: SupabaseClient, sessionId: string) {
  const { data, error } = await svc
    .from("sessions")
    .select("*")
    .eq("id", sessionId)
    .single();
  if (error) throw error;
  return data as {
    id: string;
    share_code: string;
    name: string | null;
    courts: number;
    owner_id: string | null;
    locked: boolean;
    updated_at: string;
  };
}

// A Phase 3b claim ticket, seeded through service_role — which is the only way
// to set `expires_at` or `redeemed_at` at all, since the column grant limits a
// client to (nonce, from_user_id). A test that seeds an expired ticket is
// therefore also a demonstration that the grant holds.
export async function seedClaim(
  svc: SupabaseClient,
  fromUserId: string,
  opts: { nonce?: string; expiresAt?: string; redeemedAt?: string } = {},
): Promise<string> {
  const nonce = opts.nonce ?? crypto.randomUUID();
  const { error } = await svc.from("room_claims").insert({
    nonce,
    from_user_id: fromUserId,
    ...(opts.expiresAt ? { expires_at: opts.expiresAt } : {}),
    ...(opts.redeemedAt ? { redeemed_at: opts.redeemedAt } : {}),
  });
  if (error) throw error;
  return nonce;
}

export async function getClaim(svc: SupabaseClient, nonce: string) {
  const { data, error } = await svc
    .from("room_claims")
    .select("*")
    .eq("nonce", nonce)
    .maybeSingle();
  if (error) throw error;
  return data as {
    nonce: string;
    from_user_id: string;
    expires_at: string;
    redeemed_at: string | null;
  } | null;
}

export async function roomsOwnedBy(
  svc: SupabaseClient,
  userId: string,
): Promise<string[]> {
  const { data, error } = await svc
    .from("sessions")
    .select("id")
    .eq("owner_id", userId);
  if (error) throw error;
  return (data ?? []).map((r) => r.id as string);
}

// ---------- Phase 3c: purchases and webhook events ----------

export type PurchaseRow = {
  id: string;
  user_id: string | null;
  provider_transaction_id: string;
  provider_customer_id: string | null;
  price_id: string | null;
  status: "pending" | "completed" | "refunded" | "chargeback";
  currency_code: string | null;
  subtotal: number | null;
  tax: number | null;
  total: number | null;
  created_at: string;
  completed_at: string | null;
  revoked_at: string | null;
  // Set once the purchase's approved refunds reach its price, and never cleared
  // by a chargeback or its reversal (2026-11-30).
  refunded_at: string | null;
  last_event_at: string | null;
};

export type WebhookEventRow = {
  event_id: string;
  event_type: string;
  occurred_at: string | null;
  payload: unknown;
  received_at: string;
  attempts: number;
  processed_at: string | null;
  outcome: string | null;
  // Why an event was ignored or stale, e.g. "not_ours" or "already_recorded".
  reason: string | null;
  transaction_id: string | null;
  error: string | null;
};

// The shape apply_paddle_event() hands back to the webhook.
export type ApplyResult = {
  outcome: "applied" | "duplicate" | "ignored" | "stale" | "failed";
  event_id: string;
  transaction_id?: string | null;
  user_id?: string | null;
  plan?: "free" | "pro" | null;
  plan_changed?: boolean;
  reason?: string | null;
  purchase_status?: PurchaseRow["status"] | null;
  already_pro?: boolean;
  sqlstate?: string;
  error?: string;
};

export async function getPurchase(
  svc: SupabaseClient,
  transactionId: string,
): Promise<PurchaseRow | null> {
  const { data, error } = await svc
    .from("purchases")
    .select("*")
    .eq("provider_transaction_id", transactionId)
    .maybeSingle();
  if (error) throw error;
  return data as PurchaseRow | null;
}

export async function countPurchases(
  svc: SupabaseClient,
  transactionId: string,
): Promise<number> {
  const { count, error } = await svc
    .from("purchases")
    .select("id", { count: "exact", head: true })
    .eq("provider_transaction_id", transactionId);
  if (error) throw error;
  return count ?? 0;
}

// What create-checkout writes before handing the transaction to Paddle.js.
export async function seedPurchase(
  svc: SupabaseClient,
  row: {
    userId: string | null;
    transactionId: string;
    status?: PurchaseRow["status"];
    priceId?: string;
    completedAt?: string;
  },
): Promise<void> {
  const { error } = await svc.from("purchases").insert({
    user_id: row.userId,
    provider_transaction_id: row.transactionId,
    provider_customer_id: "ctm_test_seeded",
    price_id: row.priceId ?? "pri_01jh8sx0pro0un1ock0one0time",
    status: row.status ?? "pending",
    completed_at: row.completedAt ?? null,
  });
  if (error) throw error;
}

export async function getWebhookEvent(
  svc: SupabaseClient,
  eventId: string,
): Promise<WebhookEventRow | null> {
  const { data, error } = await svc
    .from("webhook_events")
    .select("*")
    .eq("event_id", eventId)
    .maybeSingle();
  if (error) throw error;
  return data as WebhookEventRow | null;
}

export async function getEntitlement(svc: SupabaseClient, userId: string) {
  const { data, error } = await svc
    .from("entitlements")
    .select("plan, updated_at")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw error;
  return data as { plan: "free" | "pro"; updated_at: string } | null;
}

export async function accountPlan(
  svc: SupabaseClient,
  userId: string,
): Promise<"free" | "pro"> {
  const { data, error } = await svc.rpc("account_plan", { p_user_id: userId });
  if (error) throw error;
  return data as "free" | "pro";
}

// Neither table cascades from anything a test deletes — purchases outlive their
// account on purpose (user_id is ON DELETE SET NULL) — so tests clean up by id.
export async function deletePurchases(
  svc: SupabaseClient,
  transactionIds: string[],
): Promise<void> {
  if (transactionIds.length === 0) return;
  const { error } = await svc
    .from("purchases")
    .delete()
    .in("provider_transaction_id", transactionIds);
  if (error) throw error;
}

export async function deleteWebhookEvents(
  svc: SupabaseClient,
  eventIds: string[],
): Promise<void> {
  if (eventIds.length === 0) return;
  const { error } = await svc
    .from("webhook_events")
    .delete()
    .in("event_id", eventIds);
  if (error) throw error;
}

// Deleting the session cascades to its players (ON DELETE CASCADE).
export async function deleteSession(
  svc: SupabaseClient,
  sessionId: string,
): Promise<void> {
  const { error } = await svc.from("sessions").delete().eq("id", sessionId);
  if (error) throw error;
}
