import { PLUS_LAPSE_CHANGE_AT } from "@hop/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "./db";
import { subscriptions, termsNotices, users } from "./db/schema";
import { setResendPacing } from "./email/send";
import { suppress } from "./email/suppressions";
import type { Env } from "./env";
import { sendEmails } from "./index";
import { deleteAccount } from "./lib/accounts";
import { sha256Hex } from "./lib/crypto";
import { announceTermsChange, SEND_BY, SEND_MARGIN_MS, VERSION } from "./terms";
import { createTestD1, type SqliteValue } from "./test/d1";

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** Friday 11 December 2026, 09:00 UTC: five days before the last day to send. */
const NOW = SEND_BY - 5 * DAY + 9 * HOUR;
/** The last moment an email may start: a minute before the deadline. */
const LAST = SEND_BY - SEND_MARGIN_MS;

let env: Env;
let db: ReturnType<typeof getDb>;
let queries: { query: string; params: SqliteValue[] }[];
/** Every email Resend was asked to send, and whether it took it. */
let tried: { to: string; subject: string; text: string; key: string | null; ok: boolean }[];
/** Resend's answer for an address: 200 unless a test says otherwise. */
let answer: (to: string) => number;
/** Runs while Resend is being asked, before it answers: to start an overlapping run. */
let duringResend: (() => Promise<void>) | null;

const sent = () => tried.filter((email) => email.ok);
const to = () => sent().map((email) => email.to);
const run = (now = NOW) => announceTermsChange(env, { now });
const notice = (userId: string) =>
  db.select().from(termsNotices).where(eq(termsNotices.userId, userId)).get();

/** An athlete, with a verified address unless it says otherwise. */
async function athlete(
  id: string,
  { verified = true, deleted = false }: { verified?: boolean; deleted?: boolean } = {},
) {
  await db.insert(users).values({
    id,
    oidcSub: `sub-${id}`,
    handle: id,
    email: `${id}@example.com`,
    emailVerified: verified,
    deletedAt: deleted ? NOW - DAY : null,
    createdAt: NOW - 60 * DAY,
    updatedAt: NOW - 60 * DAY,
  });
  return id;
}

/** A subscription of `userId`'s, Hop+ until `until`. */
async function plus(
  userId: string,
  until: number,
  {
    provider = "apple",
    grace = null,
    revokedAt = null,
    createdAt = NOW - 30 * DAY,
  }: {
    provider?: "apple" | "stripe";
    grace?: number | null;
    revokedAt?: number | null;
    createdAt?: number;
  } = {},
) {
  await db.insert(subscriptions).values({
    originalTransactionId: `tx_${userId}_${until}`,
    userId,
    provider,
    productId: "hop_plus",
    environment: "Production",
    expiresAt: until,
    graceExpiresAt: grace,
    revokedAt,
    purchasedAt: createdAt,
    signedAt: createdAt,
    createdAt,
    updatedAt: createdAt,
  });
}

/**
 * The test D1, running `then` once, right after the first statement that
 * matches `match`: as if something happened between it and the next.
 */
function afterStatement(d1: D1Database, match: RegExp, then: () => Promise<void>): D1Database {
  let done = false;
  const wrap = (inner: D1PreparedStatement, query: string): D1PreparedStatement => {
    const after = async <T>(result: T) => {
      if (!done && match.test(query)) {
        done = true;
        await then();
      }
      return result;
    };
    return {
      bind: (...params: unknown[]) => wrap(inner.bind(...params), query),
      all: async () => after(await inner.all()),
      raw: async (...args: Parameters<D1PreparedStatement["raw"]>) =>
        after(await inner.raw(...args)),
      run: async () => after(await inner.run()),
      first: async (column?: string) => after(await inner.first(column as string)),
    } as unknown as D1PreparedStatement;
  };
  return {
    prepare: (query: string) => wrap(d1.prepare(query), query),
    batch: (statements: D1PreparedStatement[]) => d1.batch(statements),
  } as unknown as D1Database;
}

beforeEach(() => {
  // Its turns may have been taken on a clock a test moved ahead.
  setResendPacing(0);
  queries = [];
  env = {
    DB: createTestD1({ onQuery: (query, params) => queries.push({ query, params }) }),
    ENVIRONMENT: "production",
    APP_URL: "https://onmyhop.com",
    EMAIL_FROM: "Hop <hello@onmyhop.com>",
    RESEND_API_KEY: "resend-test-key",
  } as Env;
  db = getDb(env.DB);
  tried = [];
  answer = () => 200;
  duringResend = null;
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { to: string[]; subject: string; text: string };
    const address = body.to[0] ?? "";
    const email = {
      to: address,
      subject: body.subject,
      text: body.text,
      key: new Headers(init?.headers).get("idempotency-key"),
      ok: false,
    };
    tried.push(email);
    const during = duringResend;
    duringResend = null;
    await during?.();
    const status = answer(address);
    email.ok = status === 200;
    return status === 200
      ? Response.json({ id: `email_${tried.length}` })
      : Response.json(
          { name: status === 409 ? "invalid_idempotent_request" : "error", message: "nope" },
          { status },
        );
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the email about the change to the days after Hop+", () => {
  it("goes to everyone with Hop+ that Hop may email, and nobody else", async () => {
    await plus(await athlete("paid"), NOW + 20 * DAY);
    await plus(await athlete("yearly"), NOW + 300 * DAY);
    // In Apple's billing grace, and in Stripe's.
    await plus(await athlete("apple-grace"), NOW - DAY, { grace: NOW + 10 * DAY });
    await plus(await athlete("stripe-grace"), NOW - DAY, {
      provider: "stripe",
      grace: NOW + 10 * DAY,
    });
    // Hop+ ended: the 30 days stay theirs, so the change doesn't touch them.
    await plus(await athlete("lapsed"), NOW - DAY);
    await plus(await athlete("refunded"), NOW + 20 * DAY, { revokedAt: NOW - DAY });
    await athlete("free");
    // Hop+, but no address Hop may email.
    await plus(await athlete("unverified", { verified: false }), NOW + 20 * DAY);
    await plus(await athlete("deleted", { deleted: true }), NOW + 20 * DAY);
    await plus(await athlete("bounced"), NOW + 20 * DAY);
    await suppress(db, [" Bounced@Example.com "], "bounced");

    await run();
    expect(to().sort()).toEqual([
      "apple-grace@example.com",
      "paid@example.com",
      "stripe-grace@example.com",
      "yearly@example.com",
    ]);
  });

  it("goes once: later runs leave them alone", async () => {
    await plus(await athlete("alex"), NOW + 20 * DAY);
    await run();
    await run(NOW + 5 * MIN);
    await run(NOW + 23 * HOUR);
    await run(NOW + 3 * DAY);
    expect(to()).toEqual(["alex@example.com"]);
    expect(await notice("alex")).toMatchObject({
      version: VERSION,
      attempts: 1,
      sentAt: NOW,
      emailId: "email_1",
    });
  });

  it("says what changes and when, what doesn't, what they can do, and links the terms", async () => {
    await plus(await athlete("alex"), NOW + 20 * DAY);
    await run();
    const [email] = sent();
    expect(email?.subject).toBe("Hop’s terms change on 15 January 2027");
    const text = email?.text ?? "";
    expect(text).toContain(
      "From 15 January 2027, when Hop+ ends, Hop keeps your clips for 15 days instead of 30, Highlights included.",
    );
    expect(text).toContain("none go without an email a week ahead");
    expect(text).toContain("Nothing changes while you have Hop+");
    expect(text).toContain("If your Hop+ ends before 15 January 2027, you still get the 30 days.");
    expect(text).toContain(
      "If you don’t agree, you can cancel Hop+ or delete your account before 15 January 2027.",
    );
    expect(text).toContain("https://onmyhop.com/terms");
  });

  it("has a key fixed for the athlete, the change and the address", async () => {
    await plus(await athlete("alex"), NOW + 20 * DAY);
    await run();
    expect(tried[0]?.key).toBe(`terms/${VERSION}/alex/${await sha256Hex("alex@example.com")}`);
  });

  it("reaches someone who gets Hop+, or verifies their address, before the deadline", async () => {
    await athlete("alex");
    await plus(await athlete("bea", { verified: false }), NOW + 20 * DAY);
    await run();
    expect(tried).toEqual([]);

    await plus("alex", NOW + 40 * DAY, { createdAt: NOW + DAY });
    await db.update(users).set({ emailVerified: true }).where(eq(users.id, "bea"));
    await run(NOW + DAY + 5 * MIN);
    expect(to().sort()).toEqual(["alex@example.com", "bea@example.com"]);
  });

  it("asks again at the claim whether they have Hop+ and an address Hop may email", async () => {
    await plus(await athlete("alex"), NOW + 20 * DAY);
    await plus(await athlete("bea"), NOW + 20 * DAY);
    await plus(await athlete("cleo"), NOW + 20 * DAY);
    // Listed, then before the claim: Alex's address is no longer verified,
    // Bea's Hop+ is refunded.
    env = {
      ...env,
      DB: afterStatement(env.DB, /^select "id" from "users"/, async () => {
        await db.update(users).set({ emailVerified: false }).where(eq(users.id, "alex"));
        await db
          .update(subscriptions)
          .set({ revokedAt: NOW })
          .where(eq(subscriptions.userId, "bea"));
      }),
    };
    await run();
    expect(to()).toEqual(["cleo@example.com"]);
  });

  it("forgets who was told with a deleted account", async () => {
    await plus(await athlete("alex"), NOW + 20 * DAY);
    await run();
    await deleteAccount(db, "alex");
    expect(await notice("alex")).toBeUndefined();
  });

  it("goes out with the five-minute email jobs", async () => {
    await plus(await athlete("alex"), NOW + 20 * DAY);
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    await sendEmails(env);
    expect(to()).toEqual(["alex@example.com"]);
  });
});

describe("overlapping runs", () => {
  it("send it once, though one starts while the other is sending", async () => {
    await plus(await athlete("alex"), NOW + 20 * DAY);
    await plus(await athlete("bea"), NOW + 20 * DAY);
    duringResend = () => run(NOW + MIN);
    await run();
    expect(to().sort()).toEqual(["alex@example.com", "bea@example.com"]);
  });

  it("send it once when they start together", async () => {
    for (const id of ["alex", "bea", "cleo"]) await plus(await athlete(id), NOW + 20 * DAY);
    await Promise.all([run(), run(), run(NOW + MIN)]);
    expect(to().sort()).toEqual(["alex@example.com", "bea@example.com", "cleo@example.com"]);
  });

  for (const [what, state] of [
    ["sent it", { sentAt: NOW, nextAttemptAt: NOW - HOUR }],
    ["is trying it", { nextAttemptAt: NOW + 5 * MIN }],
    ["gave up on it", { firstAttemptAt: NOW - 23 * HOUR, nextAttemptAt: NOW - HOUR }],
  ] as const) {
    it(`leave it to the run that ${what}, though they listed it before`, async () => {
      await plus(await athlete("alex"), NOW + 20 * DAY);
      // Listed, and then another run got there first.
      env = {
        ...env,
        DB: afterStatement(env.DB, /^select "id" from "users"/, async () => {
          await db.insert(termsNotices).values({
            userId: "alex",
            version: VERSION,
            attempts: 1,
            firstAttemptAt: NOW - HOUR,
            ...state,
          });
        }),
      };
      await run();
      expect(tried).toEqual([]);
    });
  }
});

describe("an email that doesn't get through", () => {
  it("is tried again less and less often, under the same key", async () => {
    await plus(await athlete("alex"), NOW + 20 * DAY);
    answer = () => 500;
    // Every five minutes for an hour: tries at 0, 5, 15 and 35 minutes.
    for (let at = NOW; at <= NOW + HOUR; at += 5 * MIN) await run(at);
    expect(tried).toHaveLength(4);
    expect(new Set(tried.map((email) => email.key)).size).toBe(1);

    answer = () => 200;
    await run(NOW + 2 * HOUR);
    expect(to()).toEqual(["alex@example.com"]);
    expect(new Set(tried.map((email) => email.key)).size).toBe(1);
  });

  it("is given up on 23 hours after the first try, before Resend could forget its key", async () => {
    await plus(await athlete("alex"), NOW + 20 * DAY);
    answer = () => 500;
    for (let at = NOW; at <= NOW + 23 * HOUR - MIN; at += 5 * MIN) await run(at);
    const tries = tried.length;
    expect(tries).toBeGreaterThan(20);
    answer = () => 200;
    for (let at = NOW + 23 * HOUR; at <= NOW + 3 * DAY; at += HOUR) await run(at);
    expect(tried).toHaveLength(tries);
    expect(console.error).toHaveBeenCalledWith(
      "terms: email didn't get through, giving up",
      "alex",
      "500 error",
    );
  });

  it("counts as sent when Resend already took a different email under its key", async () => {
    await plus(await athlete("alex"), NOW + 20 * DAY);
    answer = () => 409;
    await run();
    await run(NOW + HOUR);
    expect(tried).toHaveLength(1);
    expect((await notice("alex"))?.sentAt).toBe(NOW);
  });

  it("stops the run when Resend says to slow down", async () => {
    await plus(await athlete("alex"), NOW + 20 * DAY);
    await plus(await athlete("bea"), NOW + 20 * DAY);
    answer = () => 429;
    await run();
    expect(tried).toHaveLength(1);
  });

  it("isn't sent to an address Hop stopped emailing since it was claimed, nor later", async () => {
    await plus(await athlete("alex"), NOW + 20 * DAY);
    await plus(await athlete("bea"), NOW + 20 * DAY);
    // Alex reports Hop's email as spam just after the claim.
    env = {
      ...env,
      DB: afterStatement(env.DB, /^insert into "terms_notices"/, () =>
        suppress(db, ["alex@example.com"], "complained"),
      ),
    };
    await run();
    await run(NOW + HOUR);
    expect(to()).toEqual(["bea@example.com"]);
  });

  it("isn't sent to an unverified address a sign-in put in since it was claimed", async () => {
    await plus(await athlete("alex"), NOW + 20 * DAY);
    // Alex signs in with a new address, not verified yet, just after the claim.
    env = {
      ...env,
      DB: afterStatement(env.DB, /^insert into "terms_notices"/, async () => {
        await db
          .update(users)
          .set({ email: "alex@new.example.com", emailVerified: false })
          .where(eq(users.id, "alex"));
      }),
    };
    await run();
    expect(to()).toEqual([]);
    expect(await notice("alex")).toMatchObject({ sentAt: null });
    // Not counted as told: once the new address is verified, a later run
    // reaches it.
    await db.update(users).set({ emailVerified: true }).where(eq(users.id, "alex"));
    await run(NOW + HOUR);
    expect(to()).toEqual(["alex@new.example.com"]);
  });
});

describe("the deadline, 30 days before the change", () => {
  it("is 16 December 2026, and the last email starts a minute before it", () => {
    expect(SEND_BY).toBe(Date.UTC(2026, 11, 16));
    expect(PLUS_LAPSE_CHANGE_AT - SEND_BY).toBe(30 * DAY);
    expect(LAST).toBe(SEND_BY - MIN);
    expect(VERSION).toBe("2027-01-15-plus-lapse");
  });

  it("lets the last email start a minute before it", async () => {
    await plus(await athlete("alex"), NOW + 60 * DAY);
    // A clock that doesn't move while it runs.
    vi.useFakeTimers({ toFake: ["Date"], now: LAST });
    await announceTermsChange(env);
    expect(to()).toEqual(["alex@example.com"]);
    expect(console.error).not.toHaveBeenCalled();
  });

  it("sends nothing past it, claims nothing, and says so loudly", async () => {
    await plus(await athlete("alex"), NOW + 60 * DAY);
    await run(LAST + 1);
    await run(SEND_BY + HOUR);
    expect(tried).toEqual([]);
    expect(await db.select().from(termsNotices)).toEqual([]);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining(
        "it's past 2026-12-16T00:00:00.000Z, 30 days before the change on 15 January 2027, and athletes with Hop+ not emailed about it: 1.",
      ),
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Move PLUS_LAPSE_CHANGE_AT (packages/shared) later"),
    );
  });

  it("stops a run that's still going when it comes", async () => {
    await plus(await athlete("alex"), NOW + 60 * DAY);
    await plus(await athlete("bea"), NOW + 60 * DAY);
    vi.useFakeTimers({ toFake: ["Date"], now: LAST - 2 * 1000 });
    // The first email takes Resend a few seconds.
    duringResend = async () => {
      vi.setSystemTime(Date.now() + 5 * 1000);
    };
    await announceTermsChange(env);
    expect(sent()).toHaveLength(1);
    // The other wasn't even claimed.
    expect(await db.select().from(termsNotices)).toHaveLength(1);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("athletes with Hop+ not emailed about it: 1."),
    );
  });

  it("is checked again just before each email goes", async () => {
    await plus(await athlete("alex"), NOW + 60 * DAY);
    vi.useFakeTimers({ toFake: ["Date"], now: LAST - 2 * 1000 });
    // The claim takes a few seconds, past the last moment.
    env = {
      ...env,
      DB: afterStatement(env.DB, /^insert into "terms_notices"/, async () => {
        vi.setSystemTime(Date.now() + 5 * 1000);
      }),
    };
    await announceTermsChange(env);
    expect(tried).toEqual([]);
  });

  it("isn't worried about those who were told, or got Hop+ only after it", async () => {
    await plus(await athlete("alex"), NOW + 60 * DAY);
    await run();
    await plus(await athlete("bea"), NOW + 60 * DAY, { createdAt: SEND_BY + DAY });
    await run(SEND_BY + 2 * DAY);
    expect(to()).toEqual(["alex@example.com"]);
    expect(console.error).not.toHaveBeenCalled();
  });

  it("is past for good once the change is here: nothing is sent or logged", async () => {
    await plus(await athlete("alex"), PLUS_LAPSE_CHANGE_AT + 60 * DAY);
    await run(PLUS_LAPSE_CHANGE_AT);
    await run(PLUS_LAPSE_CHANGE_AT + 10 * DAY);
    expect(tried).toEqual([]);
    expect(console.error).not.toHaveBeenCalled();
  });
});

describe("the queries", () => {
  it("read each athlete by their ID, never all of them", async () => {
    for (let i = 0; i < 30; i++) {
      const id = await athlete(`a${i}`);
      if (i % 2) await plus(id, NOW + 20 * DAY);
    }
    answer = (address) => (address.startsWith("a1") ? 500 : 200);
    queries = [];
    await run();
    await run(NOW + 10 * MIN);
    await run(SEND_BY + HOUR);

    const seen = new Set<string>();
    const bad: string[] = [];
    for (const { query, params } of [...queries]) {
      if (!query.includes("terms_notices") || seen.has(query)) continue;
      seen.add(query);
      const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${query}`)
        .bind(...params)
        .all<{ detail: string }>();
      for (const { detail } of results) {
        if (/^SCAN (users|files)\b/.test(detail)) bad.push(`${detail}   ← ${query.slice(0, 120)}`);
      }
    }
    expect(seen.size).toBeGreaterThanOrEqual(4);
    expect(bad).toEqual([]);
  });
});
