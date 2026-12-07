import Foundation
import Testing
@testable import Hop

private func clipJSON(_ id: String, hop: String = "jam", createdAt: Int, kept: Bool? = nil) -> String {
    let keptJSON = kept.map { #","kept":\#($0)"# } ?? ""
    return #"{"id":"\#(id)","hopId":"\#(hop)","name":"IMG_1.MOV","mime":"video/mp4","size":1000,"hasThumbnail":true,"contributorName":"@mia","contributorVerified":true,"note":null,"createdAt":\#(createdAt)\#(keptJSON)}"#
}

private func page(_ clips: String..., next: String? = nil) -> String {
    #"{"files":[\#(clips.joined(separator: ","))],"nextCursor":\#(next.map { "\"\($0)\"" } ?? "null")}"#
}

private let hopsJSON = #"{"hops":[{"id":"jam","slug":"jam","title":"Jam","status":"open","createdAt":1,"fileCount":3,"totalBytes":3000}]}"#

/// Who asked for what: the path, and the IDs a Highlights change sent.
private func ids(_ body: Data) -> [String] {
    struct Body: Decodable { let ids: [String] }
    return (try? JSONDecoder().decode(Body.self, from: body))?.ids ?? []
}

@MainActor
@Suite("Highlights", .serialized)
struct HighlightsTests {
    let server = StubServer(host: "highlights.test")

    /// Jam's three clips (c kept), and Highlights with c in them.
    private func serve(add: @escaping @Sendable () -> (Int, String) = { (200, #"{"ids":["a"]}"#) }) {
        server.reply = { request in
            switch request.url?.path {
            case "/api/me/hops":
                (200, hopsJSON)
            case "/api/me/files":
                (200, page(clipJSON("a", createdAt: 3, kept: false), clipJSON("b", createdAt: 2, kept: false), clipJSON("c", createdAt: 1, kept: true)))
            case "/api/me/highlights":
                (200, page(clipJSON("c", createdAt: 1, kept: true)))
            case "/api/me/highlights/add":
                add()
            case "/api/me/highlights/remove":
                (200, #"{"ids":["c"]}"#)
            default:
                (404, "{}")
            }
        }
    }

    private func loaded() async -> (InboxModel, APIClient) {
        let model = InboxModel()
        let api = server.client(token: "hs_t")
        await model.refresh(api: api, activeHopId: nil)
        await model.loadMore(in: InboxModel.highlights, api: api)
        return (model, api)
    }

    private func kept(_ model: InboxModel, in list: String) -> [String] {
        (model.clips[list]?.items ?? []).filter(\.isKept).map(\.id)
    }

    @Test func listsThemFromTheirOwnEndpoint() async {
        serve()
        let (model, api) = await loaded()
        #expect(model.clips[InboxModel.highlights]?.items.map(\.id) == ["c"])
        let asked = server.requests.first { $0.request.url?.path == "/api/me/highlights" }?.request.url
        #expect(asked?.query() == nil)

        // A refresh reloads them too, once they've been shown.
        await model.refresh(api: api, activeHopId: nil)
        #expect(server.requests.filter { $0.request.url?.path == "/api/me/highlights" }.count == 2)
        #expect(model.clips[InboxModel.highlights]?.items.map(\.id) == ["c"])
    }

    @Test func keepingShowsEverywhereAtOnceInTheAPIsOrder() async throws {
        serve()
        let (model, api) = await loaded()
        let a = try #require(model.clips["jam"]?.items.first)
        #expect(try await model.setKept(a, true, api: api))
        #expect(kept(model, in: "jam") == ["a", "c"])
        #expect(model.clips[InboxModel.highlights]?.items.map(\.id) == ["a", "c"])
        let sent = try #require(server.requests.first { $0.request.url?.path == "/api/me/highlights/add" })
        #expect(ids(sent.body) == ["a"])
        #expect(model.changingKept.isEmpty)
    }

    @Test func takingOutLeavesHighlights() async throws {
        serve()
        let (model, api) = await loaded()
        let c = try #require(model.clips[InboxModel.highlights]?.items.first)
        #expect(try await model.setKept(c, false, api: api))
        #expect(kept(model, in: "jam") == [])
        #expect(model.clips[InboxModel.highlights]?.items.isEmpty == true)
    }

    @Test func theClipShowingReadsAsTakenOut() async throws {
        serve()
        let (model, api) = await loaded()
        // The viewer holds on to c while it shows, though Highlights drop it.
        let c = try #require(model.clips[InboxModel.highlights]?.items.first)
        #expect(try await model.setKept(c, false, api: api))
        #expect(!model.latest(c).isKept)
        #expect(InboxModel.clips([], keeping: model.latest(c)).map(\.isKept) == [false])
    }

    @Test func goesBackAsItWasWhenRefused() async throws {
        serve(add: { (403, #"{"error":"hop_plus_required","message":"Highlights come with Hop+."}"#) })
        let (model, api) = await loaded()
        let a = try #require(model.clips["jam"]?.items.first)
        await #expect(throws: APIError.self) { try await model.setKept(a, true, api: api) }
        #expect(kept(model, in: "jam") == ["c"])
        #expect(model.clips[InboxModel.highlights]?.items.map(\.id) == ["c"])
        #expect(!model.latest(a).isKept)
    }

    @Test func isntUndoneByAPageAskedForBeforeIt() async throws {
        serve()
        let (model, api) = await loaded()
        let a = try #require(model.clips["jam"]?.items.first)

        // A refresh is on its way, from before a is kept, and lands after.
        server.held = ["/api/me/files", "/api/me/highlights"]
        let refreshing = Task { await model.refresh(api: api, activeHopId: nil) }
        try await server.waitForRequest("/api/me/files")
        try await server.waitForRequests(count: 2) { $0.url?.path == "/api/me/highlights" }
        #expect(try await model.setKept(a, true, api: api))
        server.release()
        await refreshing.value
        #expect(kept(model, in: "jam") == ["a", "c"])
        // Highlights' own page from before hasn't a in it, but a stays.
        #expect(model.clips[InboxModel.highlights]?.items.map(\.id) == ["a", "c"])

        // A page asked for after the API confirmed it is believed, though: it
        // was changed elsewhere since (on the website, say).
        server.held = []
        await model.refresh(api: api, activeHopId: nil)
        #expect(kept(model, in: "jam") == ["c"])
        #expect(model.clips[InboxModel.highlights]?.items.map(\.id) == ["c"])
    }

    @Test func theClipShowingFollowsAChangeMadeElsewhere() async throws {
        serve()
        let (model, api) = await loaded()
        let a = try #require(model.clips["jam"]?.items.first)
        #expect(try await model.setKept(a, true, api: api))
        // The viewer holds on to a, kept, from Highlights.
        let showing = try #require(model.clips[InboxModel.highlights]?.items.first { $0.id == "a" })
        // Then it's taken out on the website (the API lists it unkept), and
        // a refresh says so.
        await model.refresh(api: api, activeHopId: nil)
        #expect(model.clips[InboxModel.highlights]?.items.map(\.id) == ["c"])
        #expect(!model.latest(showing).isKept)
    }

    @Test func aRefusedKeepLeavesTheClipTakenOut() async throws {
        serve(add: { (403, #"{"error":"hop_plus_required","message":"Highlights come with Hop+."}"#) })
        let (model, api) = await loaded()
        // The viewer holds on to c while it shows: taken out, then kept again.
        let c = try #require(model.clips[InboxModel.highlights]?.items.first)
        #expect(try await model.setKept(c, false, api: api))
        await #expect(throws: APIError.self) { try await model.setKept(model.latest(c), true, api: api) }
        #expect(!model.latest(c).isKept)
        #expect(model.clips[InboxModel.highlights]?.items.isEmpty == true)
    }

    @Test func aDeletedClipLeavesHighlightsToo() async throws {
        serve()
        server.reply = { [reply = server.reply] request in
            request.httpMethod == "DELETE" ? (200, #"{"ok":true}"#) : reply(request)
        }
        let (model, api) = await loaded()
        let c = try #require(model.clips[InboxModel.highlights]?.items.first)
        try await model.delete(c, api: api)
        #expect(model.clips["jam"]?.items.map(\.id) == ["a", "b"])
        #expect(model.clips[InboxModel.highlights]?.items.isEmpty == true)
        #expect(model.hops.first?.fileCount == 2)
    }

    @Test func aDeletedClipStaysOutWhenItsChangeFailsAfter() async throws {
        serve()
        server.reply = { [reply = server.reply] request in
            switch (request.httpMethod, request.url?.path) {
            case ("DELETE", _): (200, #"{"ok":true}"#)
            case (_, "/api/me/highlights/remove"): (403, #"{"error":"hop_plus_required","message":"Highlights come with Hop+."}"#)
            default: reply(request)
            }
        }
        let (model, api) = await loaded()
        let c = try #require(model.clips[InboxModel.highlights]?.items.first)
        // Taking c out is on its way when it's deleted; then it fails.
        server.held = ["/api/me/highlights/remove"]
        let removing = Task { try await model.setKept(c, false, api: api) }
        try await server.waitForRequest("/api/me/highlights/remove")
        try await model.delete(c, api: api)
        server.release()
        _ = await removing.result
        #expect(model.clips[InboxModel.highlights]?.items.isEmpty == true)
        #expect(model.clips["jam"]?.items.map(\.id) == ["a", "b"])
    }

    @Test func aDeletedClipDoesntComeBackWithAPageAskedForBefore() async throws {
        serve()
        server.reply = { [reply = server.reply] request in
            request.httpMethod == "DELETE" ? (200, #"{"ok":true}"#) : reply(request)
        }
        let (model, api) = await loaded()
        let c = try #require(model.clips[InboxModel.highlights]?.items.first)
        server.held = ["/api/me/files", "/api/me/highlights"]
        let refreshing = Task { await model.refresh(api: api, activeHopId: nil) }
        try await server.waitForRequest("/api/me/files")
        try await server.waitForRequests(count: 2) { $0.url?.path == "/api/me/highlights" }
        try await model.delete(c, api: api)
        server.release()
        await refreshing.value
        #expect(model.clips["jam"]?.items.map(\.id) == ["a", "b"])
        #expect(model.clips[InboxModel.highlights]?.items.isEmpty == true)
    }

    @Test func readsWhichClipsAreKept() throws {
        let decode = { (json: String) in try JSONDecoder().decode(Clip.self, from: Data(json.utf8)) }
        #expect(try decode(clipJSON("a", createdAt: 1, kept: true)).isKept)
        #expect(try !decode(clipJSON("a", createdAt: 1, kept: false)).isKept)
        // Older servers don't say.
        #expect(try !decode(clipJSON("a", createdAt: 1)).isKept)
    }
}

struct HighlightsWordingTests {
    /// Friday 15 January 2027, 08:00 UTC.
    private let now = Date(timeIntervalSince1970: 1_800_000_000)
    private var utc: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        return calendar
    }

    private func status(expiring: String = "null", highlights: Int = 3) throws -> PlanStatus {
        let json = """
        {"plan":"free","storage":{"usedBytes":0,"limitBytes":1},"retentionDays":30,"subscription":null,
         "appAccountToken":"1b4e28ba-2fa1-11d2-883f-0016d3cca427",
         "plans":{"free":{"storageBytes":1,"retentionDays":30},"plus":{"storageBytes":2,"retentionDays":null}},
         "revision":1,"expiring":\(expiring),"highlights":{"clips":\(highlights),"graceDays":15}}
        """
        return try JSONDecoder().decode(PlanStatus.self, from: Data(json.utf8))
    }

    @Test func readsThePlan() throws {
        let plan = try status(expiring: #"{"clips":4,"on":"2027-01-16","at":1,"highlights":2}"#)
        #expect(plan.highlights == PlanStatus.Highlights(clips: 3, graceDays: 15))
        #expect(plan.expiring?.highlights == 2)
    }

    @Test func saysHopPlusEndedUntilTheyreNoticed() throws {
        let plan = try status()
        #expect(HighlightsNudge.title(plan, now: now, calendar: utc) == "Your Hop+ has ended")
        #expect(HighlightsNudge.detail(plan).contains("stay for 15 days"))
    }

    @Test func thenHowManyLeaveAndWhen() throws {
        let one = try status(expiring: #"{"clips":3,"on":"2027-01-16","at":1,"highlights":1}"#)
        #expect(HighlightsNudge.title(one, now: now, calendar: utc) == "1 Highlight leaves tomorrow")
        let all = try status(expiring: #"{"clips":2,"on":"2027-01-16","at":1,"highlights":2}"#)
        #expect(HighlightsNudge.title(all, now: now, calendar: utc) == "2 Highlights leave tomorrow")
        // The inbox's banner says Highlights when that's all they are…
        #expect(ExpiryNudge.title(try #require(all.expiring), now: now, calendar: utc) == "2 Highlights leave tomorrow")
        // …and clips when some aren't.
        #expect(ExpiryNudge.title(try #require(one.expiring), now: now, calendar: utc) == "3 clips leave tomorrow")
    }

    @Test func countsThemOnTheCard() {
        #expect(HighlightsView.summary(0) == "Keep your best clips here")
        #expect(HighlightsView.summary(1) == "1 clip")
        #expect(HighlightsView.summary(12) == "12 clips")
    }
}
