import { PLUS_LAPSE_CHANGE_AT, PLUS_LAPSE_CHANGE_DATE } from "@hop/shared";
import { and, count, eq, gt, inArray, isNull, lte, type SQLWrapper, sql } from "drizzle-orm";
import { type Db, getDb } from "./db";
import { subscriptions, termsNotices, users } from "./db/schema";
import { ResendError, type SendResult, sendEmail } from "./email/send";
import { emailableSql, normalizeAddress } from "./email/suppressions";
import { plusLapseChangeEmail } from "./email/terms-change";
import type { Env } from "./env";
import { sha256Hex } from "./lib/crypto";
import { hasPlusSql, subscribedIds } from "./lib/plans";

/**
 * Emails about a change to Hop's terms. The terms promise, under
 * "Changes": "If these terms change in a way that matters to you, Hop
 * tells you by email at least 30 days before."
 *
 * The change now: from PLUS_LAPSE_CHANGE_AT (15 January 2027), when Hop+
 * ends, what it kept stays 15 days instead of 30 (src/expiry.ts). It
 * matters to everyone with Hop+, paid up or in Apple's or Stripe's billing
 * grace, so each of them with an address Hop may email (as for expiry
 * notices: verified, not deleted, not one Hop stopped emailing) gets one
 * email about it. Hop+ that ends before the change keeps the 30 days.
 *
 * It goes out with the five-minute email jobs, and only until SEND_BY,
 * NOTICE_DAYS before the change: checked before each email, so a late
 * release, or a run still going at the deadline, never gives anyone less
 * than 30 days. Past it nothing is sent, and until the change every run
 * logs an error if someone who had Hop+ by then wasn't told: the change
 * then has to move to a later date, and be released again.
 *
 * Each athlete is told once. They're claimed in terms_notices (one row per
 * athlete and change) before the email goes, only if it hasn't gone and no
 * other run holds it, so overlapping runs can't both send it. The email's
 * idempotency key is fixed for the athlete, change and address, so trying
 * again after an answer that never came can't send it twice: tries back
 * off from 5 minutes to an hour, and stop 23 hours after the first, while
 * Resend still remembers the key.
 *
 * Delete this, the email and the job in index.ts from 14 February 2027 on,
 * with the rest of the change (see PLUS_LAPSE_DAYS_BEFORE_CHANGE). Keep
 * terms_notices for the next change: its rows say who was told of which.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long before a change the terms promise to email about it. */
export const NOTICE_DAYS = 30;
/**
 * Names this change in terms_notices, and in its emails' keys: from its
 * date, so if the date moves, everyone is told the new one.
 */
export const VERSION = `${new Date(PLUS_LAPSE_CHANGE_AT).toISOString().slice(0, 10)}-plus-lapse`;
/** The last moment its email may go… */
export const SEND_BY = PLUS_LAPSE_CHANGE_AT - NOTICE_DAYS * DAY_MS;
/**
 * …so none starts later than this before it, in case it waits its turn
 * behind other emails (email/send.ts), or Resend is slow to take it.
 */
export const SEND_MARGIN_MS = 60 * 1000;
/** A failed try is tried again after this, then twice as long each time… */
const FIRST_RETRY_MS = 5 * 60 * 1000;
/** …up to this… */
const MAX_RETRY_MS = 60 * 60 * 1000;
/** …until this long after the first: Resend forgets a key after 24 hours. */
const GIVE_UP_AFTER_MS = 23 * 60 * 60 * 1000;
/** A run trying an email holds it this long: well over a run, and a send's timeout. */
const LEASE_MS = 10 * 60 * 1000;
/** A run stops starting new sends after this, so runs five minutes apart rarely overlap. */
const RUN_BUDGET_MS = 3 * 60 * 1000;
const PAGE = 25;

/**
 * SQL: this athlete has no email about the change that went, or that's
 * being tried, or that was given up on. Matches the claim's conditions, so
 * whoever it lists, a run can claim.
 */
function unsent(userId: SQLWrapper, now: number) {
  return sql`not exists (
    select 1 from ${termsNotices} as notice
    where notice.user_id = ${userId}
      and notice.version = ${VERSION}
      and (notice.sent_at is not null
        or notice.next_attempt_at > ${now}
        or notice.first_attempt_at <= ${now - GIVE_UP_AFTER_MS})
  )`;
}

type Options = { now?: number; budgetMs?: number };

/** Sends the email about the change to whoever is due it, until SEND_BY. */
export async function announceTermsChange(
  env: Env,
  { now = Date.now(), budgetMs = RUN_BUDGET_MS }: Options = {},
): Promise<void> {
  if (now >= PLUS_LAPSE_CHANGE_AT) return;
  const db = getDb(env.DB);
  const started = Date.now();
  /** Whether an email started now still reaches Resend by SEND_BY. */
  const inTime = () => now + (Date.now() - started) <= SEND_BY - SEND_MARGIN_MS;

  let sent = 0;
  let failed = 0;
  let stop = false;
  /** Each athlete is tried at most once a run, whatever the next page says. */
  const tried = new Set<string>();
  while (!stop && Date.now() - started < budgetMs) {
    // Read through the subscriptions, then each athlete by their ID.
    const page = await db
      .select({ id: users.id })
      .from(users)
      .where(
        and(
          inArray(users.id, subscribedIds(db, now)),
          emailableSql(users.id),
          unsent(users.id, now),
        ),
      )
      .limit(PAGE);
    const fresh = page.filter(({ id }) => !tried.has(id));
    if (fresh.length === 0) break;

    for (const { id } of fresh) {
      // Nothing is even claimed past the deadline.
      if (!inTime() || Date.now() - started >= budgetMs) {
        stop = true;
        break;
      }
      tried.add(id);
      const outcome = await sendOne(env, db, id, now, inTime);
      if (outcome === "sent") sent++;
      if (outcome === "failed") failed++;
      if (outcome === "slow down") failed++;
      // Past the deadline, or Resend's rate limit: the next run carries on.
      if (outcome === "late" || outcome === "slow down") {
        stop = true;
        break;
      }
    }
  }
  if (sent || failed) console.log(`terms: sent ${sent}, failed ${failed}`);
  if (!inTime()) await warnIfLate(db, now);
}

/** One try at one athlete's email: claimed, sent, and marked. */
async function sendOne(
  env: Env,
  db: Db,
  userId: string,
  now: number,
  inTime: () => boolean,
): Promise<"sent" | "skipped" | "late" | "failed" | "slow down"> {
  // Claimed, or left alone: another run holds it, it went, it was given up
  // on, or the athlete no longer has Hop+ or an address Hop may email.
  const claimed = await db
    .insert(termsNotices)
    .select(
      db
        .select({
          userId: users.id,
          version: sql<string>`${VERSION}`.as("version"),
          attempts: sql<number>`1`.as("attempts"),
          firstAttemptAt: sql<number>`${now}`.as("first_attempt_at"),
          nextAttemptAt: sql<number>`${now + LEASE_MS}`.as("next_attempt_at"),
          sentAt: sql<number | null>`null`.as("sent_at"),
          emailId: sql<string | null>`null`.as("email_id"),
        })
        .from(users)
        .where(and(eq(users.id, userId), hasPlusSql(users.id, now), emailableSql(users.id))),
    )
    .onConflictDoUpdate({
      target: [termsNotices.userId, termsNotices.version],
      set: { attempts: sql`${termsNotices.attempts} + 1`, nextAttemptAt: now + LEASE_MS },
      setWhere: and(
        isNull(termsNotices.sentAt),
        lte(termsNotices.nextAttemptAt, now),
        gt(termsNotices.firstAttemptAt, now - GIVE_UP_AFTER_MS),
      ),
    })
    .returning()
    .get();
  if (!claimed) return "skipped";
  // Read again with the same checks as the claim: a sign-in in between can
  // change the address, and an unverified one isn't emailed.
  const user = await db
    .select({ email: users.email })
    .from(users)
    .where(and(eq(users.id, userId), emailableSql(users.id)))
    .get();
  if (!user?.email) return "skipped";

  const ofIt = and(
    eq(termsNotices.userId, userId),
    eq(termsNotices.version, VERSION),
    isNull(termsNotices.sentAt),
  );
  try {
    const email = await plusLapseChangeEmail({ appUrl: env.APP_URL });
    // Checked again just before it goes: the claim, the address and the
    // email take a moment.
    if (!inTime()) return "late";
    let result: SendResult;
    try {
      result = await sendEmail(env, {
        ...email,
        to: user.email,
        idempotencyKey: `terms/${VERSION}/${userId}/${await sha256Hex(normalizeAddress(user.email))}`,
        category: "terms",
      });
    } catch (error) {
      // The key was already used for an email that differed (its wording
      // changed in a release meanwhile): that earlier one went out.
      if (!(error instanceof ResendError && error.code === "invalid_idempotent_request")) {
        throw error;
      }
      result = { status: "sent", emailId: null };
    }
    // Not emailed: Hop stopped emailing the address since it was claimed.
    // It's left held, and no run lists it again while that lasts.
    if (result.status === "suppressed") return "skipped";
    await db.update(termsNotices).set({ sentAt: now, emailId: result.emailId }).where(ofIt);
    return "sent";
  } catch (error) {
    const wait = Math.min(FIRST_RETRY_MS * 2 ** (claimed.attempts - 1), MAX_RETRY_MS);
    await db
      .update(termsNotices)
      .set({ nextAttemptAt: now + wait })
      .where(ofIt);
    // Never log the address.
    const reason = error instanceof ResendError ? `${error.status} ${error.code}` : error;
    if (now + wait > claimed.firstAttemptAt + GIVE_UP_AFTER_MS) {
      console.error("terms: email didn't get through, giving up", userId, reason);
    } else {
      console.error("terms: email failed, will retry", userId, reason);
    }
    return error instanceof ResendError && error.status === 429 ? "slow down" : "failed";
  }
}

/**
 * Past SEND_BY: logs an error if anyone who had Hop+ by then, and still
 * has it and an address Hop may email, wasn't told of the change. Nothing
 * more can be sent: the change has to move.
 */
async function warnIfLate(db: Db, now: number) {
  const hadPlusBy = db
    .select({ id: subscriptions.userId })
    .from(subscriptions)
    .where(lte(subscriptions.createdAt, SEND_BY));
  const untold = await db
    .select({ athletes: count() })
    .from(users)
    .where(
      and(
        inArray(users.id, subscribedIds(db, now)),
        inArray(users.id, hadPlusBy),
        emailableSql(users.id),
        sql`not exists (
          select 1 from ${termsNotices} as notice
          where notice.user_id = ${users.id}
            and notice.version = ${VERSION}
            and notice.sent_at is not null
        )`,
      ),
    )
    .get();
  const athletes = untold?.athletes ?? 0;
  if (athletes === 0) return;
  console.error(
    `terms: it's past ${new Date(SEND_BY).toISOString()}, ${NOTICE_DAYS} days before the change on ${PLUS_LAPSE_CHANGE_DATE}, and athletes with Hop+ not emailed about it: ${athletes}. Nothing more is sent. Move PLUS_LAPSE_CHANGE_AT (packages/shared) later, and release again.`,
  );
}
