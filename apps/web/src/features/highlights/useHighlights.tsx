import {
  type HighlightsChange,
  type InboxFile,
  type InboxPage,
  MAX_HIGHLIGHTS_PER_REQUEST,
} from "@hop/shared";
import {
  type InfiniteData,
  type QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useState } from "react";
import { useFeedback } from "../../components/ui/feedback";
import { ApiError, api } from "../../lib/api";
import { queries } from "../../lib/queries";
import { HopPlusDialog } from "../plus/HopPlusOffer";

type Pages = InfiniteData<InboxPage, string | null>;

/**
 * Marks the clips kept (or not) wherever they're on show: every list of
 * clips and every cover. Taken out of Highlights, they leave its list too.
 */
function markKept(queryClient: QueryClient, ids: Set<string>, kept: boolean) {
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

/** Keeps the clips (or takes them out), 100 at a time; answers with those changed. */
async function send(ids: string[], keep: boolean): Promise<string[]> {
  const changed: string[] = [];
  for (let i = 0; i < ids.length; i += MAX_HIGHLIGHTS_PER_REQUEST) {
    const result = await api<HighlightsChange>(`/me/highlights/${keep ? "add" : "remove"}`, {
      method: "POST",
      json: { ids: ids.slice(i, i + MAX_HIGHLIGHTS_PER_REQUEST) },
    });
    changed.push(...result.ids);
  }
  return changed;
}

/** "Kept in Highlights", "Removed 3 clips from Highlights". */
function changed(count: number, keep: boolean): string {
  const clips = count === 1 ? "" : ` ${count} clips`;
  return keep ? `Kept${clips} in Highlights` : `Removed${clips} from Highlights`;
}

/**
 * Keeping clips in Highlights, and taking them out, for the grid, the
 * selection and the viewer. It's Hop+'s: without it (never had it, or it
 * ended), the athlete is offered Hop+ instead, where the website sells it.
 */
export function useHighlights() {
  const queryClient = useQueryClient();
  const { toast } = useFeedback();
  const plan = useQuery(queries.plan());
  const free = plan.data?.plan === "free";
  const prices = useQuery({ ...queries.prices(), enabled: free });
  const [offering, setOffering] = useState(false);

  /** Hop+ instead: the website's offer, or where to get it. */
  const offerPlus = (hadHighlights: boolean) => {
    if (prices.data?.length) {
      setOffering(true);
      return;
    }
    toast(
      hadHighlights
        ? "Get Hop+ again in the Hop app to change your Highlights."
        : "Highlights come with Hop+. Get it in the Hop app.",
      "error",
    );
  };

  const mutation = useMutation({
    mutationFn: ({ ids, keep }: { ids: string[]; keep: boolean }) => send(ids, keep),
    onMutate: async ({ ids, keep }) => {
      // A read already on its way would land on top with the old stars.
      await Promise.all(SHOWING.map((queryKey) => queryClient.cancelQueries({ queryKey })));
      markKept(queryClient, new Set(ids), keep);
    },
    onSuccess: (ids, { keep }) => {
      // Again, over any read that came back meanwhile from before the change.
      markKept(queryClient, new Set(ids), keep);
      toast(changed(ids.length, keep));
    },
    onError: (error) => {
      // What's on show was marked ahead of the answer: back to the truth.
      queryClient.invalidateQueries({ queryKey: ["files"] });
      queryClient.invalidateQueries({ queryKey: ["cover"] });
      if (error instanceof ApiError && error.code === "hop_plus_required") {
        queryClient.invalidateQueries({ queryKey: ["plan"] });
        offerPlus((plan.data?.highlights?.clips ?? 0) > 0);
      } else {
        toast("Highlights couldn’t be changed. Try again.", "error");
      }
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["highlights"] });
      queryClient.invalidateQueries({ queryKey: ["cover", "highlights"] });
      queryClient.invalidateQueries({ queryKey: ["plan"] });
    },
  });

  /** Keeps the clips (or takes them out); true once Highlights changed. */
  const change = async (ids: string[], keep: boolean): Promise<boolean> => {
    if (ids.length === 0 || mutation.isPending) return false;
    if (free) {
      offerPlus((plan.data?.highlights?.clips ?? 0) > 0);
      return false;
    }
    return mutation
      .mutateAsync({ ids, keep })
      .then(() => true)
      .catch(() => false);
  };

  return {
    change,
    busy: mutation.isPending,
    /** The athlete can change their Highlights: they have Hop+. */
    canChange: plan.data?.plan === "plus",
    /** The Hop+ offer, to render once on the page. */
    offer: <HopPlusDialog open={offering} onClose={() => setOffering(false)} />,
  };
}
