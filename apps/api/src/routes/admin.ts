import { normalizeHandle, type SendSuspension, sendSuspensionSchema } from "@hop/shared";
import { eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { getDb } from "../db";
import { users } from "../db/schema";
import type { AppEnv, Env } from "../env";
import { fail } from "../lib/http";
import { validate } from "../lib/validate";
import { adminStats } from "../stats";

/** Whether this account is one of Hop's team (ADMIN_USER_IDS). */
export function isAdmin(env: Env, userId: string): boolean {
  return (env.ADMIN_USER_IDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
    .includes(userId);
}

/**
 * Hop's team only. Anyone else, signed in or not, gets a plain 404, so the
 * endpoint doesn't even say it exists: before its body is read, too.
 */
const requireAdmin = createMiddleware<AppEnv>(async (c, next) => {
  const user = c.get("user");
  if (!user || !isAdmin(c.env, user.id)) return fail(c, 404, "not_found");
  c.header("cache-control", "no-store");
  await next();
});

export const adminRoutes = new Hono<AppEnv>()
  /** Hop's private stats page. */
  .get("/admin/stats", requireAdmin, async (c) => c.json(await adminStats(getDb(c.env.DB))))

  /**
   * Stops an account sending clips from the app, or lets it again
   * (routes/send.ts): its lookups, passes and uploads are refused with
   * `sending_suspended`. `:user` is the account's @handle, or else its ID
   * (usr_…): a handle may look like an ID, so the "@" says which.
   * Stopping keeps the time it first stopped.
   */
  .put(
    "/admin/users/:user/sending",
    requireAdmin,
    validate("json", sendSuspensionSchema),
    async (c) => {
      const who = c.req.param("user");
      const { suspended } = c.req.valid("json");
      const now = Date.now();
      const saved = await getDb(c.env.DB)
        .update(users)
        .set({
          sendSuspendedAt: suspended ? sql`coalesce(${users.sendSuspendedAt}, ${now})` : null,
          updatedAt: now,
        })
        .where(who.startsWith("@") ? eq(users.handle, normalizeHandle(who)) : eq(users.id, who))
        .returning({ id: users.id, handle: users.handle, sendSuspendedAt: users.sendSuspendedAt })
        .get();
      if (!saved) return fail(c, 404, "not_found");
      // The record of who did it, in the Worker's logs.
      console.log(
        `admin: ${c.get("user")?.id} ${suspended ? "suspended" : "restored"} sending for ${saved.id}`,
      );
      return c.json<SendSuspension>(saved);
    },
  );
