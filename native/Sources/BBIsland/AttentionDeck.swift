import SwiftUI

// Single-focus request layers: permission, question, plan review, or a hand-off to BB.
struct AttentionDeck: View {
    let thread: IslandThread
    let interaction: IslandInteraction
    @ObservedObject var client: IslandClient
    @ObservedObject var presentation: IslandPresentation
    @ObservedObject var actions: PanelActions
    @State private var questionIndex = 0
    @State private var selected: [String: Set<String>] = [:]
    @State private var other: [String: String] = [:]
    @State private var otherOpen: Set<String> = []
    @State private var feedbackOpen = false
    @State private var feedback = ""
    @FocusState private var typing: Bool

    private var busy: Bool { actions.busy.contains(interaction.id) }
    private var context: String { [thread.projectName, thread.title].filter { !$0.isEmpty }.joined(separator: " · ") }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            switch interaction.kind {
            case "approval": approval
            case "question": question
            case "plan": plan
            default: generic
            }
        }
        .padding(.horizontal, 12).padding(.top, 4)
        .disabled(busy)
        .onChange(of: typing) { _, value in presentation.editing = value }
        .onChange(of: inlineOpen) { _, value in presentation.inlineOpen = value }
        .onChange(of: presentation.dismissInline) { _, _ in
            for id in otherOpen { other[id] = "" }
            otherOpen.removeAll()
            feedbackOpen = false
            typing = false
        }
        .onDisappear {
            if typing { presentation.editing = false }
            if inlineOpen { presentation.inlineOpen = false }
        }
    }

    private var inlineOpen: Bool { feedbackOpen || !otherOpen.isEmpty }

    private func header(_ title: String, tone: Tone) -> some View {
        HStack(spacing: 6) {
            StatusDot(tone: tone, size: 6, pulse: true)
            Text(title).font(.system(size: 10.5, weight: .semibold)).foregroundStyle(interaction.kind == "approval" ? .white.opacity(0.5) : tone.bright)
            Text(context).font(.system(size: 10.5)).foregroundStyle(.white.opacity(0.38)).lineLimit(1).truncationMode(.tail)
            Spacer(minLength: 0)
        }
    }

    // MARK: Permission

    @ViewBuilder private var approval: some View {
        header("Permission Request", tone: Ink.approval)
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 9.5)).foregroundStyle(Ink.approval.bright)
            Text(interaction.toolName.isEmpty ? "Tool" : interaction.toolName)
                .font(.system(size: 11.5, weight: .bold, design: .monospaced)).foregroundStyle(Ink.approval.bright).fixedSize()
            Text(interaction.subtitle.components(separatedBy: .newlines).first ?? "")
                .font(.system(size: 11, design: .monospaced)).foregroundStyle(.white.opacity(0.88))
                .lineLimit(1).truncationMode(interaction.subjectKind == "command" ? .tail : .middle)
                .help(interaction.subtitle)
        }
        if !interaction.diff.isEmpty {
            DiffBlock(lines: interaction.diff)
            HStack(spacing: 6) {
                Text("+\(interaction.added)").foregroundStyle(Ink.done.bright)
                Text("-\(interaction.removed)").foregroundStyle(Ink.delText)
                if interaction.previewTruncated == true { Text("preview shortened").foregroundStyle(.white.opacity(0.32)) }
                Spacer()
            }
            .font(.system(size: 9.5, design: .monospaced))
        } else if interaction.subtitle.contains("\n") || interaction.subtitle.count > 60 {
            ScrollView {
                Text(interaction.subtitle).font(.system(size: 9.5, design: .monospaced)).foregroundStyle(.white.opacity(0.62))
                    .textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading).padding(8)
            }
            .frame(maxHeight: 96).fixedSize(horizontal: false, vertical: true)
            .background(Color.white.opacity(0.045), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        } else if interaction.subjectKind == "file_change" {
            Text("Diff unavailable here. Open the thread to review it.").font(.system(size: 10)).foregroundStyle(.white.opacity(0.4))
        }
        let extras = interaction.options.filter { !["allow_once", "deny"].contains($0.id) }
        if !extras.isEmpty {
            HStack(spacing: 5) {
                ForEach(extras) { option in
                    Button { decide(option.id) } label: {
                        Text(option.label).font(.system(size: 10, weight: .medium)).foregroundStyle(.white.opacity(0.78))
                            .padding(.horizontal, 8).frame(height: 20)
                            .background(Color.white.opacity(0.08), in: Capsule())
                    }
                    .buttonStyle(Pressable())
                }
                Spacer()
            }
        }
        HStack(spacing: 6) {
            if interaction.options.contains(where: { $0.id == "deny" }) {
                ActionButton(title: "Deny", hint: "⌘N", style: .secondary) { decide("deny") }
                    .keyboardShortcut("n", modifiers: .command)
            }
            if interaction.options.contains(where: { $0.id == "allow_once" }) {
                ActionButton(title: "Allow", hint: "⌘Y", style: .primary) { decide("allow_once") }
                    .keyboardShortcut("y", modifiers: .command)
            }
        }
    }

    // MARK: Question

    @ViewBuilder private var question: some View {
        header("\(thread.providerShort.isEmpty ? "Agent" : thread.providerShort) asks", tone: Ink.question)
        if interaction.questions.count > 1 {
            HStack(spacing: 4) {
                ForEach(Array(interaction.questions.enumerated()), id: \.element.id) { index, q in
                    Button { questionIndex = index } label: {
                        Text(q.header.isEmpty ? "\(index + 1)" : q.header).font(.system(size: 9.5, weight: .medium)).lineLimit(1)
                            .foregroundStyle(index == questionIndex ? Ink.question.bright : .white.opacity(isValid(q) ? 0.6 : 0.4))
                            .padding(.horizontal, 7).frame(height: 18)
                            .background((index == questionIndex ? Ink.question.base.opacity(0.22) : Color.white.opacity(0.06)), in: Capsule())
                    }
                    .buttonStyle(Pressable())
                }
                Spacer(minLength: 0)
            }
        }
        if interaction.questions.indices.contains(questionIndex) {
            let q = interaction.questions[questionIndex]
            Text(q.prompt).font(.system(size: 12, weight: .medium)).foregroundStyle(.white.opacity(0.94))
                .fixedSize(horizontal: false, vertical: true).lineLimit(6)
            ScrollView {
                VStack(spacing: 4) {
                    ForEach(Array(q.options.enumerated()), id: \.element.id) { index, option in
                        optionRow(q, option, index)
                    }
                    if q.allowOther { otherRow(q) }
                }
            }
            .frame(maxHeight: 220).fixedSize(horizontal: false, vertical: true)
            .edgeFeather(8)
            let multiStep = q.multiSelect || interaction.questions.count > 1 || (q.allowOther && otherOpen.contains(q.id))
            HStack(spacing: 6) {
                if interaction.canCancel {
                    ActionButton(title: "Skip", hint: nil, style: .ghost) { respond(["action": "cancel"], flash: ("Skipped", "forward.end", "deny")) }
                }
                Spacer(minLength: 0)
                if multiStep {
                    let last = questionIndex + 1 >= interaction.questions.count
                    ActionButton(title: last ? "Submit" : "Next", hint: "⌘↩", style: .primary, compact: true) {
                        if last { sendAnswers() } else { questionIndex += 1 }
                    }
                    .keyboardShortcut(.return, modifiers: .command)
                    .disabled(!(last ? interaction.questions.allSatisfy(isValid) : isValid(q)))
                }
            }
        }
    }

    private func optionRow(_ q: IslandQuestion, _ option: IslandOption, _ index: Int) -> some View {
        let checked = selected[q.id]?.contains(option.id) == true
        let button = Button {
            var values = selected[q.id] ?? []
            if q.multiSelect {
                if checked { values.remove(option.id) } else { values.insert(option.id) }
                selected[q.id] = values
            } else {
                selected[q.id] = [option.id]
                other[q.id] = ""
                // A single choice on the last question submits straight away.
                if interaction.questions.count == 1 { sendAnswers() } else if questionIndex + 1 < interaction.questions.count { questionIndex += 1 }
            }
        } label: {
            OptionLabel(index: index, label: option.label, detail: option.description ?? "", checked: checked, multi: q.multiSelect)
        }
        .buttonStyle(Pressable(scale: 0.985))
        return Group {
            if index < 9 { button.keyboardShortcut(KeyEquivalent(Character(String(index + 1))), modifiers: .command) } else { button }
        }
    }

    @ViewBuilder private func otherRow(_ q: IslandQuestion) -> some View {
        if otherOpen.contains(q.id) || q.options.isEmpty {
            TextField(q.options.isEmpty ? "Your answer…" : "Other answer…", text: Binding(get: { other[q.id] ?? "" }, set: {
                other[q.id] = $0
                if !q.multiSelect && !$0.isEmpty { selected[q.id] = [] }
            }))
            .textFieldStyle(.plain).font(.system(size: 11)).focused($typing)
            .onSubmit { if isValid(q) && interaction.questions.count == 1 { sendAnswers() } }
            .padding(.horizontal, 9).frame(height: 28)
            .background(Color.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            .simultaneousGesture(TapGesture().onEnded { presentation.makeKey() })
        } else {
            Button {
                otherOpen.insert(q.id)
                presentation.makeKey()
                Task { @MainActor in await Task.yield(); typing = true }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "pencil").font(.system(size: 9, weight: .semibold)).frame(width: 18, height: 18)
                    Text("Other answer…").font(.system(size: 11, weight: .medium))
                    Spacer()
                }
                .foregroundStyle(.white.opacity(0.55)).padding(.horizontal, 9).frame(height: 28)
                .background(Color.white.opacity(0.05), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                .contentShape(Rectangle())
            }
            .buttonStyle(Pressable(scale: 0.985))
        }
    }

    // MARK: Plan

    @ViewBuilder private var plan: some View {
        header("Plan Review", tone: Ink.exploring)
        ScrollView {
            MarkdownPlan(text: interaction.plan).padding(.horizontal, 12).padding(.vertical, 10)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(maxHeight: 280).fixedSize(horizontal: false, vertical: true)
        .edgeFeather(10)
        .background(Color.white.opacity(0.04), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        if interaction.previewTruncated == true {
            Text("Plan preview shortened. Open the thread for the full text.").font(.system(size: 9.5)).foregroundStyle(.white.opacity(0.36))
        }
        if feedbackOpen {
            HStack(spacing: 6) {
                TextField("Request changes…", text: $feedback).textFieldStyle(.plain).font(.system(size: 11))
                    .focused($typing).onSubmit(sendFeedback)
                Button(action: sendFeedback) {
                    Image(systemName: "arrow.up").font(.system(size: 9, weight: .bold)).foregroundStyle(.black)
                        .frame(width: 18, height: 18).background(Color.white.opacity(feedbackReady ? 0.94 : 0.3), in: Circle())
                }
                .buttonStyle(Pressable()).disabled(!feedbackReady)
            }
            .padding(.leading, 9).padding(.trailing, 4).frame(height: 28)
            .background(Color.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        }
        HStack(spacing: 6) {
            if interaction.options.contains(where: { $0.id == "deny" }) {
                ActionButton(title: "Reject", hint: "⌘N", style: .secondary) { decide("deny") }
                    .keyboardShortcut("n", modifiers: .command)
            }
            if interaction.canFeedback {
                ActionButton(title: "Feedback", hint: nil, style: .ghost, compact: true) {
                    feedbackOpen.toggle()
                    if feedbackOpen {
                        presentation.makeKey()
                        Task { @MainActor in await Task.yield(); typing = true }
                    }
                }
            }
            if interaction.options.contains(where: { $0.id == "allow_once" }) {
                ActionButton(title: "Approve", hint: "⌘Y", style: .primary) { decide("allow_once") }
                    .keyboardShortcut("y", modifiers: .command)
            }
        }
    }

    // MARK: Hand-off

    @ViewBuilder private var generic: some View {
        header(interaction.title.isEmpty ? "Needs you" : interaction.title, tone: Ink.question)
        if !interaction.subtitle.isEmpty {
            Text(interaction.subtitle).font(.system(size: 11)).foregroundStyle(.white.opacity(0.62)).lineLimit(4)
        }
        Text("This request uses its own controls in BB.").font(.system(size: 10.5)).foregroundStyle(.white.opacity(0.42))
        ActionButton(title: "Open in BB", hint: nil, style: .primary) {
            actions.run("open-" + thread.id) { try await presentation.openThread(thread.id) }
        }
    }

    // MARK: Responses

    private var feedbackReady: Bool { !feedback.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    private func isValid(_ q: IslandQuestion) -> Bool {
        !q.required || !(selected[q.id] ?? []).isEmpty || !(other[q.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
    private func decide(_ id: String) {
        let deny = id == "deny"
        respond(["action": "decision", "optionId": id],
                flash: deny ? (interaction.kind == "plan" ? "Rejected" : "Denied", "xmark", "deny")
                    : (interaction.kind == "plan" ? "Approved" : "Allowed", "checkmark", "done"))
    }
    private func sendAnswers() {
        guard interaction.questions.allSatisfy(isValid) else { return }
        var answers: [String: [String: Any]] = [:]
        for q in interaction.questions {
            let values = selected[q.id] ?? []
            var answer: [String: Any] = ["selected": q.options.filter { values.contains($0.id) }.map(\.id)]
            let text = (other[q.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !text.isEmpty { answer["freeText"] = text }
            if (answer["selected"] as? [String])?.isEmpty == true && answer["freeText"] == nil && !q.required { continue }
            answers[q.id] = answer
        }
        respond(["action": "answers", "answers": answers], flash: ("Sent", "checkmark", "done"))
    }
    private func sendFeedback() {
        let text = feedback.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        presentation.holdForConfirmation()
        actions.run(interaction.id, success: "Feedback queued") {
            try await client.action("respond", ["threadId": thread.id, "interactionId": interaction.id,
                                                "payload": ["action": "feedback", "text": text]])
            feedback = ""
            feedbackOpen = false
            typing = false
            presentation.editing = false
        }
    }
    // Errors stay on the card; the layer only dismisses after BB confirms the response.
    private func respond(_ payload: [String: Any], flash: (String, String, String)) {
        presentation.holdForConfirmation()
        let threadID = thread.id, interactionID = interaction.id
        actions.run(interactionID) {
            try await client.action("respond", ["threadId": threadID, "interactionId": interactionID, "payload": payload])
            typing = false
            presentation.editing = false
            presentation.showFlash(flash.0, symbol: flash.1, tone: flash.2)
        }
    }
}

private struct OptionLabel: View {
    let index: Int
    let label: String
    let detail: String
    let checked: Bool
    let multi: Bool
    @State private var hover = false
    var body: some View {
        HStack(alignment: .center, spacing: 8) {
            Group {
                if multi && checked {
                    Image(systemName: "checkmark").font(.system(size: 8.5, weight: .heavy))
                } else {
                    Text("\(index + 1)").font(.system(size: 10, weight: .bold, design: .monospaced))
                }
            }
            .foregroundStyle(.white)
            .frame(width: 18, height: 18)
            .background(Ink.question.base.opacity(0.68), in: RoundedRectangle(cornerRadius: 4.5, style: .continuous))
            VStack(alignment: .leading, spacing: 1) {
                Text(label).font(.system(size: 11, weight: .medium)).foregroundStyle(.white.opacity(0.94))
                    .fixedSize(horizontal: false, vertical: true)
                if !detail.isEmpty && detail != label {
                    Text(detail).font(.system(size: 9.5)).foregroundStyle(.white.opacity(0.55)).lineLimit(2)
                }
            }
            Spacer(minLength: 4)
            if index < 9 {
                Text("⌘\(index + 1)").font(.system(size: 9, design: .monospaced)).foregroundStyle(.white.opacity(0.28))
            }
        }
        .padding(.horizontal, 9).padding(.vertical, 6.5)
        .background(Ink.question.base.opacity(checked ? 0.30 : hover ? 0.25 : 0.15), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        .overlay {
            if checked && multi {
                RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(Ink.question.bright.opacity(0.5), lineWidth: 1)
            }
        }
        .contentShape(Rectangle())
        .onHover { hover = $0 }
    }
}

struct ActionButton: View {
    enum Style { case primary, secondary, ghost }
    let title: String
    let hint: String?
    let style: Style
    var compact = false
    let action: () -> Void
    @State private var hover = false
    @Environment(\.isEnabled) private var enabled

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Text(title).font(.system(size: 11, weight: style == .primary ? .semibold : .medium))
                if let hint {
                    Text(hint).font(.system(size: 9, design: .monospaced)).opacity(0.5)
                }
            }
            .foregroundStyle(style == .primary ? Color.black : .white.opacity(0.92))
            .frame(maxWidth: compact ? nil : .infinity)
            .padding(.horizontal, compact ? 12 : 0)
            .frame(height: 30)
            .background(fill, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            .contentShape(Rectangle())
            .opacity(enabled ? 1 : 0.45)
        }
        .buttonStyle(Pressable())
        .onHover { hover = $0 }
        .animation(.easeOut(duration: 0.12), value: hover)
    }
    private var fill: Color {
        switch style {
        case .primary: .white.opacity(hover ? 1 : 0.94)
        case .secondary: .white.opacity(hover ? 0.20 : 0.14)
        case .ghost: .white.opacity(hover ? 0.10 : 0.0)
        }
    }
}

private struct DiffBlock: View {
    let lines: [IslandDiffLine]
    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 1.5) {
                ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                    let color: Color = line.kind == "add" ? Ink.done.bright : line.kind == "del" ? Ink.delText : .white.opacity(0.40)
                    HStack(alignment: .top, spacing: 6) {
                        Text((line.newLine ?? line.oldLine).map(String.init) ?? "")
                            .foregroundStyle(.white.opacity(0.24)).frame(width: 24, alignment: .trailing)
                        Text(line.kind == "add" ? "+" : line.kind == "del" ? "-" : " ").foregroundStyle(color)
                        Text(verbatim: line.text).foregroundStyle(color).lineLimit(1)
                        Spacer(minLength: 0)
                    }
                    .padding(.vertical, 0.5)
                    .background(line.kind == "add" ? Ink.done.base.opacity(0.10) : line.kind == "del" ? Ink.approval.base.opacity(0.10) : .clear)
                }
            }
            .font(.system(size: 9.5, design: .monospaced))
            .padding(.vertical, 6).padding(.trailing, 6)
        }
        .frame(maxHeight: 148).fixedSize(horizontal: false, vertical: true)
        .background(Color.white.opacity(0.045), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        .textSelection(.enabled)
    }
}

// Render inline syntax without allowing provider-authored links to launch external URLs.
private struct MarkdownPlan: View {
    let text: String
    private struct Line: Identifiable {
        let id: Int
        let text: String
        let style: Style
        var level = 0
        var marker = ""
    }
    private enum Style { case h1, h2, h3, body, bullet, code, rule, blank }

    private var lines: [Line] {
        var fenced = false
        return text.components(separatedBy: .newlines).enumerated().compactMap { index, raw in
            let trimmed = raw.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") { fenced.toggle(); return nil }
            if fenced { return Line(id: index, text: raw.isEmpty ? " " : raw, style: .code) }
            if trimmed.isEmpty { return Line(id: index, text: "", style: .blank) }
            if trimmed == "---" || trimmed == "***" { return Line(id: index, text: "", style: .rule) }
            let hashes = trimmed.prefix(while: { $0 == "#" }).count
            if hashes > 0, trimmed.dropFirst(hashes).first == " " {
                let body = String(trimmed.dropFirst(hashes + 1))
                return Line(id: index, text: body, style: hashes == 1 ? .h1 : hashes == 2 ? .h2 : .h3)
            }
            let indent = (raw.prefix(while: { $0 == " " || $0 == "\t" }).count) / 2
            if ["- ", "* ", "+ "].contains(where: trimmed.hasPrefix) {
                return Line(id: index, text: String(trimmed.dropFirst(2)), style: .bullet, level: indent, marker: "•")
            }
            if let dot = trimmed.firstIndex(of: "."), trimmed[..<dot].allSatisfy(\.isNumber), !trimmed[..<dot].isEmpty,
               trimmed[trimmed.index(after: dot)...].hasPrefix(" ") {
                return Line(id: index, text: String(trimmed[trimmed.index(dot, offsetBy: 2)...]), style: .bullet,
                            level: indent, marker: String(trimmed[...dot]))
            }
            return Line(id: index, text: trimmed, style: .body)
        }
    }

    var body: some View {
        LazyVStack(alignment: .leading, spacing: 3) {
            ForEach(lines) { line in
                switch line.style {
                case .code:
                    Text(verbatim: line.text).font(.system(size: 10, design: .monospaced)).foregroundStyle(.white.opacity(0.78))
                        .padding(.horizontal, 7).padding(.vertical, 1).frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color.white.opacity(0.06))
                case .blank: Color.clear.frame(height: 3)
                case .rule: Rectangle().fill(Color.white.opacity(0.10)).frame(height: 1).padding(.vertical, 4)
                case .bullet:
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(line.marker).font(.system(size: 11, weight: .medium)).foregroundStyle(Ink.exploring.bright.opacity(0.8))
                            .frame(minWidth: 10, alignment: .trailing)
                        inline(line.text).font(.system(size: 11)).foregroundStyle(.white.opacity(0.84))
                    }
                    .padding(.leading, CGFloat(line.level) * 12)
                default:
                    inline(line.text)
                        .font(line.style == .h1 ? .system(size: 13, weight: .semibold) : line.style == .h2 ? .system(size: 12, weight: .semibold)
                              : line.style == .h3 ? .system(size: 11, weight: .semibold) : .system(size: 11))
                        .foregroundStyle(line.style == .body ? .white.opacity(0.84) : .white.opacity(0.96))
                        .padding(.top, line.style == .body ? 0 : 5)
                }
            }
        }
        .textSelection(.enabled)
        .environment(\.openURL, OpenURLAction { _ in .discarded })
    }

    private func inline(_ text: String) -> Text {
        var styled = (try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(text)
        for run in styled.runs where run.inlinePresentationIntent?.contains(.code) == true {
            styled[run.range].font = .system(size: 10, design: .monospaced)
            styled[run.range].foregroundColor = Ink.exploring.bright
            styled[run.range].backgroundColor = Ink.exploring.base.opacity(0.14)
        }
        return Text(styled)
    }
}
