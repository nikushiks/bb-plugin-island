import AppKit
import Combine

enum IslandLayer: String, Equatable {
    case collapsed, toast, flash, overview, approval, question, plan, generic, settings
    var isPanel: Bool { ![.collapsed, .toast, .flash].contains(self) }
}

struct IslandFlash: Equatable {
    let text: String
    let symbol: String
    let tone: String // "done", "deny", "error"
}

@MainActor
final class PanelActions: ObservableObject {
    @Published private(set) var busy: Set<String> = []
    @Published var message = ""
    @Published var isError = false
    private var clear: Task<Void, Never>?
    func run(_ key: String, success: String = "", _ operation: @escaping @MainActor () async throws -> Void) {
        guard busy.insert(key).inserted else { return }
        clear?.cancel()
        message = ""
        Task {
            defer { busy.remove(key) }
            do {
                try await operation()
                if !success.isEmpty { notify(success, error: false) }
            } catch {
                notify(String(error.localizedDescription.prefix(220)), error: true)
            }
        }
    }
    func notify(_ text: String, error: Bool) {
        clear?.cancel()
        message = text
        isError = error
        clear = Task {
            try? await Task.sleep(for: .seconds(error ? 8 : 2.2))
            if !Task.isCancelled { message = "" }
        }
    }
}

@MainActor
final class IslandPresentation: ObservableObject {
    @Published var expanded = false
    @Published var pinned = false
    @Published var settingsOpen = false
    @Published var editing = false
    /// An inline editor that is open but maybe not focused: "Other answer…" or plan feedback.
    @Published var inlineOpen = false
    /// Bumped to ask the attention card to close its inline editors.
    @Published var dismissInline = 0
    @Published var keyboardOpened = false
    @Published var interactionKey: String?
    @Published var heroThreadID: String?
    @Published var replyingThreadID: String?
    @Published var filter = "all"
    @Published var toast: IslandAlert?
    @Published var flash: IslandFlash?

    weak var controller: NotchWindowController?
    let client: IslandClient
    let actions = PanelActions()
    let audio = SoundEngine()
    private var toastTimer: Task<Void, Never>?
    private var flashTimer: Task<Void, Never>?
    private var confirmationUntil: Date = .distantPast
    private(set) var expandedAt: Date = .distantPast
    private var lastHoverOpenedKey: String?
    private var previousSoundMode = "soft"
    private var deferred: [IslandAlert] = []
    private var toastQueue: [IslandAlert] = []
    private(set) var locked = false
    private var observers: [(NotificationCenter, NSObjectProtocol)] = []

    init(client: IslandClient) { self.client = client }
    var settings: IslandSettings { client.snapshot?.settings ?? IslandSettings() }
    var threads: [IslandThread] { client.snapshot?.threads ?? [] }
    var isMuted: Bool { settings.soundMode == "off" }
    private(set) var menuTracking = false
    var holding: Bool { pinned || editing || menuTracking || flash != nil || Date() < confirmationUntil }

    var cards: [CardEntry] {
        threads.flatMap { thread in thread.interactions.map { CardEntry(thread: thread, interaction: $0) } }
    }
    var currentCard: CardEntry? {
        guard let interactionKey else { return nil }
        return cards.first { $0.id == interactionKey }
    }
    var layer: IslandLayer {
        if flash != nil { return .flash }
        if expanded {
            if settingsOpen { return .settings }
            if let card = currentCard {
                switch card.interaction.kind {
                case "approval": return .approval
                case "plan": return .plan
                case "question": return .question
                default: return .generic
                }
            }
            return .overview
        }
        return toast != nil ? .toast : .collapsed
    }

    func expand(key: Bool) {
        guard !locked else { return }
        if !expanded { expandedAt = Date() }
        expanded = true
        controller?.refresh()
        if key { makeKey() }
    }
    func canHoverOpen(_ thread: IslandThread) -> Bool {
        expanded && !editing && settings.hoverToOpenDone
            && thread.status == "done_unread"
            && !actions.busy.contains(thread.id)
            && lastHoverOpenedKey != "\(thread.id)/\(thread.updatedAtMs)"
    }
    func markHoverOpened(_ thread: IslandThread) {
        lastHoverOpenedKey = "\(thread.id)/\(thread.updatedAtMs)"
    }
    func makeKey() { controller?.focus() }
    func collapse() {
        expanded = false
        editing = false
        inlineOpen = false
        settingsOpen = false
        keyboardOpened = false
        interactionKey = nil
        replyingThreadID = nil
        controller?.resign()
        controller?.refresh()
    }
    func toggleFromKeyboard() {
        if expanded { collapse() } else { keyboardOpened = true; expand(key: true) }
    }
    func cancelEditing() {
        replyingThreadID = nil
        editing = false
        if inlineOpen { dismissInline &+= 1 }
        controller?.resign()
    }
    /// Esc peels one layer at a time: an inline editor, then Settings, and only then the whole island.
    func escape() {
        if editing || inlineOpen || replyingThreadID != nil {
            cancelEditing()
        } else if settingsOpen {
            settingsOpen = false
        } else {
            collapse()
        }
    }
    func backToList() {
        interactionKey = nil
        settingsOpen = false
    }
    func showInteraction(thread id: String) {
        guard let card = cards.first(where: { $0.thread.id == id }) else { return }
        settingsOpen = false
        interactionKey = card.id
        expand(key: false)
    }
    func step(_ by: Int) {
        let all = cards
        guard !all.isEmpty else { return }
        let index = all.firstIndex { $0.id == interactionKey } ?? 0
        interactionKey = all[(index + by + all.count) % all.count].id
    }
    func moveHero(_ by: Int, in list: [IslandThread]) {
        guard !list.isEmpty else { return }
        let index = list.firstIndex { $0.id == heroThreadID } ?? 0
        heroThreadID = list[max(0, min(list.count - 1, index + by))].id
    }
    func holdForConfirmation() { confirmationUntil = Date().addingTimeInterval(1.5) }
    func previewSound(_ kind: String, volume: Double? = nil) {
        var values = settings
        if let volume { values.soundVolume = volume }
        audio.play(kind, settings: values, preview: true)
    }
    func toggleMute() {
        if !isMuted { previousSoundMode = settings.soundMode }
        setting("soundMode", isMuted ? previousSoundMode : "off")
    }
    func setting(_ key: String, _ value: Any) {
        actions.run("setting-" + key) { try await self.client.action("settings", [key: value]) }
    }
    func openThread(_ id: String) async throws {
        try await client.action("open", ["threadId": id])
        if !pinned { collapse() }
        BBLauncher.activate()
    }

    // A short confirmation drop. Afterwards the next waiting card, the list, or the resting island returns.
    func showFlash(_ text: String, symbol: String, tone: String) {
        let resolved = interactionKey
        flash = IslandFlash(text: text, symbol: symbol, tone: tone)
        flashTimer?.cancel()
        flashTimer = Task {
            do { try await Task.sleep(for: .seconds(1.1)) } catch { return }
            flash = nil
            let remaining = cards.filter { $0.id != resolved }
            if !remaining.isEmpty, expanded {
                interactionKey = remaining[0].id
            } else {
                interactionKey = nil
                if !pinned && !(controller?.mouseInside ?? false) { collapse() }
            }
            controller?.refresh()
        }
    }

    func receive(_ alert: IslandAlert) {
        if locked {
            deferred.append(alert)
            if deferred.count > 32 { deferred.removeFirst() }
            return
        }
        let settings = self.settings
        audio.play(alert.kind, thread: alert.threadId, settings: settings)
        let attention = ["approval", "question", "plan"].contains(alert.kind)
        if attention && settings.autoExpandAttention {
            if !editing && flash == nil, let card = cards.first(where: { $0.thread.id == alert.threadId }) {
                settingsOpen = false
                interactionKey = card.id
            }
            expand(key: false)
            holdForConfirmation()
        } else if settings.toastSeconds > 0 && !expanded {
            toastQueue.append(alert)
            if toastQueue.count > 32 { toastQueue.removeFirst() }
            if toast == nil { presentNextToast() }
        }
    }

    private func presentNextToast() {
        toastTimer?.cancel()
        guard !locked, !toastQueue.isEmpty, settings.toastSeconds > 0 else {
            toast = nil
            toastQueue.removeAll()
            return
        }
        toast = toastQueue.removeFirst()
        let duration = settings.toastSeconds
        toastTimer = Task {
            do { try await Task.sleep(for: .seconds(duration)) } catch { return }
            presentNextToast()
        }
    }

    func openToast() {
        guard let toast else { return }
        presentNextToast()
        if ["approval", "question", "plan"].contains(toast.kind), cards.contains(where: { $0.thread.id == toast.threadId }) {
            showInteraction(thread: toast.threadId)
            makeKey()
        } else {
            actions.run("open-" + toast.threadId) { try await self.openThread(toast.threadId) }
        }
    }

    func watchSession() {
        let workspace = NSWorkspace.shared.notificationCenter
        let distributed = DistributedNotificationCenter.default()
        func observe(_ center: NotificationCenter, _ name: Notification.Name, _ action: @escaping @MainActor @Sendable () -> Void) {
            let token = center.addObserver(forName: name, object: nil, queue: .main) { _ in
                MainActor.assumeIsolated { action() }
            }
            observers.append((center, token))
        }
        observe(.default, NSMenu.didBeginTrackingNotification) { [weak self] in self?.menuTracking = true }
        observe(.default, NSMenu.didEndTrackingNotification) { [weak self] in self?.menuTracking = false }
        for name in [NSWorkspace.screensDidWakeNotification, NSWorkspace.sessionDidBecomeActiveNotification] {
            observe(workspace, name) { [weak self] in self?.audio.quietUntil = Date().addingTimeInterval(5) }
        }
        observe(distributed, .init("com.apple.screenIsLocked")) { [weak self] in
            self?.locked = true
            self?.toastTimer?.cancel()
            self?.toastQueue.removeAll()
            self?.toast = nil
            self?.collapse()
        }
        observe(distributed, .init("com.apple.screenIsUnlocked")) { [weak self] in
            guard let self else { return }
            locked = false
            audio.quietUntil = Date().addingTimeInterval(5)
            let alerts = deferred
            deferred.removeAll()
            for alert in alerts { receive(alert) }
            controller?.refresh()
        }
    }
    func stop() {
        for (center, observer) in observers { center.removeObserver(observer) }
        observers.removeAll()
        toastTimer?.cancel()
        flashTimer?.cancel()
        audio.stop()
    }
}
