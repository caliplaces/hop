import Foundation
import Observation

/// The athlete's events and the clips in each, loaded a page at a time, and
/// their Highlights: the clips they chose to keep, from every event.
@Observable
final class InboxModel {
    /// Highlights' list in `clips`, beside each event's. No event has this
    /// id: theirs are the API's.
    static let highlights = "@highlights"

    enum Phase: Equatable {
        case loading
        case loaded
        case failed(String)
    }

    /// The clips loaded so far for one event.
    struct ClipList: Equatable {
        var items: [Clip] = []
        var nextCursor: String?
        var loadedOnce = false
        var isLoading = false
        var failed: String?
        /// How many refreshes have brought a new first page.
        var refreshes = 0

        var hasMore: Bool { !loadedOnce || nextCursor != nil }
    }

    private(set) var hops: [Hop] = []
    private(set) var phase = Phase.loading
    private(set) var clips: [String: ClipList] = [:]
    /// Clips being kept or taken out of Highlights right now.
    private(set) var changingKept: Set<String> = []

    /// Bumped each time an event's list starts over, so a page that was
    /// requested before can't be appended to the new list.
    private var generations: [String: Int] = [:]
    /// Clips known to be gone (a blocked sender's, or deleted here): kept out
    /// of any page that arrives later, including one requested before they
    /// went.
    private var dropped: Set<String> = []
    /// Pages are numbered as they're asked for…
    private var loads = 0
    /// …so a page asked for before a clip was kept (or taken out), which
    /// still says it wasn't, can't undo that: see `withChanges`.
    private var keptChanges: [String: KeptChange] = [:]

    private struct KeptChange {
        /// The clip as changed here: kept or not. Kept, it's what Highlights
        /// list until pages from after the change can list it themselves.
        let clip: Clip
        /// The last page asked for before the API confirmed it; nil while
        /// the request is out.
        let settledAfter: Int?

        var kept: Bool { clip.isKept }

        /// Whether a page, by its number, was asked for before the API
        /// confirmed the change, so may not have it yet.
        func predates(_ ticket: Int) -> Bool {
            settledAfter.map { ticket <= $0 } ?? true
        }
    }

    /// Reloads the events, then the first page of every event already shown.
    func refresh(api: APIClient, activeHopId: String?) async {
        if hops.isEmpty { phase = .loading }
        do {
            struct Reply: Decodable { let hops: [Hop] }
            let reply: Reply = try await api.get("api/me/hops")
            // The event the link uploads to comes first, then newest first.
            hops = reply.hops.sorted { a, b in
                if (a.id == activeHopId) != (b.id == activeHopId) { return a.id == activeHopId }
                return a.createdAt > b.createdAt
            }
            phase = .loaded
            clips = clips.filter { id, _ in id == Self.highlights || hops.contains { $0.id == id } }
            await withTaskGroup(of: Void.self) { group in
                for hop in hops where clips[hop.id]?.loadedOnce == true || hop.fileCount > 0 {
                    group.addTask { await self.loadFirstPage(of: hop.id, api: api) }
                }
                // Highlights once something has shown them.
                if clips[Self.highlights]?.loadedOnce == true {
                    group.addTask { await self.loadFirstPage(of: Self.highlights, api: api) }
                }
            }
        } catch {
            if hops.isEmpty { phase = .failed(error.localizedDescription) }
        }
    }

    /// The next page of an event's clips, if there is one.
    func loadMore(in hopId: String, api: APIClient) async {
        let list = clips[hopId] ?? ClipList()
        guard list.hasMore, !list.isLoading else { return }
        await load(hopId, cursor: list.nextCursor, replacing: false, api: api)
    }

    private func loadFirstPage(of hopId: String, api: APIClient) async {
        await load(hopId, cursor: nil, replacing: true, api: api)
    }

    private func load(_ hopId: String, cursor: String?, replacing: Bool, api: APIClient) async {
        if replacing { generations[hopId, default: 0] += 1 }
        let generation = generations[hopId, default: 0]
        loads += 1
        let ticket = loads
        clips[hopId, default: ClipList()].isLoading = true
        let isHighlights = hopId == Self.highlights
        var query = isHighlights ? [] : [URLQueryItem(name: "hopId", value: hopId)]
        if let cursor { query.append(URLQueryItem(name: "cursor", value: cursor)) }
        do {
            let page: ClipPage = try await api.get(isHighlights ? "api/me/highlights" : "api/me/files", query: query)
            guard generations[hopId, default: 0] == generation else { return }
            var list = clips[hopId] ?? ClipList()
            let known = replacing ? [] : list.items
            // A page can overlap the last if clips arrived meanwhile.
            list.items = known + page.files.map { withChanges($0, page: ticket) }.filter { clip in
                !known.contains { $0.id == clip.id } && !dropped.contains(clip.id)
                    // Taken out of Highlights since the page was asked for.
                    && !(isHighlights && clip.kept == false)
            }
            list.nextCursor = page.nextCursor
            if replacing { list.refreshes += 1 }
            list.loadedOnce = true
            list.failed = nil
            list.isLoading = false
            if isHighlights { list = withKept(list, page: ticket) }
            clips[hopId] = list
        } catch {
            guard generations[hopId, default: 0] == generation else { return }
            clips[hopId, default: ClipList()].isLoading = false
            // Cancelled because whoever asked went away: not a failure to show.
            guard !Self.isCancellation(error) else { return }
            clips[hopId, default: ClipList()].failed = error.localizedDescription
        }
    }

    /// Loads an event's next page once `clip` is among its last few loaded
    /// clips, so swiping on through the viewer never runs out.
    func loadMore(in hopId: String, near clip: Clip?, api: APIClient) async {
        guard let clip, let items = clips[hopId]?.items,
              let index = items.firstIndex(where: { $0.id == clip.id }),
              index >= items.count - 3
        else { return }
        await loadMore(in: hopId, api: api)
    }

    /// Loads an event's next pages until `clip` is among its clips again, as
    /// after a refresh dropped the page it was on while someone watched it.
    /// Stops at the end, on a failure, or after `maxPages`.
    func load(upTo clip: Clip, in hopId: String, api: APIClient, maxPages: Int = 20) async {
        let started = generations[hopId, default: 0]
        for _ in 0..<maxPages {
            // Superseded: its view went away, or a refresh started over.
            guard !Task.isCancelled, generations[hopId, default: 0] == started else { return }
            guard let list = clips[hopId],
                  !list.items.contains(where: { $0.id == clip.id }),
                  list.hasMore, list.failed == nil
            else { return }
            await loadMore(in: hopId, api: api)
            // Another load was already under way, or nothing changed: stop.
            guard clips[hopId]?.nextCursor != list.nextCursor else { return }
        }
    }

    private static func isCancellation(_ error: Error) -> Bool {
        error is CancellationError || (error as? URLError)?.code == .cancelled
    }

    /// An event's clips for the viewer: `items`, plus `showing` if a refresh
    /// dropped it (it was on a later page, which a refresh doesn't reload), in
    /// the API's order. The clip someone is watching never vanishes from under
    /// them; once they move on, the list follows the API again.
    static func clips(_ items: [Clip], keeping showing: Clip?) -> [Clip] {
        guard let showing, !items.contains(where: { $0.id == showing.id }) else { return items }
        let index = items.firstIndex { isOlder($0, than: showing) } ?? items.endIndex
        var clips = items
        clips.insert(showing, at: index)
        return clips
    }

    /// The API's order: newest first, then by id.
    private static func isOlder(_ clip: Clip, than other: Clip) -> Bool {
        clip.createdAt != other.createdAt ? clip.createdAt < other.createdAt : clip.id < other.id
    }

    /// Keeps a clip in Highlights, or takes it out. It shows at once, in every
    /// list, and goes back as it was if the API refuses, whose error is
    /// thrown: `hop_plus_required` once Hop+ has ended, say. True once it
    /// changed; false if it was already changing, or the API left it out
    /// (it isn't finished, or isn't the athlete's).
    @discardableResult
    func setKept(_ clip: Clip, _ keep: Bool, api: APIClient) async throws -> Bool {
        guard !changingKept.contains(clip.id) else { return false }
        changingKept.insert(clip.id)
        defer { changingKept.remove(clip.id) }
        let was = clip.isKept
        let before = keptChanges[clip.id]
        keptChanges[clip.id] = KeptChange(clip: Self.clip(clip, kept: keep), settledAfter: nil)
        mark(clip, kept: keep)
        do {
            struct Body: Encodable { let ids: [String] }
            struct Reply: Decodable { let ids: [String] }
            let reply: Reply = try await api.post(
                "api/me/highlights/\(keep ? "add" : "remove")",
                body: Body(ids: [clip.id])
            )
            // Taken out, it's out either way; kept, only if the API says so.
            let kept = keep && reply.ids.contains(clip.id)
            keptChanges[clip.id] = KeptChange(clip: Self.clip(clip, kept: kept), settledAfter: loads)
            if kept != keep { mark(clip, kept: kept) }
            return kept == keep
        } catch {
            // As it was, including an earlier change here that a clip still
            // showing reads, such as taking it out just before.
            keptChanges[clip.id] = before
            mark(clip, kept: was)
            throw error
        }
    }

    /// A clip as last changed here. For one still showing that's no longer
    /// listed, such as a clip just taken out of Highlights in their viewer.
    func latest(_ clip: Clip) -> Clip {
        guard let change = keptChanges[clip.id] else { return clip }
        return Self.clip(clip, kept: change.kept)
    }

    /// A clip from a page, kept or not as last changed here, unless the page
    /// was asked for after the API confirmed the change. Then the page is
    /// newer, as when it was changed on the website since, and what it says
    /// is what's known from now on, for a clip still showing too.
    private func withChanges(_ clip: Clip, page ticket: Int) -> Clip {
        guard let change = keptChanges[clip.id] else { return clip }
        guard change.predates(ticket) else {
            keptChanges[clip.id] = KeptChange(clip: clip, settledAfter: ticket)
            return clip
        }
        return Self.clip(clip, kept: change.kept)
    }

    /// Highlights' list from a page, plus the clips kept here that the page
    /// may not have, being asked for before the API confirmed them.
    private func withKept(_ list: ClipList, page ticket: Int) -> ClipList {
        var list = list
        for change in keptChanges.values
        where change.kept && change.predates(ticket) && !dropped.contains(change.clip.id) {
            Self.insert(change.clip, into: &list)
        }
        return list
    }

    private static func clip(_ clip: Clip, kept: Bool) -> Clip {
        var clip = clip
        clip.kept = kept
        return clip
    }

    /// Shows a clip kept, or not, wherever it's listed, and puts it in
    /// Highlights' list (where the API would list it) or takes it out.
    private func mark(_ clip: Clip, kept: Bool) {
        for (key, list) in clips {
            clips[key]?.items = list.items.map { item in
                guard item.id == clip.id else { return item }
                var item = item
                item.kept = kept
                return item
            }
        }
        guard var list = clips[Self.highlights], list.loadedOnce else { return }
        if kept {
            // Not one that's gone, as when a change fails after a delete.
            guard !dropped.contains(clip.id) else { return }
            Self.insert(clip, into: &list)
        } else {
            list.items.removeAll { $0.id == clip.id }
        }
        clips[Self.highlights] = list
    }

    /// Puts a kept clip in Highlights' list where the API would list it, if
    /// that's within the pages loaded. Past them, it comes with a later page.
    private static func insert(_ clip: Clip, into list: inout ClipList) {
        guard !list.items.contains(where: { $0.id == clip.id }) else { return }
        let clip = Self.clip(clip, kept: true)
        if let index = list.items.firstIndex(where: { isOlder($0, than: clip) }) {
            list.items.insert(clip, at: index)
        } else if list.nextCursor == nil {
            list.items.append(clip)
        }
    }

    /// Deletes a clip for good, from its event and Highlights, and updates its
    /// event's totals.
    func delete(_ clip: Clip, api: APIClient) async throws {
        try await api.delete("api/me/files/\(clip.id)")
        // Nor brought back by a page asked for before.
        dropped.insert(clip.id)
        for key in clips.keys {
            clips[key]?.items.removeAll { $0.id == clip.id }
        }
        if let index = hops.firstIndex(where: { $0.id == clip.hopId }) {
            hops[index].fileCount = max(hops[index].fileCount - 1, 0)
            hops[index].totalBytes = max(hops[index].totalBytes - clip.size, 0)
        }
    }

    /// Drops clips that are gone (a blocked sender's), from every event's
    /// list and from its counts, without waiting for a reload.
    func drop(_ ids: Set<String>) {
        guard !ids.isEmpty else { return }
        dropped.formUnion(ids)
        for (hopId, list) in clips {
            let gone = list.items.filter { ids.contains($0.id) }
            guard !gone.isEmpty else { continue }
            clips[hopId]?.items.removeAll { ids.contains($0.id) }
            if let index = hops.firstIndex(where: { $0.id == hopId }) {
                hops[index].fileCount = max(hops[index].fileCount - gone.count, 0)
                hops[index].totalBytes = max(hops[index].totalBytes - gone.reduce(0) { $0 + $1.size }, 0)
            }
        }
    }

    /// A short-lived link to stream the clip, or to download it.
    func url(for clip: Clip, download: Bool, api: APIClient) async throws -> URL {
        struct Reply: Decodable { let url: String }
        let query = download ? [URLQueryItem(name: "download", value: "1")] : []
        let reply: Reply = try await api.get("api/me/files/\(clip.id)/url", query: query)
        guard let url = api.resolve(reply.url) else { throw URLError(.badURL) }
        return url
    }
}
