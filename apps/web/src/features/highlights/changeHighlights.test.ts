import type { InboxFile, InboxPage } from "@hop/shared";
import { type InfiniteData, MutationObserver, QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../lib/api";
import { changeHighlights } from "./changeHighlights";

type Pages = InfiniteData<InboxPage, string | null>;

const clip = (id: string, kept: boolean): InboxFile => ({
  id,
  hopId: "hop_1",
  name: `${id}.mp4`,
  mime: "video/mp4",
  size: 1,
  hasThumbnail: false,
  contributorName: null,
  contributorVerified: false,
  note: null,
  createdAt: 0,
  kept,
});

const pages = (files: InboxFile[]): Pages => ({
  pages: [{ files, nextCursor: null } as InboxPage],
  pageParams: [null],
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let client: QueryClient;
let failed: { reason: unknown; changed: string[] }[];
let changed: string[][];
/** What the server answers each request with, in turn. */
let answers: (() => Response)[];

beforeEach(() => {
  client = new QueryClient();
  failed = [];
  changed = [];
  answers = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      const answer = answers.shift();
      if (!answer) throw new TypeError("Failed to fetch");
      const response = answer();
      // A 200 answers with the clips the request asked to change.
      if (response.status !== 200) return response;
      return json({ ids: (JSON.parse(String(init.body)) as { ids: string[] }).ids });
    }),
  );
});

afterEach(() => {
  client.clear();
  vi.unstubAllGlobals();
});

async function change(ids: string[], keep: boolean) {
  const observer = new MutationObserver(
    client,
    changeHighlights(client, {
      changed: (ids) => changed.push(ids),
      failed: (reason, changed) => failed.push({ reason, changed }),
    }),
  );
  await observer.mutate({ ids, keep }).catch(() => {});
}

const shown = (key: string[]) => client.getQueryData<Pages>(key)?.pages[0]?.files;
const kept = (key: string[]) => shown(key)?.map((f) => `${f.id}:${f.kept}`);

describe("keeping clips in Highlights from the website", () => {
  it("marks them everywhere once the server answers", async () => {
    client.setQueryData(["files", "hop_1"], pages([clip("a", false), clip("b", false)]));
    client.setQueryData(["cover", "hop_1"], [clip("a", false)]);
    answers = [() => json({})];
    await change(["a"], true);
    expect(kept(["files", "hop_1"])).toEqual(["a:true", "b:false"]);
    expect(client.getQueryData<InboxFile[]>(["cover", "hop_1"])?.[0]?.kept).toBe(true);
    expect(changed).toEqual([["a"]]);
  });

  it("puts the stars back when the connection drops", async () => {
    client.setQueryData(["files", "hop_1"], pages([clip("a", false), clip("b", true)]));
    client.setQueryData(["cover", "hop_1"], [clip("a", false)]);
    await change(["a"], true);
    expect(kept(["files", "hop_1"])).toEqual(["a:false", "b:true"]);
    expect(client.getQueryData<InboxFile[]>(["cover", "hop_1"])?.[0]?.kept).toBe(false);
    expect(failed).toEqual([{ reason: expect.any(TypeError), changed: [] }]);
  });

  it("brings clips back to Highlights when taking them out fails", async () => {
    client.setQueryData(["highlights"], pages([clip("a", true), clip("b", true)]));
    client.setQueryData(["files", "hop_1"], pages([clip("a", true)]));
    await change(["a"], false);
    expect(kept(["highlights"])).toEqual(["a:true", "b:true"]);
    expect(kept(["files", "hop_1"])).toEqual(["a:true"]);
  });

  it("keeps what the server changed before it stopped, and puts back the rest", async () => {
    // 150 clips go in two requests: the first is answered, the second isn't.
    const ids = Array.from({ length: 150 }, (_, i) => `c${i}`);
    client.setQueryData(["highlights"], pages(ids.map((id) => clip(id, true))));
    answers = [() => json({})];
    await change(ids, false);
    expect(shown(["highlights"])?.map((f) => f.id)).toEqual(ids.slice(100));
    expect(failed[0]?.changed).toEqual(ids.slice(0, 100));
  });

  it("says why, when the server refuses it: Hop+ is needed", async () => {
    client.setQueryData(["files", "hop_1"], pages([clip("a", false)]));
    answers = [() => json({ error: "hop_plus_required", message: "Hop+" }, 403)];
    await change(["a"], true);
    expect(kept(["files", "hop_1"])).toEqual(["a:false"]);
    expect(failed).toEqual([
      { reason: expect.objectContaining({ code: "hop_plus_required" }), changed: [] },
    ]);
    expect(failed[0]?.reason).toBeInstanceOf(ApiError);
  });
});
