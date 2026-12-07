import {
  MIN_FILE_BYTES,
  PENDING_RESERVATION_MS,
  SEND_ACTIVE_UPLOADS,
  SEND_BYTES_PER_DAY,
  SEND_FILES_PER_DAY,
  SEND_PER_RECIPIENT_BYTES_PER_DAY,
  SEND_PER_RECIPIENT_FILES_PER_DAY,
  SEND_UPLOADS_PER_HOUR,
  SEND_WINDOW_MS,
} from "@hop/shared";
import { type SQL, sql } from "drizzle-orm";
import type { Context } from "hono";
import type { Db } from "../db";
import { files, sends, type UserRow } from "../db/schema";
import type { AppEnv } from "../env";
import { fail } from "./http";

/**
 * Sending clips from the apps: who may, and how much. See routes/send.ts
 * and "Sending from the app" in the README.
 */

const HOUR_MS = 60 * 60 * 1000;

/** Why a signed-in account can't send from the app. */
export type SenderProblem = "sending_suspended" | "email_unverified" | "handle_required";

/**
 * Whether this account may send clips from the app: not stopped by Hop's
 * team, with an email address its sign-in provider verified, and a handle,
 * which is how the athlete sees who sent them clips. (Deleted accounts
 * can't sign in at all: lib/session.ts.)
 */
export function senderProblem(user: UserRow): SenderProblem | null {
  if (user.sendSuspendedAt !== null) return "sending_suspended";
  if (!user.emailVerified) return "email_unverified";
  if (!user.handle) return "handle_required";
  return null;
}

const SENDER_MESSAGES: Record<SenderProblem, string> = {
  sending_suspended:
    "Your account can't send clips right now. Write to hello@onmyhop.com if you think this is a mistake.",
  email_unverified: "Verify your email address to send clips, then sign in again.",
  handle_required: "Pick your handle first, so people can see who sent them clips.",
};

export function failSender(c: Context<AppEnv>, problem: SenderProblem) {
  return fail(c, 403, problem, SENDER_MESSAGES[problem]);
}

/** Which of the sender's limits a new upload would go past. */
export type SendLimit =
  | "send_limit_day"
  | "send_limit_recipient"
  | "send_limit_hour"
  | "too_many_uploads";

const LIMIT_MESSAGES: Record<SendLimit, string> = {
  send_limit_day: "You've sent as many clips as you can today. Try again tomorrow.",
  send_limit_recipient: "You've sent them as many clips as you can today. Try again tomorrow.",
  send_limit_hour: "You've sent a lot of clips in the last hour. Try again a little later.",
  too_many_uploads: "Let the current uploads finish first.",
};

export function failLimit(c: Context<AppEnv>, limit: SendLimit) {
  return fail(c, 429, limit, LIMIT_MESSAGES[limit]);
}

/**
 * SQL: the first of the sender's limits that an upload of `size` bytes to
 * `ownerId` would go past, or null if it fits. Counts their log of uploads
 * started from the app (`sends`) over the last day, read through
 * sends_sender_idx, and which of those are still uploading (by each
 * upload's ID). One still uploading counts however long ago it started, so
 * holding uploads open can't add a day's worth of reserved storage each day.
 * `active: false` leaves out uploads under way, for a pass, which can wait
 * for them.
 *
 * One expression, both for the upload's own insert (so two at once can't
 * both take the last place) and for saying which limit it was.
 */
export function sendLimitSql(
  senderId: string,
  ownerId: string,
  size: number,
  now: number,
  { active = true } = {},
): SQL<SendLimit | null> {
  const usage = sql`
    select
      count(*) as day_files,
      coalesce(sum(${sends.size}), 0) as day_bytes,
      coalesce(sum(${sends.createdAt} > ${now - HOUR_MS}), 0) as hour_files,
      coalesce(sum(${sends.ownerId} = ${ownerId}), 0) as recipient_files,
      coalesce(sum(case when ${sends.ownerId} = ${ownerId} then ${sends.size} else 0 end), 0) as recipient_bytes,
      coalesce(sum(uploading.status = 'pending' and uploading.last_activity_at > ${now - PENDING_RESERVATION_MS}), 0) as active
    from ${sends}
      -- Left: a clip the athlete deleted still counts, as nothing uploading.
      left join ${files} as uploading on uploading.id = ${sends.fileId}
    where ${sends.senderId} = ${senderId}
      and (${sends.createdAt} > ${now - SEND_WINDOW_MS} or uploading.status = 'pending')
  `;
  return sql<SendLimit | null>`(select case
      when day_files >= ${SEND_FILES_PER_DAY} or day_bytes + ${size} > ${SEND_BYTES_PER_DAY}
        then 'send_limit_day'
      when recipient_files >= ${SEND_PER_RECIPIENT_FILES_PER_DAY}
        or recipient_bytes + ${size} > ${SEND_PER_RECIPIENT_BYTES_PER_DAY}
        then 'send_limit_recipient'
      when hour_files >= ${SEND_UPLOADS_PER_HOUR} then 'send_limit_hour'
      when ${active ? 1 : 0} and active >= ${SEND_ACTIVE_UPLOADS} then 'too_many_uploads'
    end from (${usage}))`;
}

/** The limit an upload of `size` bytes would go past, or null. */
export async function sendLimitReached(
  db: Db,
  senderId: string,
  ownerId: string,
  size: number,
  now: number,
  options?: { active?: boolean },
): Promise<SendLimit | null> {
  const row = await db.get<{ limit: SendLimit | null }>(
    sql`select ${sendLimitSql(senderId, ownerId, size, now, options)} as "limit"`,
  );
  return row?.limit ?? null;
}

/**
 * SQL: whether this upload may be under way again after idling, as far as
 * its sender's limit on uploads under way at once goes: true if fewer than
 * that many of their other uploads are. An upload is idle after an hour
 * without activity and then stops counting, so without this, idle uploads
 * coming back could add to the ones started since. Always true for the
 * website's uploads, which aren't in the log. Reads the log through its
 * primary key and sends_sender_idx, and each upload by its ID.
 */
export function resumeRoomSql(fileId: string, now: number): SQL {
  return sql`(
    select count(*) from ${sends}
      -- Cross, and the unary +, keep SQLite on the sender's own rows first,
      -- never every upload under way on Hop by the status index.
      cross join ${files} as uploading on uploading.id = ${sends.fileId}
    where ${sends.senderId} = (select sender_id from ${sends} where file_id = ${fileId})
      and ${sends.fileId} != ${fileId}
      and +uploading.status = 'pending'
      and +uploading.last_activity_at > ${now - PENDING_RESERVATION_MS}
  ) < ${SEND_ACTIVE_UPLOADS}`;
}

/** Whether there's room for even the smallest clip, as a pass checks. */
export function passLimitReached(db: Db, senderId: string, ownerId: string, now: number) {
  return sendLimitReached(db, senderId, ownerId, MIN_FILE_BYTES, now, { active: false });
}
