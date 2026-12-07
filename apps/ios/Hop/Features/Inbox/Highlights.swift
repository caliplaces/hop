import SwiftUI

/// Highlights' tab: the clips the athlete chose to keep, from every event,
/// in one grid. With Hop+ they keep clips here from the viewer's star, and
/// take them out the same way. Without it, the tab says what Highlights are. Once Hop+ has ended they're only to watch, save and delete,
/// and a word says they'll go (the API removes them HIGHLIGHTS_GRACE_DAYS
/// later, after an email that reached the athlete).
struct HighlightsView: View {
    let model: InboxModel

    @Environment(Session.self) private var session
    @Environment(HopPlus.self) private var hopPlus
    @State private var showingHopPlus = false

    private var color: PaletteColor { session.me?.paletteColor ?? Palette.brand }
    private var status: PlanStatus? { hopPlus.status }
    private var isFree: Bool { status?.plan == .free }
    private var count: Int {
        status?.highlights?.clips ?? model.clips[InboxModel.highlights]?.items.count ?? 0
    }

    var body: some View {
        ClipGrid(listKey: InboxModel.highlights, model: model, showsKept: false) {
            if let status, isFree, count > 0 {
                HighlightsNudge(status: status) { showingHopPlus = true }
                    .padding(.horizontal, 16)
                    .padding(.bottom, 12)
            }
        } empty: {
            ContentUnavailableView {
                Label(isFree ? "Keep your best clips" : "No Highlights yet", systemImage: "star")
            } description: {
                Text(isFree
                    ? "With Hop+, keep the clips you love in Highlights, from every event in one place."
                    : "Open a clip and tap the star to keep it here, from any event.")
            } actions: {
                if isFree {
                    // Styled like the empty Inbox's "Share my link": filled
                    // with the athlete's colour, with text that reads on it.
                    Button { showingHopPlus = true } label: {
                        Text("Get Hop+")
                            .font(.headline)
                            .foregroundStyle(color.onColor)
                            .padding(.horizontal, 8)
                    }
                    .buttonStyle(.glassProminent)
                    .controlSize(.large)
                    .tint(color.color)
                    .padding(.top, 8)
                }
            }
        }
        .navigationTitle("Highlights")
        .navigationSubtitle(Self.summary(count))
        .refreshable {
            async let plan: Void = hopPlus.refresh(api: session.api)
            await model.refresh(api: session.api, activeHopId: session.me?.activeHopId)
            await plan
        }
        .sheet(isPresented: $showingHopPlus) { HopPlusView() }
    }

    /// "12 clips", or what Highlights are for while there are none.
    nonisolated static func summary(_ count: Int) -> String {
        switch count {
        case 0: String(localized: "Keep your best clips here")
        case 1: String(localized: "1 clip")
        default: String(localized: "\(count) clips")
        }
    }
}

/// Hop+ has ended and Highlights are left: they can't change any more, and
/// they go after the grace days. How many go and when, once the athlete has
/// been told. Tapping it opens Hop+.
struct HighlightsNudge: View {
    let status: PlanStatus
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 14) {
                Image(systemName: leaving > 0 ? "clock.badge.exclamationmark" : "star.slash")
                    .font(.title2)
                    .foregroundStyle(leaving > 0 ? .orange : Theme.muted)
                    .symbolRenderingMode(.hierarchical)
                VStack(alignment: .leading, spacing: 3) {
                    Text(Self.title(status))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Theme.ink)
                    Text(Self.detail(status))
                        .font(.footnote)
                        .foregroundStyle(Theme.muted)
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Theme.muted)
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(.rect(cornerRadius: 22))
            .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 22))
        }
        .buttonStyle(.plain)
    }

    private var leaving: Int { status.expiring?.highlights ?? 0 }

    /// "3 Highlights leave on 23 November", or that Hop+ has ended.
    nonisolated static func title(_ status: PlanStatus, now: Date = .now, calendar: Calendar = .current) -> String {
        guard let expiring = status.expiring, let leaving = expiring.highlights, leaving > 0 else {
            return String(localized: "Your Hop+ has ended")
        }
        let day = ExpiryNudge.day(expiring, now: now, calendar: calendar)
        return leaving == 1
            ? String(localized: "1 Highlight leaves \(day)")
            : String(localized: "\(leaving) Highlights leave \(day)")
    }

    nonisolated static func detail(_ status: PlanStatus) -> String {
        if (status.expiring?.highlights ?? 0) > 0 {
            return String(localized: "Save the ones you want, or get Hop+ again to keep them.")
        }
        let days = status.highlights?.graceDays ?? 15
        return String(localized: "Your Highlights stay for \(days) days after it ends, then they’re deleted. Save the ones you want, or get Hop+ again to keep them and add more.")
    }
}
