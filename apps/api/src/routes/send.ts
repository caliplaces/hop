import {
  HANDLE_PATTERN,
  normalizeHandle,
  type SendPass,
  type SendRecipient,
  sendLookupSchema,
  sendPassSchema,
} from "@hop/shared";
import { and, eq } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { type Db, getDb } from "../db";
import { type HopRow, hops, type UserRow } from "../db/schema";
import type { AppEnv } from "../env";
import { randomToken, signPayload } from "../lib/crypto";
import { clientIp, fail, ipRateKey } from "../lib/http";
import { BLOCKED_MESSAGE, HOP_CLOSED_MESSAGE, HOP_PASS_TTL_MS, type HopPass } from "../lib/passes";
import { hasPlus } from "../lib/plans";
import { isBlocked } from "../lib/senders";
import { failLimit, failSender, passLimitReached, senderProblem } from "../lib/sending";
import { currentUser } from "../lib/session";
import { validate } from "../lib/validate";
import { findUserByHandle } from "./auth";
import { toPublicOwner } from "./public";

/**
 * Sending clips from the apps to another athlete, by their @handle or the
 * QR code of their page or one of their events. There's no Turnstile in an
 * app, so the sender is a signed-in account instead, held to limits
 * (lib/sending.ts), and always named to the athlete. The athlete's storage
 * pays, as it does for clips sent from the website.
 *
 * The app looks the athlete up, then asks for a pass: the same kind the
 * website gets, which the upload routes (uploads.ts) take as they are. The
 * pass names the account, so only that account's app session can use it,
 * and its uploads are credited to the account and blocked by account.
 * Everything checked here is checked again for each upload.
 */

const NOT_FOUND = "There's nobody on Hop with that handle.";

/** The app, signed in: a website session can't send this way. */
const requireAppSender = createMiddleware<AppEnv>(async (c, next) => {
  const user = c.get("user");
  if (!user) return fail(c, 401, "unauthorized", "Sign in to continue.");
  if (c.get("sessionKind") !== "app") {
    return fail(c, 403, "app_only", "Send clips from the Hop app.");
  }
  const problem = senderProblem(user);
  if (problem) return failSender(c, problem);
  // Per account, and per network behind it, before anything is looked up.
  const [account, network] = await Promise.all([
    c.env.SEND_LIMITER.limit({ key: `send:${user.id}` }),
    c.env.SEND_IP_LIMITER.limit({ key: `send-ip:${ipRateKey(clientIp(c))}` }),
  ]);
  if (!account.success || !network.success) {
    return fail(c, 429, "rate_limited", "Too many tries. Try again in a minute.");
  }
  await next();
});

type Found = { ok: true; owner: UserRow; hop: HopRow } | { ok: false; response: Response };

/**
 * The athlete with exactly this handle, and the Hop clips would go to: the
 * event named, which must be theirs, or else their current one. Never a
 * search, a prefix or a name: who's on Hop can't be browsed from here.
 * Accounts that were deleted, or never took a handle, aren't found.
 */
async function findRecipient(
  c: Context<AppEnv>,
  db: Db,
  sender: UserRow,
  input: { handle: string; event?: string },
): Promise<Found> {
  const handle = normalizeHandle(input.handle);
  const owner = HANDLE_PATTERN.test(handle) ? await findUserByHandle(db, handle) : undefined;
  if (!owner || owner.deletedAt || !owner.activeHopId) {
    return { ok: false, response: fail(c, 404, "not_found", NOT_FOUND) };
  }
  if (owner.id === sender.id) {
    return {
      ok: false,
      response: fail(c, 400, "self_send", "That's you. Pick someone else to send clips to."),
    };
  }
  // As the website says it, before anything about their Hops.
  if (await isBlocked(db, owner.id, null, sender.id)) {
    return { ok: false, response: fail(c, 403, "blocked", BLOCKED_MESSAGE) };
  }
  const hop = await db
    .select()
    .from(hops)
    .where(
      input.event
        ? and(eq(hops.ownerId, owner.id), eq(hops.slug, input.event))
        : and(eq(hops.ownerId, owner.id), eq(hops.id, owner.activeHopId)),
    )
    .get();
  if (!hop) {
    return {
      ok: false,
      response: input.event
        ? fail(c, 404, "event_not_found", "That event isn't on their Hop.")
        : fail(c, 404, "not_found", NOT_FOUND),
    };
  }
  return { ok: true, owner, hop };
}

export const sendRoutes = new Hono<AppEnv>()
  .use("/me/send/*", requireAppSender)

  /**
   * Who a handle (or QR code) belongs to, as their page shows them, and
   * whether they can take clips right now.
   */
  .get("/me/send/to/:handle", validate("query", sendLookupSchema), async (c) => {
    const db = getDb(c.env.DB);
    const found = await findRecipient(c, db, currentUser(c), {
      handle: c.req.param("handle"),
      event: c.req.valid("query").event,
    });
    if (!found.ok) return found.response;
    const { owner, hop } = found;
    return c.json<SendRecipient>({
      owner: toPublicOwner(owner, await hasPlus(db, owner.id)),
      hop: { id: hop.id, slug: hop.slug, title: hop.title, status: hop.status },
      canReceive: hop.status === "open",
    });
  })

  /** A pass to send this athlete clips, into the Hop the lookup showed. */
  .post("/me/send/pass", validate("json", sendPassSchema), async (c) => {
    const sender = currentUser(c);
    const db = getDb(c.env.DB);
    const found = await findRecipient(c, db, sender, c.req.valid("json"));
    if (!found.ok) return found.response;
    const { owner, hop } = found;
    if (hop.status !== "open") return fail(c, 403, "hop_closed", HOP_CLOSED_MESSAGE);
    // An early word: each upload is held to the limits as it starts.
    const limit = await passLimitReached(db, sender.id, owner.id, Date.now());
    if (limit) return failLimit(c, limit);

    const expiresAt = Date.now() + HOP_PASS_TTL_MS;
    const pass = await signPayload<HopPass>(c.env.SESSION_SECRET, {
      purpose: "hop-pass",
      exp: expiresAt,
      hopId: hop.id,
      passId: randomToken(12),
      account: sender.id,
    });
    return c.json<SendPass>({ pass, expiresAt, hopId: hop.id });
  });
