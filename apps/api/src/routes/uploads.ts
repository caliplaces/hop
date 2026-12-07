import {
  type CreateUploadResult,
  completeUploadSchema,
  createUploadSchema,
  hopPassSchema,
  isAcceptableDeclaredType,
  MAX_ACTIVE_UPLOADS_PER_PASS,
  MAX_THUMBNAIL_BYTES,
  MAX_UPLOADS_PER_PASS,
  PART_BYTES,
  PENDING_RESERVATION_MS,
  PENDING_UPLOAD_MAX_MS,
  partCount,
  partLength,
  randomContributorName,
  type SignedPart,
  signPartsSchema,
  withMediaExtension,
} from "@hop/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { batchSql, type Db, getDb } from "../db";
import { type FileRow, files, hops, sends } from "../db/schema";
import type { AppEnv, Env } from "../env";
import { newId, randomToken, sha256Hex, signPayload, verifyPayload } from "../lib/crypto";
import { originalKey, removeFile, thumbnailKey } from "../lib/files";
import { BodyTooLargeError, clientIp, fail, readBodyCapped } from "../lib/http";
import { BLOCKED_MESSAGE, HOP_CLOSED_MESSAGE, HOP_PASS_TTL_MS, type HopPass } from "../lib/passes";
import { storageLimitSql } from "../lib/plans";
import { blockedSql, isBlocked, senderKey } from "../lib/senders";
import {
  failLimit,
  failSender,
  resumeRoomSql,
  senderProblem,
  sendLimitReached,
  sendLimitSql,
} from "../lib/sending";
import { SNIFF_BYTES, sniffMedia } from "../lib/sniff";
import { normalizeEtag, presignUploadPart } from "../lib/storage";
import { verifyTurnstile } from "../lib/turnstile";
import { validate } from "../lib/validate";
import { pushArrivals } from "../live";

/**
 * A finished upload's token still works this long, to attach its thumbnail
 * or retry its completion, and then answers as if the clip were gone.
 */
const THUMBNAIL_GRACE_MS = 60 * 60 * 1000;

const UPLOAD_EXPIRED = "This upload expired. Please upload the file again.";

/** Past its time to finish: it can't be kept going (PENDING_UPLOAD_MAX_MS). */
function expired(file: FileRow): boolean {
  return file.createdAt < Date.now() - PENDING_UPLOAD_MAX_MS;
}

async function rateLimited(env: Env, key: string): Promise<boolean> {
  const { success } = await env.UPLOAD_LIMITER.limit({ key });
  return !success;
}

/**
 * Resolves the file an upload token (Authorization: Bearer) grants access
 * to: while it uploads, and shortly after it finishes. Anything else, a clip
 * finished over an hour ago, held for a report or being removed, looks the
 * same as one that's gone, so whoever sent it can't use the token to tell
 * whether the athlete kept it.
 */
async function authorizeUpload(c: Context<AppEnv>, db: Db): Promise<FileRow | null> {
  const token = c.req.header("authorization")?.replace(/^Bearer\s+/i, "");
  const fileId = c.req.param("fileId");
  if (!token || !fileId) return null;
  const file = await db.select().from(files).where(eq(files.id, fileId)).get();
  if (!file || file.uploadTokenHash !== (await sha256Hex(token))) return null;
  const live =
    file.status === "pending" ||
    (file.status === "complete" && (file.completedAt ?? 0) >= Date.now() - THUMBNAIL_GRACE_MS);
  return live ? file : null;
}

/**
 * Keep (or re-take) a pending upload's quota reservation, atomically. A live
 * reservation is just refreshed. One that lapsed after an hour of inactivity
 * only comes back if the owner's quota still has room, so an old upload token
 * can't be used to slip past the quota later; and, from the app, if the
 * sender has a place free among their uploads under way, so idle uploads
 * can't come back past that limit (lib/sending.ts). Otherwise it says which
 * stood in the way. The Hop being full is also the answer for an upload no
 * longer pending.
 */
async function holdReservation(
  db: Db,
  file: FileRow,
): Promise<"held" | "hop_full" | "too_many_uploads"> {
  const now = Date.now();
  const activeSince = now - PENDING_RESERVATION_MS;
  const result = await db.run(sql`
    update ${files} set last_activity_at = ${now}
    where id = ${file.id} and status = 'pending' and (
      last_activity_at > ${activeSince}
      or (
        (
          select coalesce(sum(size), 0) from ${files}
          where owner_id = ${file.ownerId} and id != ${file.id}
            and (status = 'complete' or (status = 'pending' and last_activity_at > ${activeSince}))
        ) + ${file.size} <= ${storageLimitSql(file.ownerId, now)}
        and ${resumeRoomSql(file.id, now)}
      )
    )
  `);
  if (result.meta.changes === 1) return "held";
  const room = await db.get<{ free: number }>(sql`select ${resumeRoomSql(file.id, now)} as free`);
  return room?.free ? "hop_full" : "too_many_uploads";
}

/** Why an upload couldn't keep going, as holdReservation says it. */
function failHold(c: Context<AppEnv>, hold: "hop_full" | "too_many_uploads") {
  if (hold === "too_many_uploads") return failLimit(c, hold);
  return fail(c, 507, "hop_full", "This Hop is full right now.");
}

export const uploadRoutes = new Hono<AppEnv>()
  .post("/hops/:hopId/pass", validate("json", hopPassSchema), async (c) => {
    const ip = clientIp(c);
    if (await rateLimited(c.env, `pass:${ip}`)) {
      return fail(c, 429, "rate_limited", "Too many attempts. Try again in a minute.");
    }
    // Signed in, it's the account sending, and one Hop's team stopped
    // sending (routes/admin.ts) can't do it here either.
    const user = c.get("user");
    if (user && user.sendSuspendedAt !== null) return failSender(c, "sending_suspended");
    const hopId = c.req.param("hopId");
    const db = getDb(c.env.DB);
    const hop = await db.select().from(hops).where(eq(hops.id, hopId)).get();
    if (!hop) return fail(c, 404, "not_found");
    if (hop.status !== "open") return fail(c, 403, "hop_closed", HOP_CLOSED_MESSAGE);
    // Before the challenge is checked, so a blocked sender hears it at once.
    // Uploads check again: this is only the early word.
    const sender = await senderKey(c);
    if (await isBlocked(db, hop.ownerId, sender, user?.id ?? null)) {
      return fail(c, 403, "blocked", BLOCKED_MESSAGE);
    }

    if (!(await verifyTurnstile(c.env, c.req.valid("json").turnstileToken, ip, "upload"))) {
      return fail(c, 403, "turnstile_failed", "We couldn't verify you're human. Please try again.");
    }
    const exp = Date.now() + HOP_PASS_TTL_MS;
    const pass = await signPayload<HopPass>(c.env.SESSION_SECRET, {
      purpose: "hop-pass",
      exp,
      hopId,
      passId: randomToken(12),
      sender,
    });
    return c.json({ pass, expiresAt: exp });
  })

  .post("/hops/:hopId/uploads", validate("json", createUploadSchema), async (c) => {
    const hopId = c.req.param("hopId");
    const pass = await verifyPayload<HopPass>(
      c.env.SESSION_SECRET,
      c.req.header("x-hop-pass"),
      "hop-pass",
    );
    if (!pass || pass.hopId !== hopId) return fail(c, 403, "pass_required");

    // An app's pass (routes/send.ts) works only in that account's app
    // session, and only while the account may still send: each upload asks
    // again, as the account is read afresh with every request.
    const user = c.get("user");
    const account = typeof pass.account === "string" ? pass.account : null;
    if (account !== null) {
      if (user?.id !== account || c.get("sessionKind") !== "app") {
        return fail(c, 403, "pass_required");
      }
      const problem = senderProblem(user);
      if (problem) return failSender(c, problem);
    } else if (user && user.sendSuspendedAt !== null) {
      // Signed in on the website, it's the same account sending.
      return failSender(c, "sending_suspended");
    }

    const ip = clientIp(c);
    if (
      (await rateLimited(c.env, `upload:${ip}`)) ||
      (await rateLimited(c.env, `upload-hop:${hopId}`)) ||
      (account !== null && (await rateLimited(c.env, `upload-account:${account}`)))
    ) {
      return fail(c, 429, "rate_limited", "Slow down a little, then try again.");
    }

    const input = c.req.valid("json");
    if (!isAcceptableDeclaredType(input.type)) {
      return fail(c, 415, "unsupported_type", "Only videos and photos can be uploaded.");
    }

    const db = getDb(c.env.DB);
    const hop = await db.select().from(hops).where(eq(hops.id, hopId)).get();
    if (!hop) return fail(c, 404, "not_found");
    if (hop.status !== "open") return fail(c, 403, "hop_closed", HOP_CLOSED_MESSAGE);
    // Never made for one's own Hop; and a Hop never changes hands.
    if (account === hop.ownerId) return fail(c, 403, "pass_required");

    const now = Date.now();
    const activeSince = now - PENDING_RESERVATION_MS;

    // Soft per-pass limits: one solved challenge can't open unlimited uploads.
    const passUsage = await db
      .select({
        total: sql<number>`count(*)`,
        active: sql<number>`sum(case when ${files.status} = 'pending' and ${files.lastActivityAt} > ${activeSince} then 1 else 0 end)`,
      })
      .from(files)
      .where(eq(files.passId, pass.passId))
      .get();
    if (
      Number(passUsage?.total ?? 0) >= MAX_UPLOADS_PER_PASS ||
      Number(passUsage?.active ?? 0) >= MAX_ACTIVE_UPLOADS_PER_PASS
    ) {
      return fail(c, 429, "too_many_uploads", "Let the current uploads finish first.");
    }

    // Signed-in contributors are credited by their verified handle; anonymous
    // names can't start with "@" (enforced by the schema).
    const contributorName = user
      ? user.handle
        ? `@${user.handle}`
        : (user.name ?? randomContributorName())
      : (input.contributorName ?? randomContributorName());

    // The pass's sender, whatever cookie comes with the upload: dropping the
    // cookie can't make each upload a new sender, out of reach of a block.
    // An app's pass names an account and no browser.
    const sender = account !== null ? null : (pass.sender ?? (await senderKey(c)));
    const fileId = newId("fil");
    const r2Key = originalKey(hop.id, fileId);
    const uploadToken = randomToken();
    const parts = partCount(input.size);

    // Reserve quota atomically: the row is only inserted if the owner's stored
    // bytes plus actively uploading bytes still fit. From the app, the
    // sender's own limits are part of the same statement, and the upload goes
    // in their log in the same transaction, so uploads started at once can't
    // all take the last place.
    const reserve = sql`
      insert into ${files} (
        id, hop_id, owner_id, r2_key, original_name, mime, size, part_size, part_count,
        status, pass_id, upload_token_hash, contributor_name, contributor_user_id, note,
        uploader_ip_hash, sender_key, created_at, last_activity_at
      )
      select
        ${fileId}, ${hop.id}, ${hop.ownerId}, ${r2Key}, ${input.name},
        ${input.type || "application/octet-stream"}, ${input.size}, ${PART_BYTES}, ${parts},
        'pending', ${pass.passId}, ${await sha256Hex(uploadToken)}, ${contributorName},
        ${user?.id ?? null}, ${input.note || null}, ${await sha256Hex(`${c.env.SESSION_SECRET}:${ip}`)},
        ${sender}, ${now}, ${now}
      where (
        select coalesce(sum(size), 0) from ${files}
        where owner_id = ${hop.ownerId}
          and (status = 'complete' or (status = 'pending' and last_activity_at > ${activeSince}))
      ) + ${input.size} <= ${storageLimitSql(hop.ownerId, now)}
        -- Still open: closed, or its owner's account deleted, since it was read.
        and (select status from ${hops} where id = ${hop.id}) = 'open'
        -- And not from someone the owner blocked.
        and not ${blockedSql(hop.ownerId, sender, user?.id ?? null)}
        ${account !== null ? sql`and ${sendLimitSql(account, hop.ownerId, input.size, now)} is null returning id` : sql``}
    `;
    const reserved =
      account === null
        ? (await db.run(reserve)).meta.changes === 1
        : (
            await batchSql(c.env.DB, [
              reserve,
              sql`
                insert into ${sends} (file_id, sender_id, owner_id, size, created_at)
                select ${fileId}, ${account}, ${hop.ownerId}, ${input.size}, ${now}
                where exists (select 1 from ${files} where id = ${fileId})
              `,
            ])
          )[0]?.length === 1;
    if (!reserved) {
      if (await isBlocked(db, hop.ownerId, sender, user?.id ?? null)) {
        return fail(c, 403, "blocked", BLOCKED_MESSAGE);
      }
      const still = await db
        .select({ status: hops.status })
        .from(hops)
        .where(eq(hops.id, hop.id))
        .get();
      if (still?.status !== "open") return fail(c, 403, "hop_closed", HOP_CLOSED_MESSAGE);
      const limit =
        account !== null && (await sendLimitReached(db, account, hop.ownerId, input.size, now));
      if (limit) return failLimit(c, limit);
      return fail(c, 507, "hop_full", "This Hop is full right now.");
    }

    try {
      const multipart = await c.env.BUCKET.createMultipartUpload(r2Key, {
        customMetadata: { fileId },
      });
      await db
        .update(files)
        .set({ multipartUploadId: multipart.uploadId })
        .where(eq(files.id, fileId));
    } catch (error) {
      // Nothing started: not a place on the Hop, nor one of the sender's.
      await db.delete(files).where(eq(files.id, fileId));
      await db.delete(sends).where(eq(sends.fileId, fileId));
      throw error;
    }

    return c.json<CreateUploadResult>(
      { fileId, uploadToken, partSize: PART_BYTES, partCount: parts },
      201,
    );
  })

  .post("/uploads/:fileId/parts", validate("json", signPartsSchema), async (c) => {
    const db = getDb(c.env.DB);
    const file = await authorizeUpload(c, db);
    if (file?.status !== "pending" || !file.multipartUploadId) return fail(c, 404, "not_found");
    if (expired(file)) return fail(c, 410, "upload_expired", UPLOAD_EXPIRED);
    const { partNumbers } = c.req.valid("json");
    if (partNumbers.some((n) => n > file.partCount)) return fail(c, 400, "invalid_part");
    const hold = await holdReservation(db, file);
    if (hold !== "held") return failHold(c, hold);

    // Uploads already in flight may finish after a Hop is closed; closing only
    // stops new uploads from starting.
    const uploadId = file.multipartUploadId;
    const parts: SignedPart[] = await Promise.all(
      [...new Set(partNumbers)].map(async (partNumber) => ({
        partNumber,
        url: await presignUploadPart(
          c.env,
          file.r2Key,
          uploadId,
          partNumber,
          partLength(file.size, partNumber, file.partSize),
        ),
      })),
    );
    return c.json({ parts });
  })

  .post("/uploads/:fileId/complete", validate("json", completeUploadSchema), async (c) => {
    const db = getDb(c.env.DB);
    const file = await authorizeUpload(c, db);
    if (!file) return fail(c, 404, "not_found");
    // Idempotent: a retry after a lost response must not look like a failure.
    if (file.status === "complete") return c.json({ ok: true });
    if (file.status !== "pending" || !file.multipartUploadId) return fail(c, 404, "not_found");

    const parts = [...c.req.valid("json").parts].sort((a, b) => a.partNumber - b.partNumber);
    const expected =
      parts.length === file.partCount && parts.every((p, i) => p.partNumber === i + 1);
    if (!expected) return fail(c, 400, "missing_parts", "Some parts of the file are missing.");
    if (expired(file)) return fail(c, 410, "upload_expired", UPLOAD_EXPIRED);

    const hold = await holdReservation(db, file);
    if (hold !== "held") return failHold(c, hold);

    const multipart = c.env.BUCKET.resumeMultipartUpload(file.r2Key, file.multipartUploadId);
    const object = await multipart.complete(
      parts.map((p) => ({ partNumber: p.partNumber, etag: normalizeEtag(p.etag) })),
    );
    const completed = { ...file, multipartUploadId: null };

    if (object.size !== file.size) {
      await removeFile(c.env, db, completed);
      return fail(c, 400, "size_mismatch", "The uploaded file doesn't match its declared size.");
    }
    const head = await c.env.BUCKET.get(file.r2Key, { range: { offset: 0, length: SNIFF_BYTES } });
    const mime = head ? sniffMedia(new Uint8Array(await head.arrayBuffer()), object.size) : null;
    if (!mime) {
      await removeFile(c.env, db, completed);
      return fail(c, 415, "unsupported_type", "That file doesn't look like a video or photo.");
    }

    // The stored type and extension come from the bytes, never from the client.
    const now = Date.now();
    const finished = await db
      .update(files)
      .set({
        status: "complete",
        mime,
        originalName: withMediaExtension(file.originalName, mime),
        completedAt: now,
        lastActivityAt: now,
        multipartUploadId: null,
      })
      .where(and(eq(files.id, file.id), eq(files.status, "pending")))
      .returning({ id: files.id })
      .get();
    if (!finished) {
      // Cleanup claimed this upload while it was completing; don't leave the object behind.
      await c.env.BUCKET.delete(file.r2Key);
      return fail(c, 410, "upload_expired", UPLOAD_EXPIRED);
    }
    // After the response: the athlete's Live Activity counts the new clip.
    c.executionCtx.waitUntil(
      pushArrivals(c.env, file.hopId).catch((error) =>
        console.error("live activity: update failed", error),
      ),
    );
    return c.json({ ok: true });
  })

  .put("/uploads/:fileId/thumbnail", async (c) => {
    const db = getDb(c.env.DB);
    const file = await authorizeUpload(c, db);
    if (!file) return fail(c, 404, "not_found");
    if (c.req.header("content-type") !== "image/jpeg") return fail(c, 415, "unsupported_type");

    let body: Uint8Array;
    try {
      body = await readBodyCapped(c.req.raw, MAX_THUMBNAIL_BYTES);
    } catch (error) {
      if (error instanceof BodyTooLargeError) return fail(c, 413, "too_large");
      throw error;
    }
    if (sniffMedia(body.subarray(0, SNIFF_BYTES), body.byteLength) !== "image/jpeg") {
      return fail(c, 415, "unsupported_type");
    }
    const thumbKey = thumbnailKey(file);
    await c.env.BUCKET.put(thumbKey, body, { httpMetadata: { contentType: "image/jpeg" } });
    const attached = await db
      .update(files)
      .set({ thumbKey })
      .where(and(eq(files.id, file.id), inArray(files.status, ["pending", "complete"])))
      .returning({ id: files.id })
      .get();
    if (!attached) {
      // The upload was cancelled or cleaned up while the thumbnail was being written.
      await c.env.BUCKET.delete(thumbKey);
      return fail(c, 404, "not_found");
    }
    return c.json({ ok: true });
  })

  /**
   * Contributor cancelled before completing. From the app, the sender gets
   * its bytes back but it still counts as an upload started (lib/sending.ts),
   * so starting and cancelling uploads can't be used to measure, over and
   * over, how much room the athlete has left.
   */
  .delete("/uploads/:fileId", async (c) => {
    const db = getDb(c.env.DB);
    const file = await authorizeUpload(c, db);
    if (file?.status !== "pending") return fail(c, 404, "not_found");
    try {
      await removeFile(c.env, db, file);
    } finally {
      // Its bytes come back once it has stopped, even if removing what it
      // uploaded then failed (the cleanup finishes that, and a retried
      // cancel finds nothing pending). Still pending, it hasn't stopped.
      await db
        .update(sends)
        .set({ size: 0 })
        .where(
          and(
            eq(sends.fileId, file.id),
            sql`not exists (select 1 from ${files} where ${files.id} = ${file.id} and ${files.status} = 'pending')`,
          ),
        );
    }
    return c.json({ ok: true });
  });
