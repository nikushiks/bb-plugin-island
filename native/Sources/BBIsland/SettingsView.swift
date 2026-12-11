import SwiftUI

struct IslandSettingsView: View {
    @ObservedObject var client: IslandClient
    @ObservedObject var presentation: IslandPresentation
    @ObservedObject var actions: PanelActions
    @State private var tab = "Display"
    @State private var customDir = ""
    @State private var confirmDisable = false
    @FocusState private var directoryFocused: Bool
    private var values: IslandSettings { client.snapshot?.settings ?? IslandSettings() }
    private let tabs = ["Display", "Behavior", "Sounds", "About"]

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 2) {
                ForEach(tabs, id: \.self) { name in
                    Button { tab = name } label: {
                        Text(name).font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(.white.opacity(tab == name ? 1 : 0.46))
                            .frame(maxWidth: .infinity).frame(height: 22)
                            .background(Color.white.opacity(tab == name ? 0.12 : 0), in: Capsule())
                            .contentShape(Capsule())
                    }
                    .buttonStyle(Pressable())
                }
            }
            .padding(2)
            .background(Color.white.opacity(0.05), in: Capsule())
            VStack(alignment: .leading, spacing: 0) {
                switch tab {
                case "Display": display
                case "Behavior": behavior
                case "Sounds": sounds
                default: about
                }
            }
        }
        .padding(.horizontal, 12).padding(.top, 4)
        .onAppear { customDir = values.customSoundDir }
        .onChange(of: values.customSoundDir) { _, value in if !directoryFocused { customDir = value } }
        .onChange(of: directoryFocused) { _, value in presentation.editing = value }
        .onDisappear { if directoryFocused { presentation.editing = false } }
    }

    @ViewBuilder private var display: some View {
        choose("Panel look", "panelLook", values.panelLook, [("black", "Black"), ("liquidGlass", "Liquid Glass")])
        if values.panelLook == "liquidGlass" {
            number("Glass darkness", "glassOpacity", values.glassOpacity, 0.25...0.95, 0.01, unit: "%", scale: 100)
        }
        choose("Screen", "screenMode", values.screenMode, [("external", "External (auto)"), ("notch", "Notch"), ("cursor", "Cursor"), ("primary", "Primary")])
        toggle("Pixel companion", "showPixelPet", values.showPixelPet)
        toggle("Hide when idle", "hideWhenIdle", values.hideWhenIdle)
        toggle("Menu bar icon", "showMenuBarIcon", values.showMenuBarIcon)
        toggle("Subtasks", "showSubtasks", values.showSubtasks)
        toggle("Context size", "showContextUsage", values.showContextUsage)
    }

    @ViewBuilder private var behavior: some View {
        toggle("Expand on attention", "autoExpandAttention", values.autoExpandAttention)
        toggle("Hover to expand", "hoverToExpand", values.hoverToExpand)
        if values.hoverToExpand {
            number("Hover delay", "hoverDelayMs", Double(values.hoverDelayMs), 80...600, 10, unit: " ms", integer: true)
        }
        toggle("Open done on hover", "hoverToOpenDone", values.hoverToOpenDone)
        number("Toast duration", "toastSeconds", values.toastSeconds, 0...15, 0.5, unit: " s")
        row("Recent idle threads") {
            Text(String(values.maxIdleThreads)).font(.system(size: 10.5, design: .monospaced)).foregroundStyle(.white.opacity(0.7))
            Stepper("Recent idle threads", value: Binding(get: { values.maxIdleThreads }, set: { save("maxIdleThreads", $0) }), in: 0...20)
                .labelsHidden().controlSize(.mini)
        }
    }

    @ViewBuilder private var sounds: some View {
        choose("Mode", "soundMode", values.soundMode, [("soft", "Soft"), ("retro8bit", "8-bit"), ("system", "System"), ("custom", "Custom"), ("off", "Off")])
        // Releasing the slider plays a cue at the new level straight away, before BB confirms the setting.
        number("Volume", "soundVolume", values.soundVolume, 0...1, 0.01, unit: "%", scale: 100) { presentation.previewSound("completed", volume: $0) }
        toggle("Mute when BB is focused", "muteWhenBBFocused", values.muteWhenBBFocused)
        if values.soundMode == "custom" {
            row("Folder") {
                TextField("~/Sounds/island", text: $customDir).textFieldStyle(.plain).font(.system(size: 10.5, design: .monospaced))
                    .focused($directoryFocused).frame(maxWidth: 170).onSubmit { save("customSoundDir", customDir) }
                    .padding(.horizontal, 6).frame(height: 20)
                    .background(Color.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                    .simultaneousGesture(TapGesture().onEnded { presentation.makeKey() })
            }
        }
        cue("Permission", "approval", values.soundOnApproval, "soundOnApproval")
        cue("Question", "question", values.soundOnQuestion, "soundOnQuestion")
        cue("Plan review", "plan", values.soundOnPlan, "soundOnPlan")
        cue("Completed", "completed", values.soundOnCompleted, "soundOnCompleted")
        cue("Failed", "error", values.soundOnError, "soundOnError")
    }

    @ViewBuilder private var about: some View {
        let info = Bundle.main.infoDictionary
        Group {
            readout("Version", (info?["CFBundleShortVersionString"] as? String) ?? "1.0")
            readout("Connection", client.connectionStatus)
            readout("PID", String(ProcessInfo.processInfo.processIdentifier))
            readout("Revision", client.snapshot.map { String($0.revision) } ?? "—")
            readout("Hotkey", "⌥ Space")
            readout("Privacy", "Loopback only · token header")
        }
        row("Native helper") {
            Button(confirmDisable ? "Confirm" : "Disable…") {
                if confirmDisable { save("nativeEnabled", false) } else { confirmDisable = true }
            }
            .buttonStyle(.plain).font(.system(size: 10.5, weight: .medium))
            .foregroundStyle(confirmDisable ? Ink.error.bright : .white.opacity(0.6))
        }
        if confirmDisable {
            Text("Turn Native Enabled back on in BB’s plugin settings to bring the island back.")
                .font(.system(size: 9.5)).foregroundStyle(.white.opacity(0.4)).padding(.top, 5)
        }
    }

    private func readout(_ label: String, _ value: String) -> some View {
        row(label) {
            Text(value).font(.system(size: 10.5, design: .monospaced)).foregroundStyle(.white.opacity(0.62)).lineLimit(1)
        }
    }
    private func cue(_ label: String, _ kind: String, _ isOn: Bool, _ key: String) -> some View {
        row(label) {
            IconControl("Preview " + label, symbol: "play.fill", size: 18) { presentation.previewSound(kind) }
            Toggle(label, isOn: Binding(get: { isOn }, set: { save(key, $0) }))
                .labelsHidden().toggleStyle(.switch).controlSize(.mini)
        }
    }
    private func save(_ key: String, _ value: Any) {
        actions.run("setting-" + key) {
            try await client.action("settings", [key: value])
            presentation.holdForConfirmation()
        }
    }
    private func row<Content: View>(_ label: String, @ViewBuilder content: () -> Content) -> some View {
        HStack(spacing: 6) {
            Text(label).font(.system(size: 11)).foregroundStyle(.white.opacity(0.80))
            Spacer(minLength: 6)
            content()
        }
        .frame(height: 30)
        .overlay(alignment: .bottom) { Rectangle().fill(Ink.separator).frame(height: 1) }
    }
    private func toggle(_ title: String, _ key: String, _ state: Bool) -> some View {
        row(title) {
            Toggle(title, isOn: Binding(get: { state }, set: { save(key, $0) }))
                .labelsHidden().toggleStyle(.switch).controlSize(.mini).disabled(actions.busy.contains("setting-" + key))
        }
    }
    private func choose(_ title: String, _ key: String, _ value: String, _ choices: [(String, String)]) -> some View {
        row(title) {
            Menu {
                ForEach(choices, id: \.0) { choice in
                    Button(choice.1) { save(key, choice.0) }
                }
            } label: {
                HStack(spacing: 3) {
                    Text(choices.first { $0.0 == value }?.1 ?? value)
                    Image(systemName: "chevron.up.chevron.down").font(.system(size: 7, weight: .bold))
                }
                .font(.system(size: 10.5, weight: .medium)).foregroundStyle(.white.opacity(0.78))
            }
            .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).fixedSize()
        }
    }
    private func number(_ title: String, _ key: String, _ value: Double, _ range: ClosedRange<Double>, _ step: Double,
                        unit: String, scale: Double = 1, integer: Bool = false,
                        committed: ((Double) -> Void)? = nil) -> some View {
        row(title) {
            SettingSlider(value: value, range: range, step: step, scale: scale, unit: unit) { v in
                if integer { save(key, Int(v.rounded())) } else { save(key, v) }
                committed?(v)
            }
        }
    }
}

private struct SettingSlider: View {
    let value: Double
    let range: ClosedRange<Double>
    let step, scale: Double
    let unit: String
    let save: (Double) -> Void
    @State private var draft: Double?
    var body: some View {
        Slider(value: Binding(get: { draft ?? value }, set: { draft = $0 }), in: range, step: step) { editing in
            if !editing, let pending = draft {
                draft = nil
                save(pending)
            }
        }
        .frame(width: 104).controlSize(.mini).tint(.white.opacity(0.7))
        Text(((draft ?? value) * scale).formatted(.number.precision(.fractionLength(0...1))) + unit)
            .font(.system(size: 9.5, design: .monospaced)).monospacedDigit().foregroundStyle(.white.opacity(0.55)).frame(minWidth: 40, alignment: .trailing)
    }
}
