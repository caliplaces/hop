import { type InboxFile, PLUS_LAPSE_DAYS } from "@hop/shared";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ChevronLeft, Download } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { Button } from "../components/ui/Button";
import { EmptyState } from "../components/ui/EmptyState";
import type { AthleteMe } from "../features/account/AccountDialog";
import { RequireAthlete } from "../features/account/RequireAthlete";
import { highlightsSummary } from "../features/highlights/HighlightsCard";
import { useHighlights } from "../features/highlights/useHighlights";
import { DownloadSheet } from "../features/inbox/DownloadSheet";
import { FileGrid, FileGridSkeleton } from "../features/inbox/FileGrid";
import { LoadMore } from "../features/inbox/LoadMore";
import { HighlightsNudge } from "../features/inbox/Nudges";
import { viewingAfter } from "../features/inbox/neighbour";
import { SelectionBar } from "../features/inbox/SelectionBar";
import { useInboxActions } from "../features/inbox/useInboxActions";
import { Viewer } from "../features/inbox/Viewer";
import { HopPlusDialog } from "../features/plus/HopPlusOffer";
import { listAllHighlights } from "../lib/download";
import { queries } from "../lib/queries";

/**
 * The clips the athlete chose to keep, from every event, as an event's page:
 * a grid to watch, download, delete or take out of Highlights. Once Hop+
 * has ended they're only to look at, save and delete, and a word says
 * they'll go.
 */
function HighlightsPage({ me }: { me: AthleteMe }) {
  const plan = useQuery(queries.plan());
  const free = plan.data?.plan === "free";
  const prices = useQuery({ ...queries.prices(), enabled: free });
  const [offering, setOffering] = useState(false);
  const getPlus = free && prices.data?.length ? () => setOffering(true) : undefined;

  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [viewingId, setViewingId] = useState<string | null>(null);
  const filesQuery = useInfiniteQuery(queries.highlights());
  const files = useMemo(
    () => filesQuery.data?.pages.flatMap((p) => p.files) ?? [],
    [filesQuery.data],
  );
  const actions = useInboxActions(me.handle);
  const highlights = useHighlights();
  const clips = plan.data?.highlights?.clips ?? files.length;

  const toggle = useCallback(
    (id: string) =>
      setSelected((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      }),
    [],
  );
  const open = useCallback((file: InboxFile) => setViewingId(file.id), []);
  const stopSelecting = () => {
    setSelecting(false);
    setSelected(new Set());
  };

  const viewingIndex = viewingId ? files.findIndex((f) => f.id === viewingId) : -1;
  const viewing = viewingIndex >= 0 ? files[viewingIndex] : undefined;
  const prev = viewingIndex > 0 ? files[viewingIndex - 1] : undefined;
  const next = viewingIndex >= 0 ? files[viewingIndex + 1] : undefined;

  /** After clips leave the list, the viewer moves on to one still there, or closes. */
  const moveOnFrom = (removedIds: string[]) =>
    setViewingId((current) =>
      current
        ? viewingAfter(
            files.map((f) => f.id),
            current,
            new Set(removedIds),
          )
        : null,
    );

  const deleteFromViewer = async (file: InboxFile) => {
    if (await actions.remove([file.id])) moveOnFrom([file.id]);
  };
  // Here, a kept clip is only ever taken out, and it leaves the list at
  // once, so the viewer moves on to the next one first. Should taking it out
  // fail, it comes back to the list, a swipe away.
  const unkeepFromViewer = async (file: InboxFile) => {
    if (highlights.busy) return;
    moveOnFrom([file.id]);
    await highlights.change([file.id], false);
  };

  const downloadAll = () =>
    actions.download(
      async () => (filesQuery.hasNextPage ? listAllHighlights() : files),
      files.length,
      filesQuery.hasNextPage,
    );
  const downloadSelected = () => {
    const chosen = files.filter((f) => selected.has(f.id));
    return actions.download(async () => chosen, chosen.length, false);
  };

  return (
    <>
      <Link
        to="/app"
        className="-ml-1.5 inline-flex items-center gap-0.5 rounded-full px-1.5 py-1 text-sm font-semibold text-muted transition hover:text-fg"
      >
        <ChevronLeft className="size-4" /> Inbox
      </Link>
      <div className="mt-2 flex flex-wrap items-end justify-between gap-x-4 gap-y-3">
        <div className="min-w-0">
          <h1 className="truncate text-4xl font-bold tracking-tight">Highlights</h1>
          <p className="mt-1 text-[15px] text-muted tabular-nums">
            {filesQuery.data ? highlightsSummary(clips) : " "}
          </p>
        </div>
        {files.length > 0 && !selecting && (
          <div className="flex gap-2">
            <Button variant="soft" onClick={() => setSelecting(true)}>
              Select
            </Button>
            <Button onClick={downloadAll} disabled={actions.downloading}>
              <Download className="size-4" /> {actions.downloading ? "Preparing…" : "Download all"}
            </Button>
          </div>
        )}
      </div>

      {free && clips > 0 && plan.data && (
        <div className="mt-6 lg:w-1/2">
          <HighlightsNudge
            graceDays={plan.data.highlights?.graceDays ?? PLUS_LAPSE_DAYS}
            expiring={plan.data.expiring}
            onGetPlus={getPlus}
          />
        </div>
      )}

      <div className="mt-6">
        {filesQuery.isPending ? (
          <FileGridSkeleton />
        ) : !filesQuery.data ? (
          // The first read failed: not the same as having none.
          <EmptyState
            title="Couldn’t load your Highlights"
            action={<Button onClick={() => filesQuery.refetch()}>Try again</Button>}
          >
            Check your connection and try again.
          </EmptyState>
        ) : files.length === 0 ? (
          <EmptyState
            title={free ? "Keep your best clips" : "No Highlights yet"}
            action={
              getPlus && (
                <Button onClick={getPlus} className="mt-1">
                  Get Hop+
                </Button>
              )
            }
          >
            {free
              ? `With Hop+, keep the clips you love in Highlights, from every event in one place.${getPlus ? "" : " Get it in the Hop iPhone app."}`
              : "Open a clip and tap the star to keep it here, from any event."}
          </EmptyState>
        ) : (
          <FileGrid
            files={files}
            selecting={selecting}
            selected={selected}
            onOpen={open}
            onToggle={toggle}
            showKept={false}
            footer={
              filesQuery.hasNextPage && (
                <LoadMore
                  onLoad={() => filesQuery.fetchNextPage()}
                  loading={filesQuery.isFetchingNextPage}
                  failed={filesQuery.isFetchNextPageError}
                />
              )
            }
          />
        )}
      </div>

      {selecting && (
        <SelectionBar
          count={selected.size}
          total={files.length}
          onSelectAll={() => setSelected(new Set(files.map((f) => f.id)))}
          onClear={() => setSelected(new Set())}
          busy={actions.downloading || actions.removing || highlights.busy}
          onCancel={stopSelecting}
          onDownload={downloadSelected}
          onDelete={async () => {
            if (await actions.remove([...selected])) stopSelecting();
          }}
          // Once Hop+ has ended, Highlights stay as they are.
          highlights={
            highlights.canChange
              ? {
                  action: "remove",
                  onClick: async () => {
                    if (await highlights.change([...selected], false)) stopSelecting();
                  },
                }
              : undefined
          }
        />
      )}
      {viewing && (
        <Viewer
          file={viewing}
          position={{ index: viewingIndex, total: Math.max(clips, files.length) }}
          onClose={() => setViewingId(null)}
          onDelete={deleteFromViewer}
          onBlocked={moveOnFrom}
          onPrev={prev ? () => setViewingId(prev.id) : undefined}
          onNext={next ? () => setViewingId(next.id) : undefined}
          onKeep={highlights.canChange ? unkeepFromViewer : undefined}
          keeping={highlights.busy}
        />
      )}
      <DownloadSheet files={actions.sheetFiles} onClose={actions.closeSheet} />
      {highlights.offer}
      <HopPlusDialog open={offering} onClose={() => setOffering(false)} />
    </>
  );
}

export function Highlights() {
  return <RequireAthlete>{(me) => <HighlightsPage me={me} />}</RequireAthlete>;
}
