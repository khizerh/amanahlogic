/**
 * A short lock taken on a membership just before a subscription is created
 * for it.
 *
 * More than one thing can decide to start auto-pay for the same membership at
 * the same moment: the member's own card-setup link, their sponsor saving a
 * card through a different link, an admin pressing "start auto-pay". Each one
 * checks "no subscription yet" and then spends a second or two in Stripe, so
 * without a lock two of them can both create a subscription and the card is
 * charged twice.
 *
 * The lock is one atomic UPDATE: only one caller gets the row back. It needs no
 * cleanup to be safe. Once the membership has a subscription the lock is never
 * looked at again, and one left behind by a request that died stops blocking
 * after CLAIM_TTL_MS.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

/** How long an unfinished claim blocks another attempt. Stripe calls here take seconds. */
export const CLAIM_TTL_MS = 2 * 60 * 1000;

/**
 * Take the lock. True: this caller may create the subscription. False: the
 * membership already has one, or another request is creating it right now.
 */
export async function claimAutoPayStart(
  membershipId: string,
  client: SupabaseClient,
  now: Date = new Date()
): Promise<boolean> {
  const stamp = now.toISOString();

  const fresh = await client
    .from("memberships")
    .update({ autopay_start_claimed_at: stamp })
    .eq("id", membershipId)
    .is("stripe_subscription_id", null)
    .is("autopay_start_claimed_at", null)
    .select("id");
  if (fresh.error) throw fresh.error;
  if (fresh.data && fresh.data.length > 0) return true;

  // Held by someone. Take it over only if it has gone quiet.
  const cutoff = new Date(now.getTime() - CLAIM_TTL_MS).toISOString();
  const stale = await client
    .from("memberships")
    .update({ autopay_start_claimed_at: stamp })
    .eq("id", membershipId)
    .is("stripe_subscription_id", null)
    .lt("autopay_start_claimed_at", cutoff)
    .select("id");
  if (stale.error) throw stale.error;
  return !!(stale.data && stale.data.length > 0);
}

/** Let go of the lock so a retry does not have to wait it out. Never throws. */
export async function releaseAutoPayClaim(membershipId: string, client: SupabaseClient): Promise<void> {
  try {
    const { error } = await client
      .from("memberships")
      .update({ autopay_start_claimed_at: null })
      .eq("id", membershipId);
    if (error) throw error;
  } catch (error) {
    console.error(`[AutoPayClaim] Could not release claim on membership ${membershipId}:`, error);
  }
}
