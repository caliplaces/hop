import {
  MIN_FILE_BYTES,
  PENDING_UPLOAD_MAX_MS,
  PLANS,
  type PublicHop,
  SEND_BYTES_PER_DAY,
  SEND_FILES_PER_DAY,
  SEND_PER_RECIPIENT_BYTES_PER_DAY,
  SEND_PER_RECIPIENT_FILES_PER_DAY,
  SEND_UPLOADS_PER_HOUR,
  type SendPass,
  type SendRecipient,
} from "@hop/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup } from "../cron";
import { getDb } from "../db";
import { blockKeys, blocks, devices, files, hops, sends, sessions, users } from "../db/schema";
import type { Env } from "../env";
import worker from "../index";
import { deleteAccount } from "../lib/accounts";
import { forgetProviderToken } from "../lib/apns";
import { randomToken, sha256Hex, signPayload, verifyPayload } from "../lib/crypto";
import type { HopPass } from "../lib/passes";
import { announceNewClips } from "../notify";
import { createTestD1, type SqliteValue } from "../test/d1";
import { createTestR2 } from "../test/r2";

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const GiB = 1024 * 1024 * 1024;
const IP = "203.0.113.7";

let env: Env;
let db: ReturnType<typeof getDb>;
/** Every statement run, to check SQLite's plans for them. */
let queries: [string, SqliteValue[]][];
/** Makes the next statement matching it fail, as D1 sometimes does. */
let failQuery: RegExp | null;
/** Which limiters let the next request through, and the keys each was asked about. */
let allow: Record<"send" | "sendIp" | "upload", boolean>;
let limited: Record<"send" | "sendIp" | "upload", string[]>;
/** App sessions: Sam sends; Alex and Bea receive. */
let sam: string;
let bea: string;
/** Sam's website session (a cookie). */
let samWeb: string;

const limiter = (name: keyof typeof allow) =>
  ({
    limit: async ({ key }: { key: string }) => {
      limited[name].push(key);
      return { success: allow[name] };
    },
  }) as RateLimit;

async function appSession(userId: string) {
  const token = `hs_${randomToken()}`;
  await db.insert(sessions).values({
    id: await sha256Hex(token),
    userId,
    kind: "app",
    createdAt: Date.now(),
    expiresAt: Date.now() + DAY,
  });
  return token;
}

/**
 * Sam (sending), Alex (receiving: their standing Hop, an open event and a
 * closed one), Bea (receiving too), Nia (no handle), Uma (email not
 * verified) and Dora (deleted, her handle kept).
 */
beforeEach(async () => {
  queries = [];
  failQuery = null;
  const DB = createTestD1({
    onQuery: (query, params) => {
      if (failQuery?.test(query)) {
        failQuery = null;
        throw new Error("D1_ERROR: the database is busy");
      }
      queries.push([query, params]);
    },
  });
  allow = { send: true, sendIp: true, upload: true };
  limited = { send: [], sendIp: [], upload: [] };
  env = {
    DB,
    BUCKET: createTestR2().bucket,
    ENVIRONMENT: "production",
    APP_URL: "https://onmyhop.com",
    SESSION_SECRET: "test-secret",
    ADMIN_USER_IDS: "usr_admin",
    SEND_LIMITER: limiter("send"),
    SEND_IP_LIMITER: limiter("sendIp"),
    UPLOAD_LIMITER: limiter("upload"),
  } as Env;
  db = getDb(DB);
  const now = Date.now();
  const person = (id: string, extra: Partial<typeof users.$inferInsert>) => ({
    id,
    oidcSub: `sub-${id}`,
    email: `${id}@example.com`,
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
    ...extra,
  });
  await db.insert(users).values([
    person("usr_s", { handle: "sam", activeHopId: "hop_s", name: "Sam Sender" }),
    person("usr_a", {
      handle: "alex",
      activeHopId: "hop_a",
      name: "Alex Realname",
      displayName: "Alex",
      color: "mint",
      avatarKey: "avatars/AAAAAAAAAAAAAAAAAAAAAA.jpg",
    }),
    person("usr_b", { handle: "bea", activeHopId: "hop_b" }),
    person("usr_n", { name: "Nia Nohandle" }),
    person("usr_u", { handle: "uma", activeHopId: "hop_u", emailVerified: false }),
    // Her current Hop still set, as a request finishing late can leave it
    // until the cleanup erases her again (lib/accounts.ts).
    person("usr_d", {
      handle: "dora",
      activeHopId: "hop_d",
      deletedAt: now,
      email: null,
      emailVerified: false,
    }),
    person("usr_admin", { handle: "team" }),
  ]);
  await db.insert(hops).values([
    { id: "hop_s", ownerId: "usr_s", slug: "inbox", title: "Main", createdAt: now },
    { id: "hop_a", ownerId: "usr_a", slug: "inbox", title: "Main", createdAt: now },
    { id: "hop_e", ownerId: "usr_a", slug: "street-kings", title: "Street Kings", createdAt: now },
    {
      id: "hop_c",
      ownerId: "usr_a",
      slug: "old-jam",
      title: "Old Jam",
      status: "closed",
      createdAt: now,
    },
    { id: "hop_b", ownerId: "usr_b", slug: "inbox", title: "Main", createdAt: now },
    { id: "hop_bj", ownerId: "usr_b", slug: "bea-jam", title: "Bea's Jam", createdAt: now },
    { id: "hop_u", ownerId: "usr_u", slug: "inbox", title: "Main", createdAt: now },
    {
      id: "hop_d",
      ownerId: "usr_d",
      slug: "inbox",
      title: "Main",
      status: "closed",
      createdAt: now,
    },
  ]);
  sam = await appSession("usr_s");
  bea = await appSession("usr_b");
  samWeb = randomToken();
  await db.insert(sessions).values({
    id: await sha256Hex(samWeb),
    userId: "usr_s",
    kind: "web",
    createdAt: now,
    expiresAt: now + DAY,
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type As = { token?: string | null; cookie?: string; ip?: string; headers?: Record<string, string> };

function call(path: string, init: RequestInit = {}, as: As = {}) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "cf-connecting-ip": as.ip ?? IP,
    ...as.headers,
  };
  const token = as.token === undefined ? sam : as.token;
  if (token) headers.authorization = `Bearer ${token}`;
  if (as.cookie) headers.cookie = `hop_session=${as.cookie}`;
  return worker.fetch(new Request(`https://onmyhop.com/api${path}`, { ...init, headers }), env, {
    waitUntil: () => {},
    passThroughOnException: () => {},
  } as unknown as ExecutionContext);
}

const lookup = (handle: string, event?: string, as?: As) =>
  call(
    `/me/send/to/${encodeURIComponent(handle)}${event ? `?event=${encodeURIComponent(event)}` : ""}`,
    {},
    as,
  );

const askPass = (handle: string, event?: string, as?: As) =>
  call("/me/send/pass", { method: "POST", body: JSON.stringify({ handle, event }) }, as);

/** A pass for Sam to send to `handle`, as the app gets it. */
async function pass(handle = "alex", event?: string): Promise<SendPass> {
  const response = await askPass(handle, event);
  expect(response.status).toBe(200);
  return (await response.json()) as SendPass;
}

function upload(
  hopId: string,
  withPass: string,
  { size = 5_000_000, as }: { size?: number; as?: As } = {},
) {
  return call(
    `/hops/${hopId}/uploads`,
    {
      method: "POST",
      body: JSON.stringify({ name: "IMG_0001.MOV", size, type: "video/quicktime" }),
    },
    { ...as, headers: { "x-hop-pass": withPass, ...as?.headers } },
  );
}

/** Starts an upload from Sam's app to `handle`; its response. */
async function send(handle = "alex", size?: number) {
  const { pass: p, hopId } = await pass(handle);
  return upload(hopId, p, { size });
}

type Started = { fileId: string; uploadToken: string };

/** Calls one of an upload's own routes, with its token. */
const withToken = (started: Started, path: string, init: RequestInit) =>
  call(`/uploads/${started.fileId}${path}`, init, { token: started.uploadToken });
const signParts = (started: Started) =>
  withToken(started, "/parts", { method: "POST", body: JSON.stringify({ partNumbers: [1] }) });
const finish = (started: Started) =>
  withToken(started, "/complete", {
    method: "POST",
    body: JSON.stringify({ parts: [{ partNumber: 1, etag: "etag" }] }),
  });
const cancel = (started: Started) => withToken(started, "", { method: "DELETE" });

/** Gives R2's S3 settings, which signing an upload's parts needs. */
function withR2() {
  env = {
    ...env,
    R2_ACCOUNT_ID: "test",
    R2_ACCESS_KEY_ID: "test",
    R2_SECRET_ACCESS_KEY: "test",
    R2_BUCKET_NAME: "hop",
  };
}

const body = async (response: Response) => (await response.json()) as Record<string, unknown>;
const pending = () => db.select().from(files).where(eq(files.status, "pending"));
const logged = () => db.select().from(sends);

let sentNumber = 0;
/** Sam's log of earlier sends, `count` of `size` bytes each, sent `ago` ago. */
async function sent(count: number, { to = "usr_a", size = MIN_FILE_BYTES, ago = 2 * HOUR } = {}) {
  const at = Date.now() - ago;
  const rows = Array.from({ length: count }, () => ({
    fileId: `fil_sent_${++sentNumber}`,
    senderId: "usr_s",
    ownerId: to,
    size,
    createdAt: at,
  }));
  for (let i = 0; i < rows.length; i += 15) await db.insert(sends).values(rows.slice(i, i + 15));
}

describe("who can send", () => {
  it("needs the app, signed in", async () => {
    expect((await lookup("alex", undefined, { token: null })).status).toBe(401);
    expect((await askPass("alex", undefined, { token: null })).status).toBe(401);
    const web = { token: null, cookie: samWeb };
    for (const response of [
      await lookup("alex", undefined, web),
      await askPass("alex", undefined, web),
    ]) {
      expect(response.status).toBe(403);
      expect(await body(response)).toMatchObject({ error: "app_only" });
    }
  });

  it("needs a verified email address", async () => {
    const uma = await appSession("usr_u");
    for (const response of [
      await lookup("alex", undefined, { token: uma }),
      await askPass("alex", undefined, { token: uma }),
    ]) {
      expect(response.status).toBe(403);
      expect(await body(response)).toMatchObject({ error: "email_unverified" });
    }
  });

  it("needs a handle, so the athlete sees who sent them clips", async () => {
    const nia = await appSession("usr_n");
    for (const response of [
      await lookup("alex", undefined, { token: nia }),
      await askPass("alex", undefined, { token: nia }),
    ]) {
      expect(response.status).toBe(403);
      expect(await body(response)).toMatchObject({ error: "handle_required" });
    }
  });

  it("isn't for an account Hop's team stopped sending", async () => {
    await db.update(users).set({ sendSuspendedAt: Date.now() }).where(eq(users.id, "usr_s"));
    for (const response of [await lookup("alex"), await askPass("alex")]) {
      expect(response.status).toBe(403);
      expect(await body(response)).toMatchObject({ error: "sending_suspended" });
    }
  });

  it("checks who's sending before anything about who they send to", async () => {
    await db.update(users).set({ sendSuspendedAt: Date.now() }).where(eq(users.id, "usr_s"));
    expect(await body(await lookup("nobody-here"))).toMatchObject({ error: "sending_suspended" });
    expect(limited.send).toEqual([]);
  });
});

describe("looking someone up", () => {
  it("shows exactly what their page shows anyone, and where clips would go", async () => {
    const response = await lookup("alex");
    expect(response.status).toBe(200);
    const found = (await response.json()) as SendRecipient;
    expect(found).toEqual({
      owner: {
        handle: "alex",
        name: "Alex",
        color: "mint",
        avatarUrl: "/api/avatars/AAAAAAAAAAAAAAAAAAAAAA.jpg",
        hopPlus: false,
      },
      hop: { id: "hop_a", slug: "inbox", title: "Main", status: "open" },
      canReceive: true,
    });
    // The same as the page itself, which anyone can open.
    const page = (await (await call("/h/alex", {}, { token: null })).json()) as PublicHop;
    expect(found.owner).toEqual(page.owner);
    expect(found.hop).toEqual({
      id: page.id,
      slug: page.slug,
      title: page.title,
      status: page.status,
    });
  });

  it("takes the handle as people type it", async () => {
    for (const typed of ["@alex", "Alex", " @ALEX "]) {
      const response = await lookup(typed);
      expect(response.status).toBe(200);
      expect(((await response.json()) as SendRecipient).owner.handle).toBe("alex");
    }
  });

  it("finds exact handles only: no prefixes, patterns, names or IDs", async () => {
    const answers = [];
    for (const typed of ["ale", "alexx", "al%", "al_x", "a*", "Alex Realname", "usr_a", "%", " "]) {
      const response = await lookup(typed);
      answers.push([typed, response.status, await body(response)]);
    }
    for (const [, status, answer] of answers) {
      expect(status).toBe(404);
      expect(answer).toEqual({
        error: "not_found",
        message: "There's nobody on Hop with that handle.",
      });
    }
  });

  it("doesn't find deleted accounts or accounts without a handle, and says it as for anyone unknown", async () => {
    const unknown = await body(await lookup("nobody"));
    for (const typed of ["dora", "nia", "usr_n"]) {
      const response = await lookup(typed);
      expect(response.status).toBe(404);
      expect(await body(response)).toEqual(unknown);
    }
    expect((await askPass("dora")).status).toBe(404);
  });

  it("won't send to yourself, for now", async () => {
    for (const response of [await lookup("sam"), await askPass("@Sam")]) {
      expect(response.status).toBe(400);
      expect(await body(response)).toMatchObject({ error: "self_send" });
    }
  });

  it("tells a blocked sender as the website does, without who or why", async () => {
    await db.insert(blocks).values({
      id: "blk_1",
      ownerId: "usr_a",
      contributorUserId: "usr_s",
      label: "@sam",
      createdAt: Date.now(),
    });
    for (const response of [
      await lookup("alex"),
      await lookup("alex", "street-kings"),
      // Not even whether an event exists.
      await lookup("alex", "no-such-event"),
      await askPass("alex"),
      await askPass("alex", "street-kings"),
    ]) {
      expect(response.status).toBe(403);
      expect(await body(response)).toEqual({
        error: "blocked",
        message: "You can't send clips to this Hop.",
      });
    }
    // Only Alex blocked Sam.
    expect((await lookup("bea")).status).toBe(200);
  });

  it("says whether they can receive right now", async () => {
    await db.update(hops).set({ status: "closed" }).where(eq(hops.id, "hop_a"));
    const response = await lookup("alex");
    expect(response.status).toBe(200);
    expect(await body(response)).toMatchObject({
      hop: { id: "hop_a", status: "closed" },
      canReceive: false,
    });
    const refused = await askPass("alex");
    expect(refused.status).toBe(403);
    expect(await body(refused)).toMatchObject({ error: "hop_closed" });
  });

  it("finds the event a QR code names: theirs, and open to send to", async () => {
    const event = await lookup("alex", "street-kings");
    expect(await body(event)).toMatchObject({
      hop: { id: "hop_e", slug: "street-kings", title: "Street Kings", status: "open" },
      canReceive: true,
    });
    expect(await body(await lookup("alex", "STREET-KINGS"))).toMatchObject({
      hop: { id: "hop_e" },
    });
    expect((await pass("alex", "street-kings")).hopId).toBe("hop_e");

    expect(await body(await lookup("alex", "old-jam"))).toMatchObject({ canReceive: false });
    expect(await body(await askPass("alex", "old-jam"))).toMatchObject({ error: "hop_closed" });

    // Another athlete's event isn't theirs.
    for (const response of [await lookup("alex", "bea-jam"), await askPass("alex", "bea-jam")]) {
      expect(response.status).toBe(404);
      expect(await body(response)).toMatchObject({ error: "event_not_found" });
    }
    expect((await lookup("bea", "bea-jam")).status).toBe(200);
  });

  it("is rate limited per account, and per network as a backstop", async () => {
    await lookup("alex", undefined, { ip: "2001:db8:1:2:3:4:5:6" });
    expect(limited.send).toEqual(["send:usr_s"]);
    expect(limited.sendIp).toEqual(["send-ip:2001:db8:1:2::/64"]);

    allow.send = false;
    expect(await body(await lookup("alex"))).toMatchObject({ error: "rate_limited" });
    expect((await askPass("alex")).status).toBe(429);
    allow = { send: true, sendIp: false, upload: true };
    expect((await lookup("alex")).status).toBe(429);
    expect((await askPass("alex")).status).toBe(429);
  });
});

describe("the pass", () => {
  it("is the website's kind of pass, for that Hop, naming the account", async () => {
    const before = Date.now();
    const { pass: p, hopId, expiresAt } = await pass("alex");
    expect(hopId).toBe("hop_a");
    expect(expiresAt).toBeGreaterThanOrEqual(before + 2 * HOUR);
    const payload = await verifyPayload<HopPass>(env.SESSION_SECRET, p, "hop-pass");
    expect(payload).toMatchObject({ hopId: "hop_a", account: "usr_s" });
    expect(payload?.sender).toBeUndefined();
  });

  it("starts uploads credited to the account, as when signed in on the website", async () => {
    const { pass: p, hopId } = await pass("alex");
    const response = await upload(hopId, p);
    expect(response.status).toBe(201);
    const [file] = await pending();
    expect(file).toMatchObject({
      hopId: "hop_a",
      ownerId: "usr_a",
      contributorName: "@sam",
      contributorUserId: "usr_s",
      senderKey: null,
    });
    expect(await logged()).toEqual([
      expect.objectContaining({
        fileId: file?.id,
        senderId: "usr_s",
        ownerId: "usr_a",
        size: 5_000_000,
      }),
    ]);
    // No browser key is handed out to the app.
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(limited.upload).toContain("upload-account:usr_s");
  });

  it("works only in the app session of the account it was made for", async () => {
    const { pass: p, hopId } = await pass("bea");
    for (const as of [
      { token: null },
      { token: null, cookie: samWeb },
      { token: await appSession("usr_a") },
    ]) {
      const response = await upload(hopId, p, { as });
      expect(response.status).toBe(403);
      expect(await body(response)).toMatchObject({ error: "pass_required" });
    }
    expect(await pending()).toEqual([]);
    expect((await upload(hopId, p)).status).toBe(201);
  });

  it("works only for its own Hop", async () => {
    const forMain = await pass("alex");
    const forEvent = await pass("alex", "street-kings");
    for (const [hopId, p] of [
      ["hop_e", forMain.pass],
      ["hop_b", forMain.pass],
      ["hop_s", forMain.pass],
      ["hop_a", forEvent.pass],
    ] as const) {
      const response = await upload(hopId, p);
      expect(response.status).toBe(403);
      expect(await body(response)).toMatchObject({ error: "pass_required" });
    }
    expect(await pending()).toEqual([]);
  });

  it("can't be changed or made up", async () => {
    const { pass: p } = await pass("alex");
    const [payload = "", signature] = p.split(".");
    const forged = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
    const retarget = btoa(JSON.stringify({ ...forged, hopId: "hop_b" }))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    expect((await upload("hop_b", `${retarget}.${signature}`)).status).toBe(403);
    const made = await signPayload<HopPass>("another-secret", {
      ...forged,
      exp: Date.now() + HOUR,
    });
    expect((await upload("hop_a", made)).status).toBe(403);
    // Nor a pass for one's own Hop, which this server never signs.
    const own = await signPayload<HopPass>(env.SESSION_SECRET, {
      ...forged,
      hopId: "hop_s",
      exp: Date.now() + HOUR,
    });
    expect((await upload("hop_s", own)).status).toBe(403);
    expect(await pending()).toEqual([]);
  });

  it("is gone with the account", async () => {
    const { pass: p, hopId } = await pass("alex");
    await deleteAccount(db, "usr_s");
    expect((await upload(hopId, p)).status).toBe(403);
    expect(await pending()).toEqual([]);
  });
});

describe("each upload checks again", () => {
  /** Changes something after the pass, then tries an upload under it. */
  async function uploadAfter(change: () => Promise<unknown>) {
    const { pass: p, hopId } = await pass("alex");
    await change();
    const response = await upload(hopId, p);
    expect(await pending()).toEqual([]);
    expect(await logged()).toEqual([]);
    return { status: response.status, ...(await body(response)) };
  }

  it("that the account isn't stopped from sending", async () => {
    expect(
      await uploadAfter(() =>
        db.update(users).set({ sendSuspendedAt: Date.now() }).where(eq(users.id, "usr_s")),
      ),
    ).toMatchObject({ status: 403, error: "sending_suspended" });
  });

  it("that its email address is still verified", async () => {
    expect(
      await uploadAfter(() =>
        db.update(users).set({ emailVerified: false }).where(eq(users.id, "usr_s")),
      ),
    ).toMatchObject({ status: 403, error: "email_unverified" });
  });

  it("that the athlete hasn't blocked them since", async () => {
    expect(
      await uploadAfter(() =>
        db.insert(blocks).values({
          id: "blk_1",
          ownerId: "usr_a",
          contributorUserId: "usr_s",
          createdAt: Date.now(),
        }),
      ),
    ).toEqual({ status: 403, error: "blocked", message: "You can't send clips to this Hop." });
  });

  it("that the Hop is still open", async () => {
    expect(
      await uploadAfter(() =>
        db.update(hops).set({ status: "closed" }).where(eq(hops.id, "hop_a")),
      ),
    ).toMatchObject({ status: 403, error: "hop_closed" });
  });

  it("that the athlete still has an account", async () => {
    expect(await uploadAfter(() => deleteAccount(db, "usr_a"))).toMatchObject({
      status: 403,
      error: "hop_closed",
    });
  });

  it("the block, in the same statement that reserves its place", async () => {
    const { pass: p, hopId } = await pass("alex");
    // The block lands after the upload's first check, as its batch runs.
    const raw = env.DB;
    let blocked = false;
    env.DB = new Proxy(raw, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver);
        if (key === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            if (!blocked) {
              blocked = true;
              await getDb(raw).insert(blocks).values({
                id: "blk_late",
                ownerId: "usr_a",
                contributorUserId: "usr_s",
                createdAt: Date.now(),
              });
            }
            return (value as (s: D1PreparedStatement[]) => unknown).call(target, statements);
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const response = await upload(hopId, p);
    expect(blocked).toBe(true);
    expect(response.status).toBe(403);
    expect(await getDb(raw).select().from(files)).toEqual([]);
    expect(await getDb(raw).select().from(sends)).toEqual([]);
  });
});

describe("the sender's limits", () => {
  it("allow so many uploads an hour", async () => {
    const { pass: p, hopId } = await pass("alex");
    await sent(SEND_UPLOADS_PER_HOUR - 1, { to: "usr_b", ago: 30 * MIN });
    expect((await upload(hopId, p)).status).toBe(201);
    const refused = await upload(hopId, p);
    expect(refused.status).toBe(429);
    expect(await body(refused)).toMatchObject({ error: "send_limit_hour" });
    expect(await body(await askPass("alex"))).toMatchObject({ error: "send_limit_hour" });
    // An hour on, those count only for the day.
    await db.update(sends).set({ createdAt: Date.now() - HOUR - MIN });
    expect((await upload(hopId, p)).status).toBe(201);
  });

  it("allow so many uploads a day, counting the last 24 hours", async () => {
    const toBea = await pass("bea");
    // Spread over others, so only the day's total is at its limit.
    for (const to of ["usr_u", "usr_n", "usr_admin"]) {
      await sent(SEND_PER_RECIPIENT_FILES_PER_DAY, { to, ago: 20 * HOUR });
    }
    await sent(SEND_FILES_PER_DAY - 3 * SEND_PER_RECIPIENT_FILES_PER_DAY - 1, {
      to: "usr_d",
      ago: 3 * HOUR,
    });
    expect((await send("alex")).status).toBe(201);
    const refused = await upload(toBea.hopId, toBea.pass);
    expect(refused.status).toBe(429);
    expect(await body(refused)).toMatchObject({ error: "send_limit_day" });
    expect(await body(await askPass("bea"))).toMatchObject({ error: "send_limit_day" });
    // Sends older than a day don't count.
    await db
      .update(sends)
      .set({ createdAt: Date.now() - DAY - MIN })
      .where(eq(sends.ownerId, "usr_u"));
    expect((await upload(toBea.hopId, toBea.pass)).status).toBe(201);
  });

  it("allow so many bytes a day, and no more", async () => {
    const recipientRoom = SEND_PER_RECIPIENT_BYTES_PER_DAY;
    // Spread over others, so only the day's total is near its limit.
    const others = ["usr_b", "usr_u", "usr_n", "usr_admin"];
    for (const to of others) await sent(1, { to, size: recipientRoom - GiB, ago: 3 * HOUR });
    const room = SEND_BYTES_PER_DAY - others.length * (recipientRoom - GiB);
    expect(room).toBeGreaterThan(MIN_FILE_BYTES);
    const over = await send("alex", room + 1);
    expect(over.status).toBe(429);
    expect(await body(over)).toMatchObject({ error: "send_limit_day" });
    expect((await send("alex", room)).status).toBe(201);
    expect(await body(await askPass("alex"))).toMatchObject({ error: "send_limit_day" });
  });

  it("allow so many uploads under way at once, across every recipient", async () => {
    const toAlex = await pass("alex");
    const toBea = await pass("bea");
    for (let i = 0; i < 3; i++) {
      expect((await upload(toAlex.hopId, toAlex.pass)).status).toBe(201);
      expect((await upload(toBea.hopId, toBea.pass)).status).toBe(201);
    }
    const refused = await upload(toAlex.hopId, toAlex.pass);
    expect(refused.status).toBe(429);
    expect(await body(refused)).toMatchObject({ error: "too_many_uploads" });
    // A pass can still be had meanwhile: it waits for them.
    expect((await askPass("alex", "street-kings")).status).toBe(200);
    // Uploads idle for over an hour aren't under way.
    await db.update(files).set({ lastActivityAt: Date.now() - HOUR - MIN });
    expect((await upload(toAlex.hopId, toAlex.pass)).status).toBe(201);
  });

  it("keep idle uploads from coming back past the six under way", async () => {
    withR2();
    const toAlex = await pass("alex");
    const idle: Started[] = [];
    for (let i = 0; i < 6; i++) {
      const response = await upload(toAlex.hopId, toAlex.pass);
      expect(response.status).toBe(201);
      idle.push((await response.json()) as Started);
    }
    // An hour without activity: no longer under way, so six more can start.
    await db.update(files).set({ lastActivityAt: Date.now() - HOUR - MIN });
    const toBea = await pass("bea");
    const busy: Started[] = [];
    for (let i = 0; i < 6; i++) {
      const response = await upload(toBea.hopId, toBea.pass);
      expect(response.status).toBe(201);
      busy.push((await response.json()) as Started);
    }
    // While those are, the idle ones can't come back, to sign parts or finish.
    const [first] = idle;
    const [done] = busy;
    if (!first || !done) throw new Error("no uploads");
    const refused = await signParts(first);
    expect(refused.status).toBe(429);
    expect(await body(refused)).toMatchObject({ error: "too_many_uploads" });
    expect(await body(await finish(first))).toMatchObject({ error: "too_many_uploads" });
    // Once one of them stops, there's a place again.
    expect((await cancel(done)).status).toBe(200);
    expect((await signParts(first)).status).toBe(200);
    expect(await body(await signParts(idle[1] as Started))).toMatchObject({
      error: "too_many_uploads",
    });
  });

  it("allow so many uploads to one athlete a day, whoever else they send to", async () => {
    const { pass: p, hopId } = await pass("alex");
    await sent(SEND_PER_RECIPIENT_FILES_PER_DAY - 1, { to: "usr_a" });
    expect((await upload(hopId, p)).status).toBe(201);
    const refused = await upload(hopId, p);
    expect(refused.status).toBe(429);
    expect(await body(refused)).toMatchObject({ error: "send_limit_recipient" });
    expect(await body(await askPass("alex"))).toMatchObject({ error: "send_limit_recipient" });
    // Events of theirs too.
    expect(await body(await askPass("alex", "street-kings"))).toMatchObject({
      error: "send_limit_recipient",
    });
    expect((await send("bea")).status).toBe(201);
  });

  it("allow so many bytes to one athlete a day: half a free plan", async () => {
    expect(SEND_PER_RECIPIENT_BYTES_PER_DAY).toBe(PLANS.free.storageBytes / 2);
    await sent(1, { to: "usr_a", size: SEND_PER_RECIPIENT_BYTES_PER_DAY - GiB });
    const over = await send("alex", GiB + 1);
    expect(over.status).toBe(429);
    expect(await body(over)).toMatchObject({ error: "send_limit_recipient" });
    expect((await send("alex", GiB)).status).toBe(201);
    expect((await send("bea", GiB)).status).toBe(201);
  });

  it("can't be beaten by starting uploads at once", async () => {
    const { pass: p, hopId } = await pass("alex");
    await sent(SEND_PER_RECIPIENT_FILES_PER_DAY - 1, { to: "usr_a" });
    const responses = await Promise.all([upload(hopId, p), upload(hopId, p), upload(hopId, p)]);
    expect(responses.map((response) => response.status).sort()).toEqual([201, 429, 429]);
    expect(await pending()).toHaveLength(1);
  });

  it("don't give anything back when the athlete deletes clips, so the sender can't tell", async () => {
    const { pass: p, hopId } = await pass("alex");
    await sent(SEND_PER_RECIPIENT_FILES_PER_DAY - 1, { to: "usr_a" });
    expect((await upload(hopId, p)).status).toBe(201);
    // Every clip Sam sent is gone from Alex's Hop.
    await db.delete(files);
    expect(await body(await upload(hopId, p))).toMatchObject({ error: "send_limit_recipient" });
    expect(await body(await askPass("alex"))).toMatchObject({ error: "send_limit_recipient" });
  });

  it("give back the bytes of an upload the sender cancelled before it finished", async () => {
    const { pass: p, hopId } = await pass("alex");
    await sent(1, { to: "usr_a", size: SEND_PER_RECIPIENT_BYTES_PER_DAY - 2 * GiB });
    const started = (await (await upload(hopId, p, { size: GiB })).json()) as Started;
    expect(await body(await upload(hopId, p, { size: GiB + 1 }))).toMatchObject({
      error: "send_limit_recipient",
    });
    expect((await cancel(started)).status).toBe(200);
    expect((await upload(hopId, p, { size: GiB + 1 })).status).toBe(201);
  });

  it("give back a cancelled upload's bytes even when removing what it uploaded fails", async () => {
    const { pass: p, hopId } = await pass("alex");
    await sent(1, { to: "usr_a", size: SEND_PER_RECIPIENT_BYTES_PER_DAY - 2 * GiB });
    const started = (await (await upload(hopId, p, { size: GiB })).json()) as Started;
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(env.BUCKET, "delete").mockRejectedValueOnce(new Error("R2 is down"));
    expect((await cancel(started)).status).toBe(500);
    // It stopped all the same: a retry finds nothing to cancel, and its bytes are back.
    expect((await cancel(started)).status).toBe(404);
    expect(await logged()).toContainEqual(
      expect.objectContaining({ fileId: started.fileId, size: 0 }),
    );
    expect((await upload(hopId, p, { size: GiB + 1 })).status).toBe(201);
  });

  it("keep counting the bytes of an upload a failed cancel didn't stop, until one does", async () => {
    const { pass: p, hopId } = await pass("alex");
    await sent(1, { to: "usr_a", size: SEND_PER_RECIPIENT_BYTES_PER_DAY - 2 * GiB });
    const started = (await (await upload(hopId, p, { size: GiB })).json()) as Started;
    vi.spyOn(console, "error").mockImplementation(() => {});
    // The write that stops it fails: it's still under way, so still counted.
    failQuery = /^update "files" set "status" = case/;
    expect((await cancel(started)).status).toBe(500);
    expect(await logged()).toContainEqual(
      expect.objectContaining({ fileId: started.fileId, size: GiB }),
    );
    expect(await body(await upload(hopId, p, { size: GiB + 1 }))).toMatchObject({
      error: "send_limit_recipient",
    });
    // Cancelled again, it stops, and its bytes come back.
    expect((await cancel(started)).status).toBe(200);
    expect((await upload(hopId, p, { size: GiB + 1 })).status).toBe(201);
  });

  it("still count a cancelled upload as one started, so it can't measure the athlete's room again and again", async () => {
    const { pass: p, hopId } = await pass("alex");
    await sent(SEND_PER_RECIPIENT_FILES_PER_DAY - 1, { to: "usr_a" });
    const started = (await (await upload(hopId, p)).json()) as Started;
    expect((await cancel(started)).status).toBe(200);
    expect(await body(await upload(hopId, p))).toMatchObject({ error: "send_limit_recipient" });
    expect(await logged()).toContainEqual(
      expect.objectContaining({ fileId: started.fileId, size: 0 }),
    );
  });

  it("keep counting an upload still under way, however long ago it started", async () => {
    const { pass: p, hopId } = await pass("alex");
    expect((await upload(hopId, p, { size: 5 * GiB })).status).toBe(201);
    // Two days on, and kept going a part at a time: still holding its place.
    const then = Date.now() - 2 * DAY;
    await db.update(sends).set({ createdAt: then });
    await db.update(files).set({ createdAt: then });
    expect(await body(await upload(hopId, p, { size: 3 * GiB }))).toMatchObject({
      error: "send_limit_recipient",
    });
    // Finished, it's a send from two days ago.
    await db.update(files).set({ status: "complete", completedAt: then });
    expect((await upload(hopId, p, { size: 3 * GiB })).status).toBe(201);
  });

  it("can't be got round by keeping an upload going: it has a day to finish", async () => {
    withR2();
    const started = (await (await send("alex")).json()) as Started;
    expect((await signParts(started)).status).toBe(200);
    await db.update(files).set({ createdAt: Date.now() - PENDING_UPLOAD_MAX_MS - MIN });
    for (const response of [await signParts(started), await finish(started)]) {
      expect(response.status).toBe(410);
      expect(await body(response)).toMatchObject({ error: "upload_expired" });
    }
  });

  it("don't count an upload that never started on our side", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    env.BUCKET = {
      createMultipartUpload: async () => {
        throw new Error("R2 is having a moment");
      },
    } as unknown as R2Bucket;
    expect((await send("alex")).status).toBe(500);
    expect(await db.select().from(files)).toEqual([]);
    expect(await logged()).toEqual([]);
  });

  it("count only sends from the app", async () => {
    await sent(SEND_PER_RECIPIENT_FILES_PER_DAY, { to: "usr_a" });
    // Sam signed in on the website still gets the website's pass and limits.
    const website = await signPayload<HopPass>(env.SESSION_SECRET, {
      purpose: "hop-pass",
      exp: Date.now() + HOUR,
      hopId: "hop_a",
      passId: randomToken(12),
      sender: "browser",
    });
    expect((await upload("hop_a", website, { as: { token: null, cookie: samWeb } })).status).toBe(
      201,
    );
    expect(await logged()).toHaveLength(SEND_PER_RECIPIENT_FILES_PER_DAY);
  });

  it("leave the athlete's storage limit in place", async () => {
    const now = Date.now();
    await db.insert(files).values({
      id: "fil_big",
      hopId: "hop_a",
      ownerId: "usr_a",
      r2Key: "hops/hop_a/fil_big/original",
      originalName: "big.mov",
      mime: "video/quicktime",
      size: PLANS.free.storageBytes - 3 * MIN_FILE_BYTES,
      partSize: 1,
      partCount: 1,
      status: "complete",
      passId: "pass",
      uploadTokenHash: "x",
      createdAt: now,
      lastActivityAt: now,
      completedAt: now,
    });
    const full = await send("alex", 4 * MIN_FILE_BYTES);
    expect(full.status).toBe(507);
    expect(await body(full)).toMatchObject({ error: "hop_full" });
    // What never started isn't in the log.
    expect(await logged()).toEqual([]);
    expect((await send("alex", 2 * MIN_FILE_BYTES)).status).toBe(201);
  });
});

describe("after sending", () => {
  it("the athlete's phone says who sent the clips, by @handle", async () => {
    forgetProviderToken();
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const der = new Uint8Array(
      (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
    );
    env = {
      ...env,
      APNS_KEY: `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----`,
      APNS_KEY_ID: "KEY1234567",
      APNS_ENVIRONMENT: "sandbox",
      APPLE_TEAM_ID: "TEAM123456",
      APPLE_BUNDLE_ID: "com.onmyhop.app",
    } as Env;
    const pushes: { title: string; body: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        pushes.push(JSON.parse(init.body as string).aps.alert);
        return new Response(null, { status: 200 });
      }),
    );
    const now = Date.now();
    await db.insert(devices).values({
      token: "a".repeat(64),
      userId: "usr_a",
      environment: "sandbox",
      createdAt: now,
      updatedAt: now,
    });
    // Alex has no address to email, so it's the push alone.
    await db.update(users).set({ email: null, emailVerified: false }).where(eq(users.id, "usr_a"));

    await send("alex");
    await send("alex");
    await db.update(files).set({ status: "complete", completedAt: now });
    await announceNewClips(env, now + 15 * MIN);
    expect(pushes).toEqual([{ title: "2 new clips on your Hop", body: "⁨@sam⁩ sent you clips." }]);
  });

  it("the upload's token can't tell, once it's done with, whether the athlete kept the clip", async () => {
    const kept = (await (await send("alex")).json()) as Started;
    const deleted = (await (await send("alex")).json()) as Started;
    const held = (await (await send("alex")).json()) as Started;
    // Just finished, a retried completion still succeeds.
    await db.update(files).set({ status: "complete", completedAt: Date.now() - MIN });
    expect(await body(await finish(kept))).toEqual({ ok: true });

    await db.update(files).set({ completedAt: Date.now() - HOUR - MIN });
    await db.delete(files).where(eq(files.id, deleted.fileId));
    // Deleted after a report: out of sight while it's held, but still there.
    await db
      .update(files)
      .set({ status: "held", heldUntil: Date.now() + DAY })
      .where(eq(files.id, held.fileId));
    const answers = async (started: Started) =>
      Promise.all(
        [
          await finish(started),
          await withToken(started, "/thumbnail", { method: "PUT", body: "jpeg" }),
          await signParts(started),
          await cancel(started),
        ].map(async (response) => [response.status, await response.json()]),
      );
    const fromKept = await answers(kept);
    expect(fromKept).toEqual(Array(4).fill([404, { error: "not_found" }]));
    expect(await answers(deleted)).toEqual(fromKept);
    expect(await answers(held)).toEqual(fromKept);
  });

  it("the sender hears nothing more than the upload's own answers", async () => {
    const { pass: p, hopId } = await pass("alex");
    const response = await upload(hopId, p);
    expect(Object.keys(await body(response)).sort()).toEqual([
      "fileId",
      "partCount",
      "partSize",
      "uploadToken",
    ]);
    expect(Object.keys(await body(await askPass("alex"))).sort()).toEqual([
      "expiresAt",
      "hopId",
      "pass",
    ]);
  });
});

describe("stopping an account sending", () => {
  const suspend = (user: string, suspended: unknown, token: string | null) =>
    call(
      `/admin/users/${user}/sending`,
      { method: "PUT", body: JSON.stringify({ suspended }) },
      { token },
    );

  it("is for Hop's team only, who else sees nothing there", async () => {
    for (const token of [null, sam, bea]) {
      for (const response of [
        await suspend("sam", true, token),
        await suspend("sam", "x", token),
      ]) {
        expect(response.status).toBe(404);
        expect(await body(response)).toEqual({ error: "not_found" });
      }
    }
    expect((await lookup("alex")).status).toBe(200);
  });

  it("stops lookups, passes and uploads, and lets them again", async () => {
    const admin = await appSession("usr_admin");
    const { pass: p, hopId } = await pass("alex");

    const before = Date.now();
    const stopped = await suspend("@Sam", true, admin);
    expect(stopped.status).toBe(200);
    const saved = await body(stopped);
    expect(saved).toMatchObject({ id: "usr_s", handle: "sam" });
    expect(saved.sendSuspendedAt).toBeGreaterThanOrEqual(before);
    for (const response of [await lookup("alex"), await askPass("alex"), await upload(hopId, p)]) {
      expect(response.status).toBe(403);
      expect(await body(response)).toMatchObject({ error: "sending_suspended" });
    }
    // Stopping again keeps when it first stopped.
    expect((await body(await suspend("usr_s", true, admin))).sendSuspendedAt).toBe(
      saved.sendSuspendedAt,
    );

    const restored = await suspend("usr_s", false, admin);
    expect(await body(restored)).toEqual({ id: "usr_s", handle: "sam", sendSuspendedAt: null });
    expect((await lookup("alex")).status).toBe(200);
    expect((await upload(hopId, p)).status).toBe(201);
  });

  it("stops the account sending as itself from the website too", async () => {
    const admin = await appSession("usr_admin");
    expect((await suspend("@sam", true, admin)).status).toBe(200);
    const website = await signPayload<HopPass>(env.SESSION_SECRET, {
      purpose: "hop-pass",
      exp: Date.now() + HOUR,
      hopId: "hop_a",
      passId: randomToken(12),
      sender: "browser",
    });
    const signedIn = { token: null, cookie: samWeb };
    for (const response of [
      await call(
        "/hops/hop_a/pass",
        { method: "POST", body: JSON.stringify({ turnstileToken: "token" }) },
        signedIn,
      ),
      await upload("hop_a", website, { as: signedIn }),
    ]) {
      expect(response.status).toBe(403);
      expect(await body(response)).toMatchObject({ error: "sending_suspended" });
    }
    // Signed out, they're any visitor, credited as no one.
    expect((await upload("hop_a", website, { as: { token: null } })).status).toBe(201);
  });

  it("tells a handle from an account ID by its @", async () => {
    const admin = await appSession("usr_admin");
    const now = Date.now();
    await db.insert(users).values({
      id: "usr_x",
      oidcSub: "sub-usr_x",
      email: "x@example.com",
      emailVerified: true,
      handle: "usr_s",
      createdAt: now,
      updatedAt: now,
    });
    expect(await body(await suspend("usr_s", true, admin))).toMatchObject({
      id: "usr_s",
      handle: "sam",
    });
    expect(await body(await suspend("@usr_s", true, admin))).toMatchObject({
      id: "usr_x",
      handle: "usr_s",
    });
    expect((await suspend("sam", true, admin)).status).toBe(404);
  });

  it("needs an account that's there, and a yes or no", async () => {
    const admin = await appSession("usr_admin");
    expect((await suspend("nobody", true, admin)).status).toBe(404);
    expect((await suspend("usr_nope", true, admin)).status).toBe(404);
    expect((await suspend("sam", "yes", admin)).status).toBe(400);
  });
});

describe("the log of sends", () => {
  it("is kept only as long as the limits count it", async () => {
    await sent(2, { ago: DAY + MIN });
    await sent(3, { ago: DAY - HOUR });
    await cleanup(env);
    expect(await logged()).toHaveLength(3);
  });

  it("is kept while its upload is still going, however old", async () => {
    await send("alex");
    await db.update(sends).set({ createdAt: Date.now() - 2 * DAY });
    await cleanup(env);
    expect(await logged()).toHaveLength(1);
    await db.update(files).set({ status: "complete", completedAt: Date.now() });
    await cleanup(env);
    expect(await logged()).toEqual([]);
  });

  it("goes with the sender's account", async () => {
    await sent(2, { to: "usr_a" });
    await db.insert(sends).values({
      fileId: "fil_from_bea",
      senderId: "usr_b",
      ownerId: "usr_a",
      size: MIN_FILE_BYTES,
      createdAt: Date.now(),
    });
    await deleteAccount(db, "usr_s");
    expect((await logged()).map((row) => row.senderId)).toEqual(["usr_b"]);
    // And again, by the cleanup, for anything a request under way wrote late.
    await sent(1, { to: "usr_a" });
    await cleanup(env);
    expect((await logged()).map((row) => row.senderId)).toEqual(["usr_b"]);
  });
});

describe("the queries", () => {
  /** SQLite's plan for each statement that reads the log of sends. */
  async function plans() {
    const seen = new Map<string, string[]>();
    for (const [query, params] of queries) {
      // Not the tests' own rows for the log, which read nothing.
      const seeding = /^insert into "sends" \([^)]*\) values/.test(query);
      if (!query.includes('"sends"') || seeding || /^(EXPLAIN|ANALYZE)/.test(query)) continue;
      if (seen.has(query)) continue;
      const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${query}`)
        .bind(...params)
        .all<{ detail: string }>();
      seen.set(
        query,
        results.map((step) => step.detail),
      );
    }
    return seen;
  }

  /**
   * The log is read through sends_sender_idx (the cleanup through
   * sends_created_idx) or one upload's entry by its ID, and each of its
   * uploads by its ID: never a scan.
   */
  async function expectSmallReads() {
    withR2();
    for (const to of ["usr_a", "usr_b", "usr_u"]) await sent(20, { to });
    const resumed = (await (await send("alex")).json()) as Started;
    const toBea = await pass("bea");
    await db.update(files).set({ lastActivityAt: 0 });
    // An idle upload coming back reads the log too.
    expect((await signParts(resumed)).status).toBe(200);
    // Refused at the limit, which then says which one.
    await sent(SEND_PER_RECIPIENT_FILES_PER_DAY, { to: "usr_b" });
    expect((await upload(toBea.hopId, toBea.pass)).status).toBe(429);
    await cleanup(env);

    const statements = await plans();
    expect(statements.size).toBeGreaterThanOrEqual(5);
    const steps = [...statements.values()].flat();
    expect(steps.filter((step) => step.includes("INDEX sends_sender_idx")).length).toBeGreaterThan(
      2,
    );
    for (const [query, plan] of statements) {
      for (const step of plan) {
        expect(step, query).not.toMatch(/^SCAN (sends|uploading|files)\b/);
        if (/^SEARCH sends\b/.test(step)) {
          expect(step, query).toMatch(
            / USING ((COVERING )?INDEX sends_(sender|created)_idx |INDEX sqlite_autoindex_sends_1 \(file_id=\?\))/,
          );
        }
        if (/^SEARCH uploading\b/.test(step)) {
          expect(step, query).toMatch(/ USING INDEX sqlite_autoindex_files_1 \(id=\?\)/);
        }
      }
    }
  }

  it("read the log of sends through its own small index", async () => {
    await expectSmallReads();
  });

  it("read the log of sends through its own small index, with statistics like production's", async () => {
    const run = (query: string) => env.DB.prepare(query).run();
    await run("ANALYZE");
    await run("DELETE FROM sqlite_stat1");
    for (const [index, stat] of [
      ["files_owner_status_activity_idx", "1000000 100 95 1"],
      ["files_status_activity_idx", "1000000 250000 1"],
      ["files_contributor_idx", "200000 20"],
      ["sends_sender_idx", "20000 200 1"],
      ["sends_created_idx", "20000 1"],
    ]) {
      await env.DB.prepare("INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES (?, ?, ?)")
        .bind(index?.startsWith("sends") ? "sends" : "files", index ?? "", stat ?? "")
        .run();
    }
    await run("ANALYZE sqlite_schema");
    await expectSmallReads();
  });
});

describe("blocks still cover the website", () => {
  it("a browser key blocked from the website doesn't reach the app's account, nor the other way", async () => {
    await db.insert(blocks).values({ id: "blk_key", ownerId: "usr_a", createdAt: Date.now() });
    await db.insert(blockKeys).values({
      ownerId: "usr_a",
      senderKey: await sha256Hex("someone-elses-browser"),
      blockId: "blk_key",
      createdAt: Date.now(),
    });
    expect((await send("alex")).status).toBe(201);
  });
});
