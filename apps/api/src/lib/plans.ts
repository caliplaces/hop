import { PLANS } from "@hop/shared";
import { and, eq, inArray, isNull, lte, or, type SQLWrapper, sql } from "drizzle-orm";
import type { Db } from "../db";
import { subscriptions, users } from "../db/schema";

/** SQL: until when a subscription gives Hop+, counting a billing grace period. */
const endsSql = () =>
  sql`max(${subscriptions.expiresAt}, coalesce(${subscriptions.graceExpiresAt}, 0))`;

/**
 * SQL: whether this athlete has Hop+ at `now` (a live, unrevoked
 * subscription). `userId` can be a column, to ask it of each row.
 */
export function hasPlusSql(userId: string | SQLWrapper, now: number) {
  return sql`exists (
    select 1 from ${subscriptions}
    where ${subscriptions.userId} = ${userId}
      and ${endsSql()} > ${now}
      and ${subscriptions.revokedAt} is null
  )`;
}

/** users.plus_seen_at is refreshed once it's this old. */
export const PLUS_SEEN_EVERY_MS = 60 * 60 * 1000;

/**
 * Notes, on each athlete with Hop+ now, that the API saw them with it
 * (users.plus_seen_at), at most once per PLUS_SEEN_EVERY_MS each. Read
 * through the subscriptions, then each athlete by their ID.
 */
export async function notePlusSeen(db: Db, now: number) {
  const subscribed = db
    .select({ id: subscriptions.userId })
    .from(subscriptions)
    .where(and(sql`${endsSql()} > ${now}`, isNull(subscriptions.revokedAt)));
  await db
    .update(users)
    .set({ plusSeenAt: now })
    .where(
      and(
        inArray(users.id, subscribed),
        or(isNull(users.plusSeenAt), lte(users.plusSeenAt, now - PLUS_SEEN_EVERY_MS)),
      ),
    );
}

/**
 * SQL: this athlete has had no Hop+ since `t`, by their subscriptions and by
 * when the API last saw them with it (notePlusSeen). That sighting stays
 * whatever happens to the subscription after: refunded or revoked, moved to
 * another account with the Apple ID, or unpaid on Stripe (whose end then
 * goes back to the start of the period), so none of those can make Hop+ look
 * longer gone than it is. It may be up to PLUS_SEEN_EVERY_MS (and a run)
 * behind; Highlights' notice timing allows for far more (see src/expiry.ts).
 */
export function plusGoneSinceSql(userId: string | SQLWrapper, t: number) {
  return sql`(not ${hasPlusSql(userId, t)} and coalesce((
    select seen.plus_seen_at from ${users} as seen where seen.id = ${userId}
  ), 0) <= ${t})`;
}

/** SQL: this athlete's storage limit in bytes at `now`, for the quota checks. */
export function storageLimitSql(userId: string, now: number) {
  return sql`(case when ${hasPlusSql(userId, now)}
    then ${PLANS.plus.storageBytes} else ${PLANS.free.storageBytes} end)`;
}

/** The athlete's live Hop+ subscription, if they have one: the one running longest. */
export async function activeSubscription(db: Db, userId: string, now = Date.now()) {
  return db
    .select()
    .from(subscriptions)
    .where(
      and(
        eq(subscriptions.userId, userId),
        sql`${endsSql()} > ${now}`,
        isNull(subscriptions.revokedAt),
      ),
    )
    .orderBy(sql`${endsSql()} desc`)
    .get();
}

/** Whether this athlete has Hop+ now, which their page shows with a badge. */
export async function hasPlus(db: Db, userId: string, now = Date.now()): Promise<boolean> {
  return (await activeSubscription(db, userId, now)) !== undefined;
}
