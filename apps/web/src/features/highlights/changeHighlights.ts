import {
  type HighlightsChange,
  type InboxFile,
  type InboxPage,
  MAX_HIGHLIGHTS_PER_REQUEST,
} from "@hop/shared";
import type { InfiniteData, MutationOptions, QueryClient, QueryKey } from "@tanstack/react-query";
import { api } from "../../lib/api";

type Pages = InfiniteData<InboxPage, string | null>;

/**
 * Marks the clips kept (or not) wherever they're on show: every list of
 * clips and every cover. Taken out of Highlights, they leave its list too.
 */
function markKept(queryClient: QueryClient, ids: Set<string>, kept: boolean) {
  if (ids.size === 0) return;
  const mark = (file: InboxFile) => (ids.has(file.id) ? { ...file, kept } : file);
  queryClient.setQueriesData<Pages>(
    { queryKey: ["files"] },
    (data) =>
      data && { ...data, pages: data.pages.map((p) => ({ ...p, files: p.files.map(mark) })) },
  );
  queryClient.setQueriesData<InboxFile[]>({ queryKey: ["cover"] }, (data) => data?.map(mark));
  if (!kept) {
    queryClient.setQueryData<Pages>(
      ["highlights"],
      (data) =>
        data && {
          ...data,
          pages: data.pages.map((p) => ({ ...p, files: p.files.filter((f) => !ids.has(f.id)) })),
        },
    );
  }
}

/** Every list and cover of clips: what keeping changes. */
const SHOWING = [["files"], ["cover"], ["highlights"]];

/** A change that stopped part-way, with the clips the server changed before it did. */
export class StoppedChange extends Error {
  constructor(
    readonly changed: string[],
    readonly reason: unknown,
  ) {
    super("Highlights changed only in part");
  }
}

/** Keeps the clips (or takes them out), 100 at a time; answers with those changed. */
async function send(ids: string[], keep: boolean): Promise<string[]> {
  const changed: string[] = [];
  try {
    for (let i = 0; i < ids.length; i += MAX_HIGHLIGHTS_PER_REQUEST) {
      const result = await api<HighlightsChange>(`/me/highlights/${keep ? "add" : "remove"}`, {
        method: "POST",
        json: { ids: ids.slice(i, i + MAX_HIGHLIGHTS_PER_REQUEST) },
      });
      changed.push(...result.ids);
    }
  } catch (error) {
    throw new StoppedChange(changed, error);
  }
  return changed;
}

type Change = { ids: string[]; keep: boolean };
/** The lists and covers as they were before a change marked them ahead of its answer. */
type Shown = Array<[QueryKey, unknown]>;

/**
 * Keeping clips in Highlights (or taking them out), as a mutation: the clips
 * are marked at once, and put back as they were if it fails, but for those
 * the server changed before it stopped.
 */
export function changeHighlights(
  queryClient: QueryClient,
  on: {
    changed: (ids: string[], keep: boolean) => void;
    /** Why it failed (the server's ApiError, or a dropped connection), and what changed before. */
    failed: (reason: unknown, changed: string[], keep: boolean) => void;
  },
): MutationOptions<string[], Error, Change, Shown> {
  return {
    mutationFn: ({ ids, keep }) => send(ids, keep),
    onMutate: async ({ ids, keep }) => {
      // A read already on its way would land on top with the old stars.
      await Promise.all(SHOWING.map((queryKey) => queryClient.cancelQueries({ queryKey })));
      const shown = SHOWING.flatMap((queryKey) => queryClient.getQueriesData({ queryKey }));
      markKept(queryClient, new Set(ids), keep);
      return shown;
    },
    onSuccess: (ids, { keep }) => {
      // Again, over any read that came back meanwhile from before the change.
      markKept(queryClient, new Set(ids), keep);
      on.changed(ids, keep);
    },
    onError: (error, { keep }, shown) => {
      // What's on show was marked ahead of the answer: put it back here,
      // where a dropped connection would leave a fresh read failing too, and
      // keep what the server changed before it stopped.
      for (const [queryKey, data] of shown ?? []) queryClient.setQueryData(queryKey, data);
      const changed = error instanceof StoppedChange ? error.changed : [];
      markKept(queryClient, new Set(changed), keep);
      queryClient.invalidateQueries({ queryKey: ["files"] });
      queryClient.invalidateQueries({ queryKey: ["cover"] });
      on.failed(error instanceof StoppedChange ? error.reason : error, changed, keep);
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["highlights"] });
      queryClient.invalidateQueries({ queryKey: ["cover", "highlights"] });
      queryClient.invalidateQueries({ queryKey: ["plan"] });
    },
  };
}
