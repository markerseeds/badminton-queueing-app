import { afterEach, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { anonClient, authedClient, deleteUser, serviceClient } from "../helpers/db";

// Review L4, "two tabs": create-checkout checks the account's earlier payments
// with Paddle, then creates a transaction, then records it — a second or two
// in which a second tab tapping Buy would find nothing open and create a
// second transaction, and the buyer could pay both. A short lease per account
// makes the second wait its turn: create-checkout claims it before the check
// and releases it once the transaction is recorded, so the second tab's retry
// finds the first tab's transaction and reuses it instead.
//
// service_role only, like everything else on the money path.

const svc = serviceClient();
const users: string[] = [];

afterEach(async () => {
  for (const id of users.splice(0)) await deleteUser(svc, id);
});

async function account(): Promise<string> {
  const { userId } = await authedClient(svc);
  users.push(userId);
  return userId;
}

async function claim(userId: string, seconds?: number, client: SupabaseClient = svc) {
  const { data, error } = await client.rpc("claim_checkout", {
    p_user_id: userId,
    ...(seconds === undefined ? {} : { p_seconds: seconds }),
  });
  if (error) throw error;
  return data as boolean;
}

async function release(userId: string) {
  const { error } = await svc.rpc("release_checkout", { p_user_id: userId });
  if (error) throw error;
}

describe("claim_checkout / release_checkout", () => {
  it("lets one checkout at a time hold an account's lease", async () => {
    const userId = await account();

    expect(await claim(userId)).toBe(true);
    expect(await claim(userId)).toBe(false);

    await release(userId);
    expect(await claim(userId)).toBe(true);
  });

  it("hands over a lease that has run out", async () => {
    const userId = await account();

    // A function that died before releasing: zero seconds is already over.
    expect(await claim(userId, 0)).toBe(true);
    expect(await claim(userId)).toBe(true);
    expect(await claim(userId)).toBe(false);
  });

  it("keeps accounts apart", async () => {
    const alice = await account();
    const bob = await account();

    expect(await claim(alice)).toBe(true);
    expect(await claim(bob)).toBe(true);
  });

  // The race itself: two claims at once, through separate connections.
  it("gives the lease to exactly one of two simultaneous claims", async () => {
    const userId = await account();

    const results = await Promise.all([
      claim(userId, undefined, serviceClient()),
      claim(userId, undefined, serviceClient()),
    ]);

    expect(results.sort()).toEqual([false, true]);
  });

  it("refuses anon and authenticated callers at the function itself", async () => {
    const signedIn = await authedClient(svc);
    users.push(signedIn.userId);

    for (const client of [anonClient(), signedIn.client]) {
      for (const fn of ["claim_checkout", "release_checkout"]) {
        const { error } = await client.rpc(fn, { p_user_id: signedIn.userId });
        expect(error?.code).toBe("42501");
        expect(error?.message).toMatch(new RegExp(`function ${fn}`));
      }
    }
  });
});
