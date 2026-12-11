import AppKit
import Combine
import Darwin

private struct LaunchConfiguration: Decodable {
    let endpoint: URL
    let token: String
    let lockPath: String
}

@MainActor
private final class AppDelegate: NSObject, NSApplicationDelegate {
    let client: IslandClient
    let presentation: IslandPresentation
    var window: NotchWindowController?
    var status: StatusBarController?
    var hotkey: HotKeyManager?
    var subscriptions = Set<AnyCancellable>()
    var termination: DispatchSourceSignal?

    init(client: IslandClient) {
        self.client = client
        presentation = IslandPresentation(client: client)
    }
    func applicationDidFinishLaunching(_ notification: Notification) {
        presentation.watchSession()
        window = NotchWindowController(client: client, presentation: presentation)
        status = StatusBarController(client: client, presentation: presentation)
        hotkey = HotKeyManager { [weak self] in self?.presentation.toggleFromKeyboard() }
        status?.hotkeyAvailable = hotkey?.available == true
        client.$snapshot.receive(on: RunLoop.main).sink { [weak self] _ in self?.status?.update() }.store(in: &subscriptions)
        client.onAlert = { [weak self] alert in self?.presentation.receive(alert) }
        status?.update()
        client.start()
        signal(SIGTERM, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
        source.setEventHandler { NSApp.terminate(nil) }
        source.resume()
        termination = source
    }

    func applicationWillTerminate(_ notification: Notification) {
        termination?.cancel()
        subscriptions.removeAll()
        client.onAlert = nil
        client.stop()
        presentation.stop()
        window?.stop()
        hotkey?.stop()
        status?.stop()
    }
}

@main
private enum Application {
    @MainActor static func main() {
        guard let line = readLine(), line.utf8.count <= 32768,
              let configuration = try? JSONDecoder().decode(LaunchConfiguration.self, from: Data(line.utf8)),
              configuration.lockPath.hasPrefix("/"), !configuration.token.isEmpty,
              let client = try? IslandClient(endpoint: configuration.endpoint, token: configuration.token) else { exit(64) }
        let lock = Darwin.open(configuration.lockPath, O_RDWR | O_CREAT | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard lock >= 0, flock(lock, LOCK_EX | LOCK_NB) == 0 else { exit(73) }
        defer { Darwin.close(lock) }
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let delegate = AppDelegate(client: client)
        app.delegate = delegate
        withExtendedLifetime(delegate) { app.run() }
    }
}
