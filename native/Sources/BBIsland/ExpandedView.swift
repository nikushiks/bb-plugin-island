import SwiftUI

private struct ListHeightKey: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = max(value, nextValue()) }
}

// Every expanded layer shares the same flanking header: nothing is ever placed behind the camera.
struct PanelLayer: View {
    @ObservedObject var client: IslandClient
    @ObservedObject var state: IslandPresentation
    @ObservedObject var geometry: IslandGeometry
    @ObservedObject var actions: PanelActions
    let layer: IslandLayer

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            PanelHeader(state: state, geometry: geometry, layer: layer)
            if !actions.message.isEmpty {
                HStack(spacing: 6) {
                    Image(systemName: actions.isError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                        .font(.system(size: 9.5, weight: .semibold))
                    Text(actions.message).font(.system(size: 10.5, weight: .medium)).lineLimit(2)
                    Spacer(minLength: 0)
                }
                .foregroundStyle(actions.isError ? Ink.error.bright : Ink.done.bright)
                .padding(.horizontal, 9).padding(.vertical, 5)
                .background((actions.isError ? Ink.error.base : Ink.done.base).opacity(0.10),
                            in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                .padding(.horizontal, 10).padding(.top, 4)
            }
            if client.snapshot == nil {
                HStack(spacing: 7) {
                    ProgressView().controlSize(.mini)
                    Text(client.connectionStatus).font(.system(size: 11)).foregroundStyle(.white.opacity(0.5))
                }
                .frame(maxWidth: .infinity).padding(.vertical, 18)
            } else {
                switch layer {
                case .settings: IslandSettingsView(client: client, presentation: state, actions: actions)
                case .approval, .question, .plan, .generic:
                    if let card = state.currentCard {
                        AttentionDeck(thread: card.thread, interaction: card.interaction,
                                      client: client, presentation: state, actions: actions)
                            .id(card.id)
                    }
                default: OverviewList(state: state, actions: actions, client: client)
                }
            }
            if state.keyboardOpened {
                Text(layer == .overview ? "↑↓ switch   esc close" : "esc close")
                    .font(.system(size: 9, weight: .medium, design: .monospaced)).foregroundStyle(.white.opacity(0.26))
                    .frame(maxWidth: .infinity).padding(.top, 2)
            }
            Color.clear.frame(height: 10)
        }
        .font(.system(size: 11.5)).foregroundStyle(.white)
    }
}

private struct PanelHeader: View {
    @ObservedObject var state: IslandPresentation
    @ObservedObject var geometry: IslandGeometry
    let layer: IslandLayer

    var body: some View {
        HStack(spacing: 0) {
            leading.frame(maxWidth: .infinity, alignment: .leading)
            if geometry.notched { Color.clear.frame(width: geometry.notchWidth + 12) } else { Spacer(minLength: 8) }
            trailing.frame(maxWidth: .infinity, alignment: .trailing)
        }
        .padding(.leading, 12).padding(.trailing, 9)
        .frame(height: geometry.band)
    }

    @ViewBuilder private var leading: some View {
        if layer == .overview {
            let threads = state.threads
            let waiting = threads.filter(\.needsAttention).count
            let live = threads.filter { $0.status == "running" }.count
            HStack(spacing: 5) {
                if waiting > 0 {
                    StatusDot(tone: Ink.approval, size: 5, pulse: true)
                    Text("\(waiting) waiting").foregroundStyle(Ink.approval.bright)
                } else if live > 0 {
                    StatusDot(tone: Ink.working, size: 5)
                    Text("\(live) live").foregroundStyle(.white.opacity(0.72))
                } else {
                    Text("BB Island").foregroundStyle(.white.opacity(0.40))
                }
            }
            .font(.system(size: 10.5, weight: .medium)).monospacedDigit().lineLimit(1)
        } else {
            Button { state.backToList() } label: {
                HStack(spacing: 3) {
                    Image(systemName: "chevron.left").font(.system(size: 9, weight: .bold))
                    Text("Sessions").font(.system(size: 10.5, weight: .medium))
                }
                .foregroundStyle(.white.opacity(0.62)).contentShape(Rectangle())
            }
            .buttonStyle(Pressable()).accessibilityLabel("Back to sessions")
        }
    }

    @ViewBuilder private var trailing: some View {
        HStack(spacing: 1) {
            switch layer {
            case .approval, .question, .plan, .generic:
                let cards = state.cards
                if cards.count > 1 {
                    let index = (cards.firstIndex { $0.id == state.interactionKey } ?? 0) + 1
                    IconControl("Previous request", symbol: "chevron.left", size: 18) { state.step(-1) }
                    Text("\(index)/\(cards.count)").font(.system(size: 9.5, weight: .medium)).monospacedDigit()
                        .foregroundStyle(.white.opacity(0.5)).fixedSize()
                    IconControl("Next request", symbol: "chevron.right", size: 18) { state.step(1) }
                }
                if let card = state.currentCard {
                    IconControl("Open in BB", symbol: "arrow.up.right") {
                        state.actions.run("open-" + card.thread.id) { try await state.openThread(card.thread.id) }
                    }
                }
            default:
                IconControl(state.isMuted ? "Unmute sounds" : "Mute sounds",
                            symbol: state.isMuted ? "speaker.slash" : "speaker.wave.2") { state.toggleMute() }
                IconControl(state.pinned ? "Unpin" : "Pin open", symbol: state.pinned ? "pin.fill" : "pin",
                            selected: state.pinned) { state.pinned.toggle() }
                IconControl(state.settingsOpen ? "Close settings" : "Settings",
                            symbol: state.settingsOpen ? "checkmark" : "gearshape") { state.settingsOpen.toggle() }
            }
        }
    }
}

private enum Filter: String, CaseIterable {
    case all = "All", needs = "Needs", live = "Live", done = "Done"
    func includes(_ t: IslandThread) -> Bool {
        switch self {
        case .all: true
        case .needs: t.needsAttention || t.status == "failed"
        case .live: t.status == "running"
        case .done: t.status == "done_unread"
        }
    }
}

private struct OverviewList: View {
    @ObservedObject var state: IslandPresentation
    @ObservedObject var actions: PanelActions
    @ObservedObject var client: IslandClient
    @State private var listHeight: CGFloat = 0

    var body: some View {
        let threads = state.threads
        let filter = Filter(rawValue: state.filter) ?? .all
        let matches = threads.filter(filter.includes)
        let hero = matches.first { $0.id == state.heroThreadID } ?? matches.first
        VStack(alignment: .leading, spacing: 0) {
            let pills = Filter.allCases.filter { $0 == .all || $0 == filter || threads.contains(where: $0.includes) }
            if pills.count > 1 {
                HStack(spacing: 2) {
                    ForEach(pills, id: \.self) { item in
                        FilterPill(title: item.rawValue, count: item == .all ? 0 : threads.filter(item.includes).count,
                                   selected: item == filter, tint: item == .needs ? Ink.approval.bright : nil) {
                            state.filter = item.rawValue
                        }
                    }
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 10).padding(.top, 4).frame(height: 28)
            }
            if matches.isEmpty {
                HStack(spacing: 8) {
                    PixelPetView(status: "idle", px: 2, animate: false, sleeping: true)
                    Text(filter == .all ? "All clear" : filter == .live ? "No live threads" : "Nothing here")
                        .font(.system(size: 11, weight: .medium)).foregroundStyle(.white.opacity(0.42))
                }
                .frame(maxWidth: .infinity).padding(.vertical, 20)
            } else {
                ScrollView(.vertical, showsIndicators: false) {
                    VStack(alignment: .leading, spacing: 2) {
                        if let hero {
                            HeroCard(thread: hero, client: client, presentation: state, actions: actions)
                                .id(hero.id)
                                .padding(.bottom, 3)
                        }
                        ForEach(matches.filter { $0.id != hero?.id }) { thread in
                            MiniRow(thread: thread, client: client, presentation: state, actions: actions)
                        }
                    }
                    .padding(.horizontal, 8).padding(.top, 4)
                    .background(GeometryReader { Color.clear.preference(key: ListHeightKey.self, value: $0.size.height) })
                }
                .frame(height: max(1, min(listHeight, IslandMetrics.listCap)))
                .edgeFeather(9)
                .onPreferenceChange(ListHeightKey.self) { value in
                    MainActor.assumeIsolated { if abs(listHeight - value) > 0.5 { listHeight = value } }
                }
            }
        }
    }
}

private struct FilterPill: View {
    let title: String
    let count: Int
    let selected: Bool
    let tint: Color?
    let action: () -> Void
    @State private var hover = false
    var body: some View {
        Button(action: action) {
            HStack(spacing: 3) {
                Text(title)
                if count > 0 {
                    Text(String(count)).monospacedDigit()
                        .foregroundStyle(tint ?? .white.opacity(selected ? 0.7 : 0.4))
                }
            }
            .font(.system(size: 10.5, weight: .medium))
            .foregroundStyle(.white.opacity(selected ? 1 : hover ? 0.72 : 0.46))
            .padding(.horizontal, 7).frame(height: 20)
            .background(Color.white.opacity(selected ? 0.12 : 0), in: Capsule())
            .contentShape(Capsule())
        }
        .buttonStyle(Pressable()).onHover { hover = $0 }
        .accessibilityLabel(title + (count > 0 ? ", \(count)" : ""))
    }
}
