import SwiftUI

private struct Ticker<Content: View>: View {
    let live: Bool
    @ViewBuilder let content: () -> Content
    var body: some View {
        if live {
            TimelineView(.periodic(from: .now, by: 1)) { _ in content() }
        } else {
            content()
        }
    }
}

private extension IslandThread {
    var tags: [String] { [providerShort, projectName].filter { !$0.isEmpty } }
}

@MainActor
private struct ThreadOps {
    let thread: IslandThread
    let client: IslandClient
    let presentation: IslandPresentation
    let actions: PanelActions

    func open(_ id: String? = nil) {
        let target = id ?? thread.id
        actions.run("open-" + target) { try await presentation.openThread(target) }
    }
    func act(_ name: String, _ success: String, extra: [String: Any] = [:]) {
        let id = thread.id
        actions.run(id, success: success) {
            try await client.action(name, ["threadId": id].merging(extra) { _, new in new })
            presentation.holdForConfirmation()
        }
    }
    func activate() {
        if thread.needsAttention { presentation.showInteraction(thread: thread.id) } else { open() }
    }
    func reply() {
        presentation.heroThreadID = thread.id
        presentation.replyingThreadID = thread.id
        presentation.editing = true
        presentation.makeKey()
    }
    private static let hoverOpenDuration: Double = 0.40
    private static let hoverOpenGuard: Double = 0.24
    func hoverOpen(_ id: String) {
        presentation.markHoverOpened(thread)
        open(id)
    }
    static var openDelayNs: Duration { .milliseconds(Int(hoverOpenDuration * 1000)) }
    static func settleWait(since expandedAt: Date) -> Duration? {
        let elapsed = Date().timeIntervalSince(expandedAt)
        let remaining = hoverOpenGuard - elapsed
        return remaining > 0.01 ? .milliseconds(Int((remaining * 1000).rounded(.up))) : nil
    }
    static var barDuration: Double { hoverOpenDuration }
}

// Rest briefly on a finished unread row to jump straight into that thread in BB without clicking.
// A slim emerald edge fills during the dwell; leaving the row or hovering an action button cancels it.
private struct HoverOpenDone: ViewModifier {
    let thread: IslandThread
    let active: Bool
    let paused: Bool
    let radius: CGFloat
    @ObservedObject var presentation: IslandPresentation
    let onOpen: () -> Void
    @State private var progress: CGFloat = 0
    @State private var task: Task<Void, Never>?

    private var armed: Bool { active && !paused && presentation.canHoverOpen(thread) }

    func body(content: Content) -> some View {
        content
            .overlay(alignment: .bottomLeading) {
                GeometryReader { proxy in
                    Rectangle()
                        .fill(Ink.done.bright.opacity(progress > 0 ? 0.85 : 0))
                        .frame(width: proxy.size.width * progress, height: 1.5)
                }
                .frame(height: 1.5)
                .allowsHitTesting(false)
            }
            .clipShape(RoundedRectangle(cornerRadius: radius, style: .continuous))
            .onAppear { if armed { start() } }
            .onChange(of: armed) { _, now in now ? start() : reset() }
            .onChange(of: thread.status) { _, _ in if !armed { reset() } }
            .onDisappear { reset() }
    }

    private func start() {
        task?.cancel()
        progress = 0
        let expandedAt = presentation.expandedAt
        task = Task { @MainActor in
            if let wait = ThreadOps.settleWait(since: expandedAt) {
                do { try await Task.sleep(for: wait) } catch { return }
            }
            guard !Task.isCancelled, armed else { reset(); return }
            withAnimation(.linear(duration: ThreadOps.barDuration)) { progress = 1 }
            do { try await Task.sleep(for: ThreadOps.openDelayNs) } catch { return }
            guard !Task.isCancelled, armed else { reset(); return }
            progress = 0
            onOpen()
        }
    }

    private func reset() {
        task?.cancel()
        task = nil
        if progress != 0 {
            withAnimation(.easeOut(duration: 0.12)) { progress = 0 }
        }
    }
}

private extension View {
    func hoverOpenDone(_ thread: IslandThread, active: Bool, paused: Bool, radius: CGFloat,
                       presentation: IslandPresentation, onOpen: @escaping () -> Void) -> some View {
        modifier(HoverOpenDone(thread: thread, active: active, paused: paused, radius: radius,
                               presentation: presentation, onOpen: onOpen))
    }
}
// The promoted session: companion, title and tags, the last prompt and a live status line.
struct HeroCard: View {
    let thread: IslandThread
    @ObservedObject var client: IslandClient
    @ObservedObject var presentation: IslandPresentation
    @ObservedObject var actions: PanelActions
    @State private var hover = false
    @State private var hoverActions = false
    @State private var draft = ""
    @State private var childrenOpen = false
    @FocusState private var replyFocused: Bool

    private var ops: ThreadOps { ThreadOps(thread: thread, client: client, presentation: presentation, actions: actions) }
    private var replying: Bool { presentation.replyingThreadID == thread.id }
    private var settings: IslandSettings { presentation.settings }

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .center, spacing: 8) {
                Companion(thread: thread, showPet: settings.showPixelPet).frame(width: 18, height: 14)
                Text(thread.title).font(.system(size: 12.5, weight: .medium)).foregroundStyle(.white.opacity(0.95))
                    .lineLimit(1).truncationMode(.tail)
                if let tag = thread.tags.first {
                    Tag(text: String(tag.prefix(12))).fixedSize()
                }
                Spacer(minLength: 4)
                Ticker(live: thread.status == "running") {
                    Text(thread.age).font(.system(size: 9.5)).monospacedDigit().foregroundStyle(.white.opacity(0.42))
                        .fixedSize()
                }
            }
            .frame(height: 18)
            if !thread.lastUserPrompt.isEmpty {
                Text("You: " + thread.lastUserPrompt).font(.system(size: 10.5)).foregroundStyle(.white.opacity(0.48))
                    .lineLimit(1).padding(.leading, 26)
            }
            HStack(spacing: 6) {
                Text(thread.status == "done_unread" && thread.lastAssistantPreview.isEmpty ? "Done — hover or click to jump" : thread.statusLine)
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(thread.status == "idle" ? .white.opacity(0.46) : thread.tone.bright)
                    .lineLimit(hover && thread.status == "done_unread" ? 3 : 1)
                if settings.showContextUsage, let fill = thread.contextUsage?.fillPercent {
                    Text("\(Int(fill.rounded()))%").font(.system(size: 9, design: .monospaced))
                        .foregroundStyle(fill >= 85 ? Ink.approval.bright : .white.opacity(0.34))
                        .help("Context window usage")
                }
                if thread.backgroundTaskCount > 0 {
                    Text("\(thread.backgroundTaskCount) bg").font(.system(size: 9, design: .monospaced))
                        .foregroundStyle(.white.opacity(0.40)).help(thread.backgroundTaskLabels.joined(separator: "\n"))
                }
                Spacer(minLength: 0)
                if let first = thread.interactions.first {
                    let tone = Ink.tone(interaction: first.kind)
                    Button { ops.activate() } label: {
                        Text(first.kind == "question" ? "Answer →" : "Review →")
                            .font(.system(size: 9.5, weight: .semibold)).foregroundStyle(tone.bright)
                            .padding(.horizontal, 6).padding(.vertical, 2)
                            .background(tone.base.opacity(0.18), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                    }
                    .buttonStyle(Pressable())
                }
            }
            .padding(.leading, 26)
            // Hover actions float over the line with no backing of their own: the text underneath fades out
            // instead, so the buttons sit cleanly on Black and on Liquid Glass alike.
            .mask {
                HStack(spacing: 0) {
                    Color.black
                    if showsCluster {
                        LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing).frame(width: 20)
                        Color.clear.frame(width: clusterWidth)
                    }
                }
            }
            .overlay(alignment: .trailing) {
                if showsCluster { cluster }
            }
            if settings.showSubtasks && !thread.subtasks.isEmpty { subtasks }
            if replying { replyField }
        }
        .padding(.horizontal, 10).padding(.vertical, 9)
        .background(Color.white.opacity(hover ? 0.095 : 0.065), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        .hoverOpenDone(thread, active: hover, paused: hoverActions || replying, radius: 9,
                       presentation: presentation) { ops.hoverOpen(thread.id) }
        .contentShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
        .onTapGesture { ops.activate() }
        .onHover { hover = $0; if !$0 { hoverActions = false } }
        .animation(.easeOut(duration: 0.14), value: hover)
        .onChange(of: replyFocused) { _, focused in if replying { presentation.editing = focused } }
        .onChange(of: replying) { _, open in if open { Task { @MainActor in await Task.yield(); replyFocused = true } } }
        .onAppear { if replying { Task { @MainActor in await Task.yield(); replyFocused = true } } }
        .onDisappear { if replying && replyFocused { presentation.editing = false } }
    }

    private var showsCluster: Bool { hover && !thread.needsAttention }
    private var clusterWidth: CGFloat {
        let extras = [thread.status == "running", thread.status == "failed" && thread.failedTurnRequestId != nil, thread.isUnread]
        return CGFloat(2 + extras.filter { $0 }.count) * 18
    }

    private var cluster: some View {
        HStack(spacing: 0) {
            IconControl("Quick reply", symbol: "arrowshape.turn.up.left", size: 18) { ops.reply() }
            if thread.status == "running" {
                IconControl("Stop turn", symbol: "stop.fill", size: 18) { ops.act("stop", "Stopped") }
            }
            if thread.status == "failed", let id = thread.failedTurnRequestId {
                IconControl("Retry turn", symbol: "arrow.clockwise", size: 18) { ops.act("retry", "Retry requested", extra: ["turnRequestId": id]) }
            }
            if thread.isUnread {
                IconControl("Mark read", symbol: "checkmark", size: 18) { ops.act("mark-read", "Marked read") }
            }
            IconControl("Archive", symbol: "archivebox", size: 18) { ops.act("archive", "Archived") }
        }
        .disabled(actions.busy.contains(thread.id))
        .onHover { hoverActions = $0 }
        .transition(.opacity)
    }

    private var subtasks: some View {
        VStack(alignment: .leading, spacing: 2) {
            Button { childrenOpen.toggle() } label: {
                HStack(spacing: 4) {
                    Image(systemName: "chevron.right").font(.system(size: 7.5, weight: .bold))
                        .rotationEffect(.degrees(childrenOpen ? 90 : 0))
                    Text("\(thread.subtasks.count) subtask" + (thread.subtasks.count == 1 ? "" : "s"))
                    if thread.subtasks.contains(where: { $0.status == "running" }) {
                        Circle().fill(Ink.working.bright).frame(width: 4, height: 4)
                    }
                }
                .font(.system(size: 9.5, weight: .medium)).foregroundStyle(.white.opacity(0.42)).contentShape(Rectangle())
            }
            .buttonStyle(Pressable())
            if childrenOpen {
                VStack(alignment: .leading, spacing: 1) {
                    ForEach(thread.subtasks) { child in
                        Button { ops.open(child.id) } label: {
                            HStack(spacing: 6) {
                                Circle().fill(Ink.tone(status: child.status, activity: child.activityKind ?? "working").bright)
                                    .frame(width: 4, height: 4)
                                Text(child.title).font(.system(size: 10)).foregroundStyle(.white.opacity(0.70)).lineLimit(1)
                                Spacer(minLength: 4)
                                if !child.model.isEmpty {
                                    Text(child.model).font(.system(size: 9, design: .monospaced)).foregroundStyle(.white.opacity(0.32)).lineLimit(1)
                                }
                            }
                            .frame(height: 16).contentShape(Rectangle())
                        }
                        .buttonStyle(Pressable(scale: 0.985)).help(child.activityLine)
                    }
                }
                .padding(.leading, 8)
                .overlay(alignment: .leading) { Rectangle().fill(Color.white.opacity(0.12)).frame(width: 1) }
            }
        }
        .padding(.leading, 26).padding(.top, 2)
    }

    private var replyField: some View {
        HStack(spacing: 6) {
            TextField("Reply…", text: $draft).textFieldStyle(.plain).font(.system(size: 11))
                .focused($replyFocused).onSubmit(send)
                .onExitCommand { close() }
            Button(action: send) {
                Image(systemName: "arrow.up").font(.system(size: 9, weight: .bold)).foregroundStyle(.black)
                    .frame(width: 18, height: 18).background(Color.white.opacity(canSend ? 0.94 : 0.3), in: Circle())
            }
            .keyboardShortcut(.return, modifiers: .command).buttonStyle(Pressable())
            .disabled(!canSend).accessibilityLabel("Send reply")
        }
        .padding(.leading, 10).padding(.trailing, 4).frame(height: 26)
        .background(Color.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .padding(.top, 5)
        .simultaneousGesture(TapGesture().onEnded { presentation.makeKey() })
    }

    private var canSend: Bool {
        !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && draft.utf16.count <= 16_000 && !actions.busy.contains(thread.id)
    }
    private func close() {
        presentation.replyingThreadID = nil
        replyFocused = false
        presentation.editing = false
    }
    private func send() {
        guard canSend else { return }
        let text = draft, id = thread.id
        actions.run(id) {
            try await client.action("reply", ["threadId": id, "text": text])
            if draft == text { draft = "" }
            close()
            presentation.showFlash("Sent", symbol: "checkmark", tone: "done")
        }
    }
}

// Resting sessions: a dot, a title and quiet tags. Actions only appear under the pointer.
struct MiniRow: View {
    let thread: IslandThread
    @ObservedObject var client: IslandClient
    @ObservedObject var presentation: IslandPresentation
    @ObservedObject var actions: PanelActions
    @State private var hover = false
    @State private var hoverActions = false
    private var ops: ThreadOps { ThreadOps(thread: thread, client: client, presentation: presentation, actions: actions) }

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 8) {
                StatusDot(tone: thread.tone, size: 6, pulse: thread.status.hasPrefix("needs_"))
                Text(thread.title).font(.system(size: 11.5)).foregroundStyle(.white.opacity(hover ? 1 : 0.78)).lineLimit(1)
                Spacer(minLength: 4)
                if hover {
                    HStack(spacing: 0) {
                        IconControl("Show details", symbol: "chevron.up.chevron.down", size: 18) { presentation.heroThreadID = thread.id }
                        IconControl("Quick reply", symbol: "arrowshape.turn.up.left", size: 18) { ops.reply() }
                        if thread.isUnread {
                            IconControl("Mark read", symbol: "checkmark", size: 18) { ops.act("mark-read", "Marked read") }
                        }
                        if thread.status == "running" {
                            IconControl("Stop turn", symbol: "stop.fill", size: 18) { ops.act("stop", "Stopped") }
                        }
                    }
                    .disabled(actions.busy.contains(thread.id))
                    .onHover { hoverActions = $0 }
                    .transition(.opacity)
                } else {
                    if let tag = thread.tags.first { Tag(text: String(tag.prefix(10))) }
                    Ticker(live: thread.status == "running") {
                        Text(thread.age).font(.system(size: 9.5)).monospacedDigit().foregroundStyle(.white.opacity(0.42))
                            .frame(minWidth: 26, alignment: .trailing)
                    }
                }
            }
            .frame(height: 20)
            if hover && thread.status == "done_unread" {
                Text(thread.lastAssistantPreview.isEmpty ? "Done — opening in BB" : thread.lastAssistantPreview)
                    .font(.system(size: 10, weight: .medium)).foregroundStyle(Ink.done.bright.opacity(0.92))
                    .lineLimit(2).padding(.leading, 14).padding(.bottom, 2)
                    .transition(.opacity)
            }
        }
        .padding(.horizontal, 9).padding(.vertical, 3)
        .background(Color.white.opacity(hover ? 0.08 : 0), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        .hoverOpenDone(thread, active: hover, paused: hoverActions, radius: 7,
                       presentation: presentation) { ops.hoverOpen(thread.id) }
        .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
        .onTapGesture { ops.activate() }
        .onHover { hover = $0; if !$0 { hoverActions = false } }
        .animation(.easeOut(duration: 0.14), value: hover)
        .help(thread.statusLine)
    }
}
