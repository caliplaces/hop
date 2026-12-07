import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useFeedback } from "../../components/ui/feedback";
import { ApiError } from "../../lib/api";
import { queries } from "../../lib/queries";
import { HopPlusDialog } from "../plus/HopPlusOffer";
import { changeHighlights } from "./changeHighlights";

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

  const mutation = useMutation(
    changeHighlights(queryClient, {
      changed: (ids, keep) => toast(changed(ids.length, keep)),
      failed: (reason, done) => {
        if (reason instanceof ApiError && reason.code === "hop_plus_required") {
          queryClient.invalidateQueries({ queryKey: ["plan"] });
          offerPlus((plan.data?.highlights?.clips ?? 0) > 0);
        } else {
          toast(
            done.length > 0
              ? "Not every clip could be changed. Try again."
              : "Highlights couldn’t be changed. Try again.",
            "error",
          );
        }
      },
    }),
  );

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
