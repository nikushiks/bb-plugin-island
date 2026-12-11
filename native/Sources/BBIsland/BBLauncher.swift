import AppKit

@MainActor
enum BBLauncher {
    private static let appURL = URL(fileURLWithPath: "/Applications/bb.app")
    private static let identifier = Bundle(url: appURL)?.bundleIdentifier ?? "dev.bb.desktop"

    static var isFocused: Bool {
        NSWorkspace.shared.frontmostApplication?.bundleIdentifier == identifier
    }

    static func activate() {
        if let app = NSWorkspace.shared.runningApplications.first(where: {
            $0.bundleIdentifier == identifier || $0.bundleURL?.standardizedFileURL == appURL
        }) {
            NSApp.yieldActivation(to: app)
            app.activate()
        } else {
            let configuration = NSWorkspace.OpenConfiguration()
            configuration.activates = true
            NSWorkspace.shared.openApplication(at: appURL, configuration: configuration)
        }
    }
}
