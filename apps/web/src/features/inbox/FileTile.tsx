import type { InboxFile } from "@hop/shared";
import { Check, Film, ImageIcon, Play, Star } from "lucide-react";
import { memo, useState } from "react";
import { cx } from "../../components/ui/cx";
import { ContributorLabel } from "./ContributorLabel";

function Thumbnail({ file }: { file: InboxFile }) {
  const [failed, setFailed] = useState(false);
  if (!file.hasThumbnail || failed) {
    const Icon = file.mime.startsWith("image/") ? ImageIcon : Film;
    return (
      <div className="grid size-full place-items-center bg-surface-2 text-subtle">
        <Icon className="size-7" strokeWidth={1.6} />
      </div>
    );
  }
  return (
    <img
      src={`/api/me/files/${file.id}/thumbnail`}
      alt=""
      loading="lazy"
      decoding="async"
      className="size-full object-cover transition duration-300 group-hover:scale-[1.03]"
      onError={() => setFailed(true)}
    />
  );
}

type Props = {
  file: InboxFile;
  selecting: boolean;
  selected: boolean;
  onOpen: (file: InboxFile) => void;
  onToggle: (id: string) => void;
  /** Marks clips in Highlights; not on Highlights' own page, where they all are. */
  showKept: boolean;
};

/** Memoised: the grid can hold hundreds of tiles and re-renders on every selection change. */
export const FileTile = memo(function FileTile({
  file,
  selecting,
  selected,
  onOpen,
  onToggle,
  showKept,
}: Props) {
  const isVideo = file.mime.startsWith("video/");
  return (
    <li className="animate-fade-up">
      <button
        type="button"
        onClick={() => (selecting ? onToggle(file.id) : onOpen(file))}
        aria-pressed={selecting ? selected : undefined}
        aria-label={`${isVideo ? "Video" : "Photo"} ${file.name} from ${file.contributorName ?? "unknown"}${file.kept ? ", in Highlights" : ""}`}
        className={cx(
          "group relative block aspect-[4/5] w-full overflow-hidden rounded-2xl bg-surface-2 transition active:scale-[0.98] sm:rounded-3xl",
          // Inset so the ring never bleeds into the page gutter.
          selected && "ring-4 ring-accent ring-inset",
        )}
      >
        <Thumbnail file={file} />
        {isVideo && (
          <span className="absolute top-2 left-2 grid size-6 place-items-center rounded-full bg-black/45 text-white backdrop-blur-sm">
            <Play className="size-3 translate-x-px fill-current" />
          </span>
        )}
        <span className="absolute inset-x-0 bottom-0 flex bg-linear-to-t from-black/80 via-black/40 to-transparent px-2.5 pt-10 pb-2 text-left text-xs font-semibold text-white sm:text-[13px]">
          <ContributorLabel file={file} />
        </span>
        {showKept && file.kept && !selecting && (
          <span className="absolute top-2 right-2 grid size-6 place-items-center rounded-full bg-black/45 text-white backdrop-blur-sm">
            <Star className="size-3.5 fill-current" />
          </span>
        )}
        {selecting && (
          <span
            className={cx(
              "absolute top-2 right-2 grid size-6 place-items-center rounded-full border-2 transition",
              selected ? "border-accent bg-accent text-on-accent" : "border-white/90 bg-black/20",
            )}
          >
            {selected && <Check className="size-3.5" strokeWidth={3} />}
          </span>
        )}
      </button>
    </li>
  );
});
