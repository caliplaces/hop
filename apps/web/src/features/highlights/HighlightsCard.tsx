import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Star } from "lucide-react";
import { queries } from "../../lib/queries";
import { Tiles, useNearScreen } from "../inbox/EventCard";

/** "12 clips", or what Highlights are for while there are none. */
export function highlightsSummary(clips: number): string {
  if (clips === 0) return "Keep your best clips here";
  return clips === 1 ? "1 clip" : `${clips} clips`;
}

function Cover({ clips }: { clips: number }) {
  const [ref, near] = useNearScreen<HTMLDivElement>();
  const cover = useQuery({ ...queries.highlightsCover(), enabled: clips > 0 && near });
  const files = cover.data ?? [];
  return (
    <div ref={ref} className="size-full">
      {clips === 0 || (cover.isSuccess && files.length === 0) ? (
        <div className="grid size-full place-items-center bg-linear-to-br from-[color-mix(in_oklab,var(--accent)_55%,transparent)] to-[color-mix(in_oklab,var(--accent)_12%,transparent)]">
          <Star className="-mt-10 size-16 fill-white/90 text-white/90" strokeWidth={1.5} />
        </div>
      ) : cover.isPending ? (
        <div className="skeleton size-full" />
      ) : (
        <Tiles clips={files} />
      )}
    </div>
  );
}

/**
 * The athlete's Highlights, first among the inbox's events: the clips they
 * chose to keep, with the newest as the cover.
 */
export function HighlightsCard({ clips }: { clips: number }) {
  return (
    <Link
      to="/app/highlights"
      className="group relative block h-60 overflow-hidden rounded-(--radius-card) bg-surface-2 shadow-soft transition duration-200 hover:shadow-lift active:scale-[0.985]"
    >
      <Cover clips={clips} />
      <div className="pointer-events-none absolute inset-0 bg-linear-to-b from-transparent from-35% to-black/75" />
      <div className="absolute inset-x-0 bottom-0 flex flex-col gap-1.5 p-5 text-white">
        <div className="flex gap-1.5">
          <span className="badge border border-white/20 bg-black/30 backdrop-blur-xl">
            <Star className="size-3 fill-current" /> Hop+
          </span>
        </div>
        <h2 className="truncate text-2xl font-bold tracking-tight">Highlights</h2>
        <p className="text-sm text-white/85 tabular-nums">{highlightsSummary(clips)}</p>
      </div>
    </Link>
  );
}
