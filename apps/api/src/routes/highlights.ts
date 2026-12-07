import { type HighlightsChange, highlightsSchema } from "@hop/shared";
import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { getDb, inJsonList } from "../db";
import { files, users } from "../db/schema";
import type { AppEnv } from "../env";
import { keptBy } from "../lib/files";
import { fail } from "../lib/http";
import { hasPlus, hasPlusSql } from "../lib/plans";
import { currentUser, requireUser } from "../lib/session";
import { validate } from "../lib/validate";
import { olderThan, PAGE_SIZE, toInboxPage } from "./me";

/**
 * Highlights: the clips an athlete chose to keep, across all their events.
 * Only their own finished clips, and only with Hop+. When Hop+ ends they can
 * still look at them, save and delete them, but not add or remove any, and
 * they go PLUS_LAPSE_DAYS later (or PLUS_LAPSE_DAYS_BEFORE_CHANGE, if Hop+
 * ended by PLUS_LAPSE_CHANGE_AT), as does everything Hop+ kept, never
 * without a notice that reached the athlete (see src/expiry.ts).
 */

const plusRequired = (c: Context) =>
  fail(c, 403, "hop_plus_required", "Highlights come with Hop+.");

export const highlightsRoutes = new Hono<AppEnv>()
  /** The athlete's Highlights, newest first, like the inbox: with or without Hop+. */
  .get(
    "/me/highlights",
    requireUser,
    validate(
      "query",
      z.object({
        cursor: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(PAGE_SIZE).optional(),
      }),
    ),
    async (c) => {
      const user = currentUser(c);
      const { cursor, limit = PAGE_SIZE } = c.req.valid("query");
      const before = olderThan(cursor);
      if (before === null) return fail(c, 400, "invalid_cursor");
      const rows = await getDb(c.env.DB)
        .select()
        .from(files)
        .where(and(keptBy(user.id), before))
        .orderBy(desc(files.createdAt), desc(files.id))
        .limit(limit + 1);
      return c.json(toInboxPage(rows, limit));
    },
  )

  /**
   * Adds clips to Highlights. Answers with those now in them: clips that
   * aren't the athlete's, or aren't finished, are left out.
   */
  .post("/me/highlights/add", requireUser, validate("json", highlightsSchema), async (c) => {
    const user = currentUser(c);
    const db = getDb(c.env.DB);
    const now = Date.now();
    if (!(await hasPlus(db, user.id, now))) return plusRequired(c);
    // Checked again in the same transaction: Hop+ ending (or refunded) since
    // it was checked above can't let a clip in.
    const withPlus = hasPlusSql(user.id, now);
    const [, kept] = await db.batch([
      // Seen with Hop+, so Highlights' grace counts from no sooner than now
      // (lib/plans.ts, plusGoneSinceSql), whatever happens to the subscription.
      db
        .update(users)
        .set({ plusSeenAt: sql`max(coalesce(${users.plusSeenAt}, 0), ${now})` })
        .where(and(eq(users.id, user.id), withPlus)),
      db
        .update(files)
        // Kept already: it keeps its place.
        .set({ keptAt: sql`coalesce(${files.keptAt}, ${now})` })
        .where(
          and(
            inJsonList(files.id, c.req.valid("json").ids),
            eq(files.ownerId, user.id),
            eq(files.status, "complete"),
            withPlus,
          ),
        )
        .returning({ id: files.id }),
    ]);
    return c.json<HighlightsChange>({ ids: kept.map((file) => file.id) });
  })

  /**
   * Takes clips out of Highlights, back to just their inbox. Answers with
   * those that were in them and now aren't. With Hop+ only: once it ends,
   * Highlights can't be changed, so they go together, as the athlete was told.
   */
  .post("/me/highlights/remove", requireUser, validate("json", highlightsSchema), async (c) => {
    const user = currentUser(c);
    const db = getDb(c.env.DB);
    const now = Date.now();
    if (!(await hasPlus(db, user.id, now))) return plusRequired(c);
    const removed = await db
      .update(files)
      .set({ keptAt: null })
      .where(
        and(
          inJsonList(files.id, c.req.valid("json").ids),
          eq(files.ownerId, user.id),
          isNotNull(files.keptAt),
          eq(files.status, "complete"),
          hasPlusSql(user.id, now),
        ),
      )
      .returning({ id: files.id });
    return c.json<HighlightsChange>({ ids: removed.map((file) => file.id) });
  });
