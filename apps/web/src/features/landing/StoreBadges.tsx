import { APP_STORE_URL, GOOGLE_PLAY_URL } from "@hop/shared";
import type { ReactNode } from "react";
import { cx } from "../../components/ui/cx";

/**
 * The app on the App Store and Google Play, as glass buttons in the
 * landing page's own style, each with its store's mark.
 */
export function StoreBadges({ className }: { className?: string }) {
  return (
    <div className={cx("flex flex-wrap items-center justify-center gap-3", className)}>
      <StoreButton
        href={APP_STORE_URL}
        lead="Download on the"
        store="App Store"
        icon={<AppleMark />}
      />
      <StoreButton
        href={GOOGLE_PLAY_URL}
        lead="Get it on"
        store="Google Play"
        icon={<PlayMark />}
      />
    </div>
  );
}

function StoreButton({
  href,
  lead,
  store,
  icon,
}: {
  href: string;
  lead: string;
  store: string;
  icon: ReactNode;
}) {
  return (
    <a
      href={href}
      aria-label={`${lead} ${store}`}
      className="group inline-flex h-13 items-center gap-3 rounded-2xl border border-white/10 bg-white/[0.05] pr-5 pl-4 text-left backdrop-blur transition hover:border-white/20 hover:bg-white/[0.09] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white active:scale-[0.98]"
    >
      <span className="size-6 shrink-0 text-white transition group-hover:scale-105">{icon}</span>
      <span className="flex flex-col leading-none">
        <span className="text-[11px] font-medium text-white/55">{lead}</span>
        <span className="mt-1 text-[17px] font-semibold tracking-[-0.01em] text-white">
          {store}
        </span>
      </span>
    </a>
  );
}

function AppleMark() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className="size-full">
      <path d="M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701" />
    </svg>
  );
}

function PlayMark() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className="size-full">
      <path d="M22.018 13.298l-3.919 2.218-3.515-3.493 3.543-3.521 3.891 2.202a1.49 1.49 0 0 1 0 2.594zM1.337.924a1.486 1.486 0 0 0-.112.568v21.017c0 .217.045.419.124.6l11.155-11.087L1.337.924zm12.207 10.065l3.258-3.238L3.45.195a1.466 1.466 0 0 0-.946-.179l11.04 10.973zm0 2.067l-11 10.933c.298.036.612-.016.906-.183l13.324-7.54-3.23-3.21z" />
    </svg>
  );
}
