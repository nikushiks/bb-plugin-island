import AppKit
import SwiftUI
import Combine
import QuartzCore

private final class IslandPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

@MainActor
private final class TrackingHost: NSHostingView<IslandSurface> {
    var hover: (() -> Void)?
    private var area: NSTrackingArea?
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func updateTrackingAreas() {
        if let area { removeTrackingArea(area) }
        super.updateTrackingAreas()
        let newArea = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .mouseMoved, .activeAlways, .inVisibleRect],
                                     owner: self, userInfo: nil)
        addTrackingArea(newArea)
        area = newArea
    }
    override func mouseEntered(with event: NSEvent) { hover?() }
    override func mouseExited(with event: NSEvent) { hover?() }
    override func mouseMoved(with event: NSEvent) { hover?() }
}

enum IslandMetrics {
    static let ear: CGFloat = 32
    static let shoulder: CGFloat = 9
    static let externalShoulder: CGFloat = 7
    static let externalActive: CGFloat = 68
    static let externalIdle: CGFloat = 44
    static let panel: CGFloat = 364
    static let plan: CGFloat = 448
    static let toast: CGFloat = 308
    static let flash: CGFloat = 248
    static let listCap: CGFloat = 290
    static let shadowX: CGFloat = 26
    static let shadowBottom: CGFloat = 34
    static let panelCanvasHeight: CGFloat = 460
    // One spring drives width, height, corner radius and shadow together; silky slide-out, tidy return.
    static let spring = Animation.spring(response: 0.44, dampingFraction: 0.85)
    static let collapseSpring = Animation.spring(response: 0.36, dampingFraction: 0.90)
    /// The panel frame shrinks only once the collapse spring has settled cleanly.
    static let shrinkDelay: Duration = .milliseconds(520)
    /// Forgiving hover strip under the collapsed ears. Downward only, so it never spills into menu bar items.
    static let hoverLip: CGFloat = 2
}

@MainActor
final class IslandGeometry: ObservableObject {
    @Published var notched = false
    @Published var notchWidth: CGFloat = 0
    @Published var notchHeight: CGFloat = 0
    @Published var menuBarHeight: CGFloat = 25
    @Published var layer: IslandLayer = .collapsed
    @Published var size = CGSize(width: 120, height: 30)
    @Published var contentWidth: CGFloat = 120
    @Published var heights: [String: CGFloat] = [:]
    var shoulder: CGFloat { notched ? IslandMetrics.shoulder : IslandMetrics.externalShoulder }
    var band: CGFloat { notched ? notchHeight : max(26, menuBarHeight) }

    func report(_ values: [String: CGFloat]) {
        var next = heights
        for (key, value) in values where abs((next[key] ?? -1) - value) > 0.5 { next[key] = value.rounded(.up) }
        if next != heights { heights = next }
    }
}

@MainActor
final class NotchWindowController {
    private let panel: NSPanel
    private let client: IslandClient
    private let state: IslandPresentation
    private let geometry = IslandGeometry()
    private var subscriptions = Set<AnyCancellable>()
    private var outside: Any?
    private var keys: Any?
    private var movedGlobal: Any?
    private var movedLocal: Any?
    private var cursorTimer: Timer?
    private var cursorScreen: NSScreen?
    private var dwell: Task<Void, Never>?
    private var grace: Task<Void, Never>?
    private var shrink: Task<Void, Never>?
    private var shrinkTarget: NSRect?
    private var pendingCommit: DispatchWorkItem?
    private var commitToken: UInt = 0
    private var stopped = false
    private var fadingOut = false
    private var wasInside = false
    private var islandRect: NSRect = .zero
    /// The area that counts as the island for hover and clicks: the visible shape, plus the downward lip when collapsed.
    private var hitRect: NSRect = .zero

    var mouseInside: Bool { hitRect.contains(NSEvent.mouseLocation) }

    init(client: IslandClient, presentation: IslandPresentation) {
        self.client = client
        state = presentation
        panel = IslandPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
                            backing: .buffered, defer: false)
        panel.isFloatingPanel = true
        panel.hidesOnDeactivate = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.becomesKeyOnlyIfNeeded = true
        panel.isReleasedWhenClosed = false
        panel.animationBehavior = .none
        panel.acceptsMouseMovedEvents = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        panel.level = NSWindow.Level(rawValue: NSWindow.Level.statusBar.rawValue + 1)
        let host = TrackingHost(rootView: IslandSurface(client: client, state: presentation, geometry: geometry))
        host.sizingOptions = []
        host.hover = { [weak self] in self?.pointerMoved() }
        panel.contentView = host
        presentation.controller = self
        // Published sends before the new value is installed. Lay out on the next main-loop pass.
        client.$snapshot.receive(on: RunLoop.main).sink { [weak self] _ in self?.refresh() }.store(in: &subscriptions)
        presentation.objectWillChange.receive(on: RunLoop.main).sink { [weak self] _ in self?.refresh() }.store(in: &subscriptions)
        geometry.$heights.removeDuplicates().receive(on: RunLoop.main).sink { [weak self] _ in self?.refresh() }.store(in: &subscriptions)
        NotificationCenter.default.publisher(for: NSApplication.didChangeScreenParametersNotification)
            .receive(on: RunLoop.main).sink { [weak self] _ in self?.refresh() }.store(in: &subscriptions)
        NSWorkspace.shared.notificationCenter.publisher(for: NSWorkspace.screensDidWakeNotification)
            .receive(on: RunLoop.main).sink { [weak self] _ in self?.refresh() }.store(in: &subscriptions)
        refresh()
    }

    private static func displayID(of screen: NSScreen) -> CGDirectDisplayID? {
        guard let number = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else { return nil }
        return CGDirectDisplayID(number.uint32Value)
    }
    private static func isExternal(_ screen: NSScreen) -> Bool {
        guard let id = displayID(of: screen) else { return false }
        return CGDisplayIsBuiltin(id) == 0
    }
    private static func notchedScreen(in screens: [NSScreen]) -> NSScreen? {
        screens.first { $0.safeAreaInsets.top > 0 && $0.auxiliaryTopLeftArea != nil && $0.auxiliaryTopRightArea != nil }
    }
    private func screen() -> NSScreen? {
        let screens = NSScreen.screens
        switch state.settings.screenMode {
        case "cursor": return screens.first { $0.frame.contains(NSEvent.mouseLocation) } ?? screens.first
        case "primary": return screens.first
        case "external":
            // NSScreen.screens[0] holds the primary menu bar, so a primary external monitor is picked first.
            return screens.first(where: Self.isExternal) ?? Self.notchedScreen(in: screens) ?? screens.first
        default: return Self.notchedScreen(in: screens) ?? screens.first
        }
    }
    private func trackCursorIfNeeded() {
        if state.settings.screenMode == "cursor", cursorTimer == nil {
            let timer = Timer(timeInterval: 0.45, repeats: true) { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let self, self.screen() != self.cursorScreen else { return }
                    self.refresh()
                }
            }
            timer.tolerance = 0.14
            RunLoop.main.add(timer, forMode: .common)
            cursorTimer = timer
        } else if state.settings.screenMode != "cursor" {
            cursorTimer?.invalidate()
            cursorTimer = nil
        }
    }

    private func size(for layer: IslandLayer, notched: Bool, nw: CGFloat, nh: CGFloat, bar: CGFloat, screen: NSRect) -> CGSize {
        let ears = nw + 2 * IslandMetrics.ear
        let threads = state.threads
        switch layer {
        case .collapsed:
            if notched { return CGSize(width: ears, height: nh) }
            let w = threads.contains { $0.status != "idle" } ? IslandMetrics.externalActive : IslandMetrics.externalIdle
            return CGSize(width: w, height: bar)
        case .toast:
            return notched ? CGSize(width: max(IslandMetrics.toast, ears + 48), height: nh + 34) : CGSize(width: IslandMetrics.toast, height: bar + 32)
        case .flash:
            return notched ? CGSize(width: max(IslandMetrics.flash, ears + 24), height: nh + 30) : CGSize(width: IslandMetrics.flash, height: max(bar, 28))
        default:
            let band = notched ? nh : max(26, bar)
            let base = layer == .plan ? IslandMetrics.plan : IslandMetrics.panel
            let width = min(screen.width - 24, max(base, nw + 2 * 90))
            let measured = geometry.heights[layer.rawValue] ?? estimatedHeight(for: layer, band: band, count: threads.count)
            return CGSize(width: width, height: min(measured, screen.height - 48))
        }
    }

    private func estimatedHeight(for layer: IslandLayer, band: CGFloat, count: Int) -> CGFloat {
        switch layer {
        case .overview:
            guard count > 0 else { return band + 68 }
            let rows = 70 + CGFloat(max(0, count - 1)) * 30
            return band + 44 + min(rows, IslandMetrics.listCap)
        case .plan: return band + 296
        case .settings: return band + 248
        default: return band + 168
        }
    }

    func refresh() {
        guard !stopped, let screen = screen() else { return }
        trackCursorIfNeeded()
        let screenChanged = cursorScreen.map { Self.displayID(of: $0) != Self.displayID(of: screen) } ?? false
        cursorScreen = screen
        let top = screen.safeAreaInsets.top
        let left = screen.auxiliaryTopLeftArea
        let right = screen.auxiliaryTopRightArea
        let notched = top > 0 && left != nil && right != nil
        let nh = notched ? min(max(top, 18), 64) : 0
        // The camera housing is exactly the gap between the two safe menu bar areas, even if they differ in width.
        let nw = notched ? max(0, min(screen.frame.width * 0.45, (right?.minX ?? 0) - (left?.maxX ?? 0))) : 0
        let rawBar = screen.frame.maxY - screen.visibleFrame.maxY
        let bar = rawBar > 12 ? min(max(rawBar.rounded(.down), 22), 40) : 25
        if geometry.notched != notched {
            geometry.notched = notched
            geometry.heights.removeAll()
        }
        if geometry.notchWidth != nw { geometry.notchWidth = nw }
        if geometry.notchHeight != nh { geometry.notchHeight = nh }
        if geometry.menuBarHeight != bar {
            geometry.menuBarHeight = bar
            if !notched { geometry.heights.removeAll() }
        }
        let layer = state.layer
        let active = state.threads.contains { $0.status != "idle" }
        monitors(expanded: state.expanded && !state.locked)
        if state.locked || (layer == .collapsed && !active && state.settings.hideWhenIdle) {
            hide(immediately: state.locked)
            return
        }
        if fadingOut || !panel.isVisible {
            fadingOut = false
            panel.alphaValue = 1
            panel.ignoresMouseEvents = false
        }
        let body = size(for: layer, notched: notched, nw: nw, nh: nh, bar: bar, screen: screen.frame)
        let shoulder = geometry.shoulder
        let padX = layer == .collapsed ? 0 : IslandMetrics.shadowX
        let lip = layer == .collapsed ? IslandMetrics.hoverLip : 0
        let padY = layer == .collapsed ? lip : IslandMetrics.shadowBottom
        let center = notched ? ((left?.maxX ?? screen.frame.midX) + (right?.minX ?? screen.frame.midX)) / 2 : screen.frame.midX
        let topY = screen.frame.maxY
        let width = (body.width + 2 * shoulder + 2 * padX).rounded(.up)
        let height = (body.height + padY).rounded(.up)
        let canvasW = layer.isPanel
            ? max(width, (min(screen.frame.width - 24, max(IslandMetrics.panel, nw + 2 * 90)) + 2 * shoulder + 2 * IslandMetrics.shadowX).rounded(.up))
            : width
        let canvasH = layer.isPanel ? max(height, min(screen.frame.height - 48, IslandMetrics.panelCanvasHeight)) : height
        islandRect = NSRect(x: center - body.width / 2 - shoulder, y: topY - body.height,
                            width: body.width + 2 * shoulder, height: body.height)
        hitRect = NSRect(x: islandRect.minX, y: islandRect.minY - lip, width: islandRect.width, height: islandRect.height + lip)
        let settle = NSRect(x: (center - canvasW / 2).rounded(), y: topY - canvasH, width: canvasW, height: canvasH)
        let wasVisible = panel.isVisible
        apply(settle, layer: layer, body: body, center: center, top: topY, wasVisible: wasVisible, snap: screenChanged)
        if !wasVisible { panel.orderFrontRegardless() }
        movedMonitors(hasMargins)
        passThrough()
    }

    /// True while the window is wider or taller than the island, so its transparent margins must pass clicks through.
    private var hasMargins: Bool { panel.frame.width > hitRect.width + 1 || panel.frame.height > hitRect.height + 1 }

    private func setFrameSilently(_ frame: NSRect) {
        guard panel.frame != frame else { return }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        panel.setFrame(frame, display: false, animate: false)
        panel.contentView?.layoutSubtreeIfNeeded()
        panel.displayIfNeeded()
        CATransaction.commit()
    }

    private func cancelPendingCommit() {
        commitToken &+= 1
        pendingCommit?.cancel()
        pendingCommit = nil
    }

    private func commitPresentation(layer: IslandLayer, body: CGSize, animated: Bool, reduce: Bool) {
        let layerChanged = geometry.layer != layer
        let sizeChanged = geometry.size != body
        let widthChanged = geometry.contentWidth != body.width
        guard layerChanged || sizeChanged || widthChanged else { return }
        if !animated {
            var tx = Transaction()
            tx.disablesAnimations = true
            withTransaction(tx) {
                if layerChanged { geometry.layer = layer }
                if widthChanged { geometry.contentWidth = body.width }
                if sizeChanged { geometry.size = body }
            }
            return
        }
        // Snap incoming panel layout width before springing the mask open so text never re-wraps mid-glide.
        if layerChanged && widthChanged {
            var tx = Transaction()
            tx.disablesAnimations = true
            withTransaction(tx) { geometry.contentWidth = body.width }
        }
        let curve: Animation = reduce ? .easeOut(duration: 0.12)
            : layer == .collapsed ? IslandMetrics.collapseSpring : IslandMetrics.spring
        withAnimation(curve) {
            if layerChanged { geometry.layer = layer }
            if !layerChanged && widthChanged { geometry.contentWidth = body.width }
            if sizeChanged { geometry.size = body }
        }
    }

    // Two-phase grow keeps the collapsed notch pixel-locked while the transparent backing canvas expands:
    // 1) resize & flush the panel synchronously with CATransaction actions disabled (visual size unchanged);
    // 2) on the next main-queue turn, spring layer + size together inside the already-sized canvas.
    // Collapses animate immediately inside the existing canvas and snap the invisible frame tight once settled.
    private func apply(_ target: NSRect, layer: IslandLayer, body: CGSize, center: CGFloat, top: CGFloat, wasVisible: Bool, snap: Bool) {
        let reduce = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        if !wasVisible || snap || reduce {
            cancelPendingCommit()
            shrink?.cancel(); shrink = nil; shrinkTarget = nil
            setFrameSilently(target)
            commitPresentation(layer: layer, body: body, animated: wasVisible && !snap, reduce: reduce)
            return
        }
        let current = panel.frame
        let needsGrow = target.width > current.width + 0.5 || target.height > current.height + 0.5 || abs(target.maxY - current.maxY) > 0.5
        if needsGrow {
            shrink?.cancel(); shrink = nil; shrinkTarget = nil
            let w = max(target.width, current.width), h = max(target.height, current.height)
            let union = NSRect(x: (center - w / 2).rounded(), y: top - h, width: w, height: h)
            setFrameSilently(union)
            scheduleCommit(layer: layer, body: body)
            if union != target { scheduleShrink(to: target) }
            return
        }
        if pendingCommit != nil {
            scheduleCommit(layer: layer, body: body)
        } else {
            commitPresentation(layer: layer, body: body, animated: true, reduce: false)
        }
        if target.width < current.width - 0.5 || target.height < current.height - 0.5 {
            scheduleShrink(to: target)
        } else if current != target {
            shrink?.cancel(); shrink = nil; shrinkTarget = nil
            setFrameSilently(target)
        }
    }

    private func scheduleCommit(layer: IslandLayer, body: CGSize) {
        cancelPendingCommit()
        let token = commitToken
        let item = DispatchWorkItem { [weak self] in
            MainActor.assumeIsolated {
                guard let self, !self.stopped, self.commitToken == token else { return }
                self.pendingCommit = nil
                self.commitPresentation(layer: layer, body: body, animated: true, reduce: false)
            }
        }
        pendingCommit = item
        DispatchQueue.main.async(execute: item)
    }

    private func scheduleShrink(to target: NSRect) {
        // Snapshot ticks during a collapse must not keep pushing the pending shrink back.
        if shrink != nil, shrinkTarget == target { return }
        shrink?.cancel()
        shrinkTarget = target
        shrink = Task { [weak self] in
            do { try await Task.sleep(for: IslandMetrics.shrinkDelay) } catch { return }
            guard let self, !self.stopped else { return }
            self.shrink = nil
            self.shrinkTarget = nil
            self.setFrameSilently(target)
            self.movedMonitors(self.hasMargins)
            self.passThrough()
        }
    }

    private func hide(immediately: Bool) {
        cancelPendingCommit()
        panel.ignoresMouseEvents = true
        movedMonitors(false)
        guard !immediately && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else {
            fadingOut = false
            panel.orderOut(nil)
            return
        }
        guard panel.isVisible && !fadingOut else { return }
        fadingOut = true
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.14
            panel.animator().alphaValue = 0
        } completionHandler: { [weak self] in
            MainActor.assumeIsolated {
                guard let self, self.fadingOut else { return }
                self.panel.orderOut(nil)
            }
        }
    }

    // Transparent shadow margins never catch clicks: the panel ignores the mouse outside the island.
    private func passThrough() {
        guard panel.isVisible, !fadingOut else { return }
        let ignore = !mouseInside && hasMargins
        if panel.ignoresMouseEvents != ignore { panel.ignoresMouseEvents = ignore }
    }

    private func pointerMoved() {
        passThrough()
        let inside = mouseInside
        guard inside != wasInside else { return }
        wasInside = inside
        hover(inside)
    }

    private func hover(_ inside: Bool) {
        dwell?.cancel()
        grace?.cancel()
        if inside {
            guard !state.expanded, state.settings.hoverToExpand, state.flash == nil else { return }
            dwell = Task { [weak self] in
                guard let self else { return }
                do { try await Task.sleep(for: .milliseconds(state.settings.hoverDelayMs)) } catch { return }
                if mouseInside { state.expand(key: false) }
            }
        } else if state.expanded {
            grace = Task { [weak self] in
                guard let self else { return }
                do { try await Task.sleep(for: .milliseconds(260)) } catch { return }
                if !state.holding && !mouseInside { state.collapse() }
            }
        }
    }

    private func movedMonitors(_ on: Bool) {
        if on, movedGlobal == nil {
            movedGlobal = NSEvent.addGlobalMonitorForEvents(matching: [.mouseMoved, .leftMouseDragged]) { [weak self] _ in
                MainActor.assumeIsolated { self?.pointerMoved() }
            }
            movedLocal = NSEvent.addLocalMonitorForEvents(matching: [.mouseMoved]) { [weak self] event in
                self?.pointerMoved()
                return event
            }
        } else if !on {
            if let movedGlobal { NSEvent.removeMonitor(movedGlobal) }
            if let movedLocal { NSEvent.removeMonitor(movedLocal) }
            movedGlobal = nil
            movedLocal = nil
        }
    }

    private func monitors(expanded: Bool) {
        if expanded, outside == nil {
            outside = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown]) { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let self, !self.state.pinned, !self.mouseInside else { return }
                    self.state.collapse()
                }
            }
            keys = NSEvent.addLocalMonitorForEvents(matching: [.keyDown]) { [weak self] event in
                guard let self else { return event }
                switch event.keyCode {
                case 53:
                    state.escape()
                    return nil
                case 125, 126:
                    guard !state.editing, state.layer == .overview else { return event }
                    state.moveHero(event.keyCode == 125 ? 1 : -1, in: state.threads)
                    return nil
                default:
                    return event
                }
            }
        } else if !expanded {
            if let outside { NSEvent.removeMonitor(outside) }
            if let keys { NSEvent.removeMonitor(keys) }
            outside = nil
            keys = nil
        }
    }
    func focus() { panel.makeKeyAndOrderFront(nil) }
    func resign() { panel.makeFirstResponder(nil); panel.resignKey() }
    func stop() {
        stopped = true
        subscriptions.removeAll()
        dwell?.cancel()
        grace?.cancel()
        shrink?.cancel()
        cancelPendingCommit()
        cursorTimer?.invalidate()
        monitors(expanded: false)
        movedMonitors(false)
        panel.orderOut(nil)
        panel.close()
    }
}
