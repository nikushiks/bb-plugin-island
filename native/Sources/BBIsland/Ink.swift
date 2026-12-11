import SwiftUI

extension Color {
    init(hex: UInt32, opacity: Double = 1) {
        self.init(.sRGB, red: Double((hex >> 16) & 0xFF) / 255, green: Double((hex >> 8) & 0xFF) / 255,
                  blue: Double(hex & 0xFF) / 255, opacity: opacity)
    }
}

// Semantic palette shared with Vibe Island's public site: one hue per kind of state, never decoration.
struct Tone: Equatable {
    let base: Color
    let bright: Color
}

enum Ink {
    static let working = Tone(base: Color(hex: 0x3B82F6), bright: Color(hex: 0x60A5FA))
    static let exploring = Tone(base: Color(hex: 0xA855F7), bright: Color(hex: 0xC084FC))
    static let done = Tone(base: Color(hex: 0x22C55E), bright: Color(hex: 0x4ADE80))
    static let approval = Tone(base: Color(hex: 0xF97316), bright: Color(hex: 0xFB923C))
    static let question = Tone(base: Color(hex: 0x06B6D4), bright: Color(hex: 0x22D3EE))
    static let error = Tone(base: Color(hex: 0xEF4444), bright: Color(hex: 0xF87171))
    static let idle = Tone(base: Color(hex: 0x737373), bright: Color(hex: 0xA3A3A3))
    static let delText = Color(hex: 0xFCA5A5)
    static let separator = Color.white.opacity(0.07)

    static func tone(status: String, activity: String = "working") -> Tone {
        switch status {
        case "needs_approval": approval
        case "needs_answer": question
        case "needs_plan": exploring
        case "failed": error
        case "done_unread": done
        case "running": activity == "exploring" ? exploring : working
        default: idle
        }
    }

    static func tone(alert kind: String) -> Tone {
        switch kind {
        case "approval": approval
        case "question": question
        case "plan": exploring
        case "error": error
        case "completed": done
        default: idle
        }
    }

    static func tone(interaction kind: String) -> Tone {
        switch kind {
        case "approval": approval
        case "plan": exploring
        default: question
        }
    }
}

extension IslandThread {
    var tone: Tone { Ink.tone(status: status, activity: activity) }

    // One line that says what the thread is doing, in the words a person would use.
    var statusLine: String {
        if let first = interactions.first {
            switch first.kind {
            case "approval": return first.toolName.isEmpty ? "Permission requested" : "Permission · " + first.toolName
            case "plan": return "Plan ready for review"
            case "question": return "Waiting for your answer"
            default: return first.title.isEmpty ? "Needs you in BB" : first.title
            }
        }
        switch status {
        case "running":
            if !activityLine.isEmpty { return activityLine }
            return activity == "exploring" ? "Thinking…" : "Working…"
        case "failed": return errorMessage.isEmpty ? "Turn failed" : errorMessage
        case "done_unread": return lastAssistantPreview.isEmpty ? "Done — click to jump" : lastAssistantPreview
        default: return lastAssistantPreview.isEmpty ? "Idle" : lastAssistantPreview
        }
    }

    var age: String {
        let now = Int(Date().timeIntervalSince1970)
        if status == "running", let start = startedAtMs { return Self.clock(max(0, now - start / 1000)) }
        return Self.ago(max(0, now - updatedAtMs / 1000))
    }

    static func clock(_ seconds: Int) -> String {
        seconds < 3600 ? String(format: "%d:%02d", seconds / 60, seconds % 60)
            : String(format: "%dh %02dm", seconds / 3600, seconds % 3600 / 60)
    }

    static func ago(_ seconds: Int) -> String {
        switch seconds {
        case ..<60: "now"
        case ..<3600: "\(seconds / 60)m"
        case ..<86400: "\(seconds / 3600)h"
        default: "\(seconds / 86400)d"
        }
    }
}

struct Tag: View {
    let text: String
    var body: some View {
        Text(text).font(.system(size: 9.5, weight: .medium)).lineLimit(1)
            .foregroundStyle(.white.opacity(0.60))
            .padding(.horizontal, 5).padding(.vertical, 1.5)
            .background(Color.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 4, style: .continuous))
    }
}

// Tactile press for every island button: a crisp micro-scale and a slight dim while held. Plain otherwise,
// so labels keep their own fills and hover states.
struct Pressable: ButtonStyle {
    var scale: CGFloat = 0.97
    func makeBody(configuration: Configuration) -> some View {
        PressableBody(label: configuration.label, pressed: configuration.isPressed, scale: scale)
    }
}

private struct PressableBody<Label: View>: View {
    let label: Label
    let pressed: Bool
    let scale: CGFloat
    @Environment(\.accessibilityReduceMotion) private var reduced
    var body: some View {
        label
            .scaleEffect(pressed && !reduced ? scale : 1)
            .opacity(pressed ? 0.84 : 1)
            .animation(reduced ? nil : .spring(response: 0.2, dampingFraction: 0.78), value: pressed)
    }
}

// Scroll panes fade their content over ~9 pt at an edge that has more to scroll, so rows glide under the
// header and the bottom lip instead of shearing off at a hard line. Edges at rest stay fully opaque.
private struct EdgeFeather: ViewModifier {
    struct Edges: Equatable { var top = false, bottom = false }
    let size: CGFloat
    @State private var edges = Edges()
    func body(content: Content) -> some View {
        Group {
            if #available(macOS 15, *) {
                content.onScrollGeometryChange(for: Edges.self) { g in
                    Edges(top: g.visibleRect.minY > 0.5, bottom: g.visibleRect.maxY < g.contentSize.height - 0.5)
                } action: { _, new in edges = new }
            } else {
                content
            }
        }
        .mask {
            VStack(spacing: 0) {
                LinearGradient(colors: [.black.opacity(edges.top ? 0 : 1), .black], startPoint: .top, endPoint: .bottom)
                    .frame(height: size)
                Color.black
                LinearGradient(colors: [.black, .black.opacity(edges.bottom ? 0 : 1)], startPoint: .top, endPoint: .bottom)
                    .frame(height: size)
            }
            .animation(.easeOut(duration: 0.16), value: edges)
        }
    }
}

extension View {
    func edgeFeather(_ size: CGFloat = 9) -> some View { modifier(EdgeFeather(size: size)) }
}

struct IconControl: View {
    let title: String
    let symbol: String
    var selected = false
    var size: CGFloat = 20
    let perform: () -> Void
    @State private var hover = false
    init(_ title: String, symbol: String, selected: Bool = false, size: CGFloat = 20, perform: @escaping () -> Void) {
        self.title = title
        self.symbol = symbol
        self.selected = selected
        self.size = size
        self.perform = perform
    }
    var body: some View {
        Button(action: perform) {
            Image(systemName: symbol).font(.system(size: 10.5, weight: .medium))
                .foregroundStyle(.white.opacity(selected ? 0.95 : hover ? 0.92 : 0.55))
                .frame(width: size, height: size)
                .background(Color.white.opacity(hover ? 0.10 : selected ? 0.07 : 0), in: Circle())
                .contentShape(Circle())
        }
        .buttonStyle(Pressable(scale: 0.92)).help(title).accessibilityLabel(title)
        .onHover { hover = $0 }
        .animation(.easeOut(duration: 0.12), value: hover)
    }
}

// A glowing dot stands in for the companion when the pixel pet is turned off.
struct StatusDot: View {
    let tone: Tone
    var size: CGFloat = 6
    var pulse = false
    @Environment(\.accessibilityReduceMotion) private var reduced
    var body: some View {
        TimelineView(.animation(minimumInterval: 0.08, paused: !pulse || reduced)) { context in
            let t = context.date.timeIntervalSinceReferenceDate
            let a = pulse && !reduced ? 0.72 + 0.28 * (0.5 + 0.5 * sin(t * 3.2)) : 1
            Circle().fill(tone.bright).frame(width: size, height: size)
                .shadow(color: tone.base.opacity(0.7 * a), radius: size * 0.55)
                .opacity(a)
        }
        .frame(width: size, height: size)
    }
}
