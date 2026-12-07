import {
  PLANS,
  PLUS_LAPSE_CHANGE_AT,
  PLUS_LAPSE_DAYS,
  PLUS_LAPSE_DAYS_BEFORE_CHANGE,
} from "@hop/shared";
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
 * Query: the IDs of athletes with Hop+ at `now`, read through the
 * subscriptions, for `inArray(users.id, …)`: each athlete is then read by
 * their ID, never all of them.
 */
export function subscribedIds(db: Db, now: number) {
  return db
    .select({ id: subscriptions.userId })
    .from(subscriptions)
    .where(and(sql`${endsSql()} > ${now}`, isNull(subscriptions.revokedAt)));
}

/**
 * Notes, on each athlete with Hop+ now, that the API saw them with it
 * (users.plus_seen_at), at most once per PLUS_SEEN_EVERY_MS each. Read
 * through the subscriptions, then each athlete by their ID.
 */
export async function notePlusSeen(db: Db, now: number) {
  await db
    .update(users)
    .set({ plusSeenAt: now })
    .where(
      and(
        inArray(users.id, subscribedIds(db, now)),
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
 * behind; the lapse notice timing allows for far more (see src/expiry.ts).
 */
export function plusGoneSinceSql(userId: string | SQLWrapper, t: number) {
  return sql`(not ${hasPlusSql(userId, t)} and coalesce((
    select seen.plus_seen_at from ${users} as seen where seen.id = ${userId}
  ), 0) <= ${t})`;
}

/**
 * SQL: this athlete's Hop+ ended by PLUS_LAPSE_CHANGE_AT, so what it kept
 * stays PLUS_LAPSE_DAYS_BEFORE_CHANGE (30) days after it ended, as Hop's
 * terms promised then. Judged as plusGoneSinceSql judges it, by the
 * subscriptions and by when the API last saw them with Hop+, so a refund,
 * an unpaid Stripe invoice or Hop+ moving to another Apple account can't
 * make Hop+ that lasted past the change look as if it ended before it, nor
 * the other way round. Hop+ that ended at the very moment of the change
 * counts as ended by it: the longer days. True for athletes who never had
 * Hop+ too, for whom it changes nothing.
 *
 * Delete from 14 February 2027 on (30 days after the change): by then Hop+
 * that ended by the change has had its 30 days, and the rule reads the same
 * without it (see lapsedSql in src/expiry.ts).
 */
export function plusEndedByLapseChangeSql(userId: string | SQLWrapper) {
  return plusGoneSinceSql(userId, PLUS_LAPSE_CHANGE_AT);
}

/**
 * The days everything Hop+ kept stays after it ends, for this athlete, as
 * the plan reports them (`highlights.graceDays`): 30 if their Hop+ ended,
 * or their current paid period (with any billing grace) ends, by
 * PLUS_LAPSE_CHANGE_AT; otherwise 15, as for anyone who never had Hop+.
 */
export async function plusLapseDays(db: Db, userId: string): Promise<number> {
  const row = await db
    .select({
      before: sql<number>`(
        (${users.plusSeenAt} is not null or exists (
          select 1 from ${subscriptions} where ${subscriptions.userId} = ${users.id}
        ))
        and ${plusEndedByLapseChangeSql(users.id)}
      )`,
    })
    .from(users)
    .where(eq(users.id, userId))
    .get();
  return row?.before ? PLUS_LAPSE_DAYS_BEFORE_CHANGE : PLUS_LAPSE_DAYS;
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
