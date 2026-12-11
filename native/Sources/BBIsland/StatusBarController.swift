import AppKit

@MainActor
final class StatusBarController: NSObject, NSMenuDelegate {
    var hotkeyAvailable = true
    private var item: NSStatusItem?
    private let presentation: IslandPresentation
    private let client: IslandClient
    init(client: IslandClient, presentation: IslandPresentation) {
        self.client = client
        self.presentation = presentation
    }

    func update() {
        let snapshot = client.snapshot
        guard (snapshot?.settings ?? IslandSettings()).showMenuBarIcon else { stop(); return }
        if item == nil {
            let icon = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
            let image = NSImage(systemSymbolName: "capsule.tophalf.filled", accessibilityDescription: "BB Island")
                ?? NSImage(systemSymbolName: "capsule.fill", accessibilityDescription: "BB Island")
            image?.isTemplate = true
            icon.button?.image = image
            icon.button?.imagePosition = .imageLeading
            icon.button?.toolTip = "BB Island"
            let menu = NSMenu()
            menu.delegate = self
            icon.menu = menu
            item = icon
        }
        let threads = snapshot?.threads ?? []
        let waiting = threads.filter { $0.status.hasPrefix("needs_") }.count
        let running = threads.filter { $0.status == "running" }.count
        item?.button?.title = waiting + running > 0 ? " \(waiting + running)" : ""
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        let settings = client.snapshot?.settings ?? IslandSettings()
        let toggleItem = add("Toggle Island", #selector(toggle), to: menu)
        if hotkeyAvailable {
            toggleItem.keyEquivalent = " "
            toggleItem.keyEquivalentModifierMask = .option
        } else {
            toggleItem.toolTip = "The system shortcut ⌥Space is in use."
        }
        add(presentation.pinned ? "Unpin Island" : "Pin Island", #selector(pin), to: menu)
        add("Mute Sounds", #selector(mute), to: menu).state = presentation.isMuted ? .on : .off
        let look = NSMenuItem(title: "Panel Look", action: nil, keyEquivalent: "")
        let options = NSMenu()
        for (name, id) in [("Black", "black"), ("Liquid Glass", "liquidGlass")] {
            let option = add(name, #selector(chooseLook(_:)), to: options)
            option.representedObject = id
            option.state = settings.panelLook == id ? .on : .off
        }
        look.submenu = options
        menu.addItem(look)
        menu.addItem(.separator())
        add("Open BB", #selector(openBB), to: menu)
        add("Settings…", #selector(showSettings), to: menu)
        menu.addItem(.separator())
        add("Quit Helper", #selector(quit), to: menu)
    }

    @discardableResult
    private func add(_ label: String, _ action: Selector, to menu: NSMenu) -> NSMenuItem {
        let item = menu.addItem(withTitle: label, action: action, keyEquivalent: "")
        item.target = self
        return item
    }
    @objc private func toggle() { presentation.toggleFromKeyboard() }
    @objc private func pin() {
        presentation.pinned.toggle()
        if presentation.pinned { presentation.expand(key: false) }
    }
    @objc private func mute() { presentation.toggleMute() }
    @objc private func showSettings() { presentation.settingsOpen = true; presentation.expand(key: true) }
    @objc private func chooseLook(_ item: NSMenuItem) {
        guard let value = item.representedObject as? String else { return }
        presentation.setting("panelLook", value)
    }
    @objc private func openBB() { BBLauncher.activate() }
    @objc private func quit() { NSApp.terminate(nil) }

    func stop() {
        if let item { NSStatusBar.system.removeStatusItem(item) }
        item = nil
    }
}
