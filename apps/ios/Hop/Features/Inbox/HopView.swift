import SwiftUI

/// One event's clips as a grid of tall tiles, newest first.
struct HopView: View {
    let hopId: String
    let model: InboxModel

    @Environment(Session.self) private var session

    private var hop: Hop? { model.hops.first { $0.id == hopId } }

    var body: some View {
        ClipGrid(listKey: hopId, model: model) {
            ContentUnavailableView(
                "No clips here yet",
                systemImage: "film.stack",
                description: Text("Clips sent to this event will show up here.")
            )
        }
        .navigationTitle(hop?.title ?? "")
        .navigationSubtitle(hop?.summary ?? "")
        .refreshable {
            await model.refresh(api: session.api, activeHopId: session.me?.activeHopId)
        }
    }
}

/// One list's clips (an event's, or Highlights) as a grid of tall tiles,
/// newest first, loading more as they scroll. A tile opens the viewer.
struct ClipGrid<Header: View, Empty: View>: View {
    /// The list in `model.clips`: an event's id, or `InboxModel.highlights`.
    let listKey: String
    let model: InboxModel
    /// Whether tiles show which clips are in Highlights.
    var showsKept = true
    @ViewBuilder var header: Header
    /// Shown once the list turns out to be empty.
    @ViewBuilder var empty: Empty

    @Environment(Session.self) private var session
    @State private var viewing: Selection?
    /// The clip the viewer shows, so the grid keeps its tile in view.
    @State private var showing: String?

    private struct Selection: Identifiable {
        let id: String
    }

    private var list: InboxModel.ClipList { model.clips[listKey] ?? InboxModel.ClipList() }

    var body: some View {
        ScrollViewReader { scroller in
            grid
                // Keeps the tile of the clip showing on screen, so closing the
                // viewer lands where it left off: when the viewer moves on, and
                // when its tile comes back after a refresh dropped its page.
                .onChange(of: ReturnTile(id: showing, isLoaded: showingIsLoaded)) { _, tile in
                    guard let id = tile.id, tile.isLoaded, viewing != nil else { return }
                    scroller.scrollTo(id, anchor: .center)
                }
        }
        .background(Theme.canvas)
        .task { if !list.loadedOnce { await loadMore() } }
        .fullScreenCover(item: $viewing) { selection in
            ClipViewer(hopId: listKey, startAt: selection.id, model: model, showing: $showing)
        }
    }

    private var showingIsLoaded: Bool {
        guard let showing else { return false }
        return list.items.contains { $0.id == showing }
    }

    /// The tile to keep in view, and whether it's loaded.
    private struct ReturnTile: Equatable {
        let id: String?
        let isLoaded: Bool
    }

    private var grid: some View {
        ScrollView {
            header
            if list.loadedOnce, list.items.isEmpty {
                empty.padding(.top, 60)
            }
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 108), spacing: 3)], spacing: 3) {
                ForEach(list.items) { clip in
                    Button {
                        showing = clip.id
                        viewing = Selection(id: clip.id)
                    } label: {
                        ClipTile(clip: clip, showsKept: showsKept)
                    }
                    .buttonStyle(.plain)
                    .id(clip.id)
                    .onAppear {
                        if clip.id == list.items.last?.id { Task { await loadMore() } }
                    }
                }
            }
            .padding(.horizontal, 3)
            if list.isLoading {
                ProgressView().padding(24)
            } else if let failed = list.failed {
                VStack(spacing: 8) {
                    Text(failed).font(.footnote).foregroundStyle(Theme.muted)
                    Button("Try Again") { Task { await loadMore() } }
                        .buttonStyle(.glass)
                }
                .padding(24)
            }
        }
    }

    private func loadMore() async {
        await model.loadMore(in: listKey, api: session.api)
    }
}

extension ClipGrid where Header == EmptyView {
    init(listKey: String, model: InboxModel, showsKept: Bool = true, @ViewBuilder empty: () -> Empty) {
        self.init(listKey: listKey, model: model, showsKept: showsKept, header: { EmptyView() }, empty: empty)
    }
}

/// A clip in the grid: its thumbnail, who sent it, whether it's a video,
/// and whether it's in Highlights.
struct ClipTile: View {
    let clip: Clip
    var showsKept = true

    private var showsStar: Bool { showsKept && clip.isKept }

    var body: some View {
        Color.clear
            .aspectRatio(9 / 16, contentMode: .fit)
            .overlay { ThumbnailView(clip: clip) }
            .overlay(alignment: .bottom) {
                LinearGradient(colors: [.clear, .black.opacity(0.55)], startPoint: .top, endPoint: .bottom)
                    .frame(height: 56)
            }
            .overlay(alignment: .bottomLeading) {
                ContributorLabel(clip: clip)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.white)
                    .padding(7)
            }
            .overlay(alignment: .topLeading) {
                if showsStar {
                    Image(systemName: "star.fill")
                        .font(.caption2)
                        .foregroundStyle(.yellow)
                        .shadow(color: .black.opacity(0.5), radius: 3)
                        .padding(7)
                        .transition(.scale.combined(with: .opacity))
                }
            }
            .animation(.spring(duration: 0.3), value: showsStar)
            .overlay(alignment: .topTrailing) {
                if clip.isVideo {
                    Image(systemName: "play.fill")
                        .font(.caption2)
                        .foregroundStyle(.white)
                        .shadow(radius: 3)
                        .padding(7)
                }
            }
            .clipShape(.rect(cornerRadius: 10))
            .contentShape(.rect(cornerRadius: 10))
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text(label))
            .accessibilityValue(Text(clip.sentAt, format: .relative(presentation: .named)))
    }
}

extension ClipTile {
    /// "Video from @mia", and ", in Highlights" when the tile shows it.
    private var label: String {
        let from = clip.isVideo
            ? String(localized: "Video from \(clip.contributor)")
            : String(localized: "Photo from \(clip.contributor)")
        return showsStar ? String(localized: "\(from), in Highlights") : from
    }
}

/// Who sent a clip, with a seal when they were signed in.
struct ContributorLabel: View {
    let clip: Clip

    var body: some View {
        HStack(spacing: 3) {
            if clip.contributorVerified {
                Image(systemName: "checkmark.seal.fill")
                    .accessibilityLabel("Signed in")
            }
            Text(verbatim: clip.contributor)
                .lineLimit(1)
        }
    }
}
