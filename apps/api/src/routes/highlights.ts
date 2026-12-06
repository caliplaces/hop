import { type HighlightsChange, highlightsSchema } from "@hop/shared";
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { getDb } from "../db";
import { files } from "../db/schema";
import type { AppEnv } from "../env";
import { fail } from "../lib/http";
import { hasPlus, hasPlusSql } from "../lib/plans";
import { currentUser, requireUser } from "../lib/session";
import { validate } from "../lib/validate";
import { olderThan, PAGE_SIZE, toInboxPage } from "./me";

/**
 * Highlights: the clips an athlete chose to keep, across all their events.
 * Only their own finished clips, and only with Hop+. When Hop+ ends they can
 * still look at them, save and delete them, but not add or remove any, and
 * they go HIGHLIGHTS_GRACE_DAYS later, never without a notice that reached
 * the athlete (see src/expiry.ts).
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
      // Read through files_kept_idx.
      const rows = await getDb(c.env.DB)
        .select()
        .from(files)
        .where(
          and(
            eq(files.ownerId, user.id),
            isNotNull(files.keptAt),
            eq(files.status, "complete"),
            before,
          ),
        )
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
    const kept = await db
      .update(files)
      // Kept already: it keeps its place.
      .set({ keptAt: sql`coalesce(${files.keptAt}, ${now})` })
      .where(
        and(
          inArray(files.id, c.req.valid("json").ids),
          eq(files.ownerId, user.id),
          eq(files.status, "complete"),
          // Again in the same statement: Hop+ ending (or refunded) since it
          // was checked can't let a clip in.
          hasPlusSql(user.id, now),
        ),
      )
      .returning({ id: files.id });
    return c.json<HighlightsChange>({ ids: kept.map((file) => file.id) });
  })

  /**
   * Takes clips out of Highlights, back to just their inbox. Answers with
   * those now out of them. With Hop+ only: once it ends, Highlights can't be
   * changed, so they go together, as the athlete was told.
   */
  .post("/me/highlights/remove", requireUser, validate("json", highlightsSchema), async (c) => {
    const user = currentUser(c);
    const db = getDb(c.env.DB);
    const now = Date.now();
    if (!(await hasPlus(db, user.id, now))) return plusRequired(c);
    const ids = c.req.valid("json").ids;
    const removed = await db
      .update(files)
      .set({ keptAt: null })
      .where(
        and(
          inArray(files.id, ids),
          eq(files.ownerId, user.id),
          eq(files.status, "complete"),
          hasPlusSql(user.id, now),
        ),
      )
      .returning({ id: files.id });
    return c.json<HighlightsChange>({ ids: removed.map((file) => file.id) });
  });
