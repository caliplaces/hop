import type { HighlightsChange, InboxPage, PlanStatus } from "@hop/shared";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { getDb } from "../db";
import { files, hops, sessions, subscriptions, users } from "../db/schema";
import type { Env } from "../env";
import worker from "../index";
import { randomToken, sha256Hex } from "../lib/crypto";
import { createTestD1 } from "../test/d1";

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const T0 = Date.UTC(2026, 11, 1, 12);

let env: Env;
let db: ReturnType<typeof getDb>;
let token: string | null;

/** Alex, signed in to the app, and Blake, with a hop each. */
beforeEach(async () => {
  const DB = createTestD1();
  env = {
    DB,
    ENVIRONMENT: "production",
    APP_URL: "https://onmyhop.com",
    SESSION_SECRET: "test-secret",
  } as Env;
  db = getDb(DB);
  const now = Date.now();
  await db.insert(users).values([
    { id: "usr_a", oidcSub: "sub-a", handle: "alex", createdAt: now, updatedAt: now },
    { id: "usr_b", oidcSub: "sub-b", handle: "blake", createdAt: now, updatedAt: now },
  ]);
  await db.insert(hops).values([
    { id: "hop_a", ownerId: "usr_a", slug: "inbox", title: "Inbox", createdAt: now },
    { id: "hop_b", ownerId: "usr_b", slug: "inbox", title: "Inbox", createdAt: now },
  ]);
  token = `hs_${randomToken()}`;
  await db.insert(sessions).values({
    id: await sha256Hex(token),
    userId: "usr_a",
    kind: "app",
    createdAt: now,
    expiresAt: now + DAY,
  });
});

function call(path: string, init: RequestInit = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  return worker.fetch(new Request(`https://onmyhop.com/api${path}`, { ...init, headers }), env, {
    waitUntil: () => {},
    passThroughOnException: () => {},
  } as unknown as ExecutionContext);
}

const add = (ids: string[]) =>
  call("/me/highlights/add", { method: "POST", body: JSON.stringify({ ids }) });
const remove = (ids: string[]) =>
  call("/me/highlights/remove", { method: "POST", body: JSON.stringify({ ids }) });

let fileNumber = 0;
async function clip({
  owner = "usr_a",
  createdAt = T0,
  status = "complete" as "pending" | "complete" | "deleting",
  keptAt = null as number | null,
} = {}) {
  fileNumber += 1;
  const id = `fil_${String(fileNumber).padStart(3, "0")}`;
  await db.insert(files).values({
    id,
    hopId: owner === "usr_a" ? "hop_a" : "hop_b",
    ownerId: owner,
    r2Key: `hops/x/${id}`,
    originalName: "IMG.MOV",
    mime: "video/quicktime",
    size: 1000,
    partSize: 1000,
    partCount: 1,
    status,
    passId: "pass",
    uploadTokenHash: "x",
    createdAt,
    lastActivityAt: createdAt,
    completedAt: status === "pending" ? null : createdAt,
    keptAt,
  });
  return id;
}

/** Hop+ for Alex until `until`. */
async function plus(until = Date.now() + 30 * DAY, revokedAt: number | null = null) {
  await db.insert(subscriptions).values({
    originalTransactionId: `tx_${until}`,
    userId: "usr_a",
    productId: "hop_plus",
    environment: "Production",
    expiresAt: until,
    revokedAt,
    purchasedAt: until - 30 * DAY,
    signedAt: until - 30 * DAY,
    createdAt: until - 30 * DAY,
    updatedAt: until - 30 * DAY,
  });
}

const keptAt = async (id: string) =>
  (await db.select({ at: files.keptAt }).from(files).where(eq(files.id, id)).get())?.at;

describe("adding to Highlights", () => {
  it("keeps the athlete's own finished clips, and only those", async () => {
    await plus();
    const own = await clip();
    const uploading = await clip({ status: "pending" });
    const going = await clip({ status: "deleting" });
    const theirs = await clip({ owner: "usr_b" });
    const before = Date.now();

    const response = await add([own, uploading, going, theirs, "fil_nope"]);
    expect(response.status).toBe(200);
    expect(((await response.json()) as HighlightsChange).ids).toEqual([own]);
    expect(await keptAt(own)).toBeGreaterThanOrEqual(before);
    for (const id of [uploading, going, theirs]) expect(await keptAt(id)).toBeNull();
  });

  it("needs Hop+, and says so", async () => {
    const own = await clip();
    const response = await add([own]);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: "hop_plus_required" });
    expect(await keptAt(own)).toBeNull();
  });

  it("needs Hop+ now: not one that ended, or was refunded", async () => {
    await plus(Date.now() - MIN);
    await plus(Date.now() + 30 * DAY, Date.now() - MIN);
    const own = await clip();
    expect((await add([own])).status).toBe(403);
    expect(await keptAt(own)).toBeNull();
  });

  it("leaves a clip kept already where it was", async () => {
    await plus();
    const own = await clip({ keptAt: T0 });
    expect(((await (await add([own])).json()) as HighlightsChange).ids).toEqual([own]);
    expect(await keptAt(own)).toBe(T0);
  });

  it("takes at most 100 clips at once", async () => {
    await plus();
    const ids = Array.from({ length: 101 }, (_, i) => `fil_${i}`);
    expect((await add(ids)).status).toBe(400);
    expect((await add([])).status).toBe(400);
  });

  it("needs a signed-in athlete", async () => {
    const own = await clip();
    token = null;
    expect((await add([own])).status).toBe(401);
    expect((await remove([own])).status).toBe(401);
    expect((await call("/me/highlights")).status).toBe(401);
  });
});

describe("removing from Highlights", () => {
  it("puts clips back in just the inbox, the athlete's own", async () => {
    await plus();
    const own = await clip({ keptAt: T0 });
    const theirs = await clip({ owner: "usr_b", keptAt: T0 });
    const response = await remove([own, theirs]);
    expect(((await response.json()) as HighlightsChange).ids).toEqual([own]);
    expect(await keptAt(own)).toBeNull();
    expect(await keptAt(theirs)).toBe(T0);
  });

  it("can't be done once Hop+ has ended: Highlights stay as they were", async () => {
    await plus(Date.now() - DAY);
    const own = await clip({ keptAt: T0 });
    const response = await remove([own]);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: "hop_plus_required" });
    expect(await keptAt(own)).toBe(T0);
  });
});

describe("the Highlights page", () => {
  it("lists them newest first, a page at a time, with or without Hop+", async () => {
    const oldest = await clip({ createdAt: T0 - 2 * DAY, keptAt: T0 });
    const middle = await clip({ createdAt: T0 - DAY, keptAt: T0 });
    const newest = await clip({ createdAt: T0, keptAt: T0 });
    await clip({ createdAt: T0 + DAY });
    await clip({ createdAt: T0 + DAY, status: "deleting", keptAt: T0 });
    await clip({ owner: "usr_b", createdAt: T0 + DAY, keptAt: T0 });

    const first = (await (await call("/me/highlights?limit=2")).json()) as InboxPage;
    expect(first.files.map((file) => file.id)).toEqual([newest, middle]);
    expect(first.files.every((file) => file.kept)).toBe(true);
    expect(first.nextCursor).not.toBeNull();
    const next = (await (
      await call(`/me/highlights?limit=2&cursor=${encodeURIComponent(first.nextCursor ?? "")}`)
    ).json()) as InboxPage;
    expect(next.files.map((file) => file.id)).toEqual([oldest]);
    expect(next.nextCursor).toBeNull();
  });

  it("refuses a cursor that isn't one", async () => {
    expect((await call("/me/highlights?cursor=nope")).status).toBe(400);
  });
});

describe("the inbox", () => {
  it("says which clips are in Highlights", async () => {
    const kept = await clip({ createdAt: T0, keptAt: T0 });
    const not = await clip({ createdAt: T0 - DAY });
    const page = (await (await call("/me/files")).json()) as InboxPage;
    expect(page.files.map((file) => [file.id, file.kept])).toEqual([
      [kept, true],
      [not, false],
    ]);
  });
});

describe("the plan", () => {
  it("counts the athlete's Highlights, and says how long they outlast Hop+", async () => {
    await clip({ keptAt: T0 });
    await clip({ keptAt: T0 });
    await clip();
    await clip({ status: "deleting", keptAt: T0 });
    await clip({ owner: "usr_b", keptAt: T0 });
    const status = (await (await call("/me/plan")).json()) as PlanStatus;
    expect(status.highlights).toEqual({ clips: 2, graceDays: 15 });
  });
});
