import SwiftUI

// One continuous outline for the island. On a notched display the top edge sits on the bezel and two
// concave fillets pour the shape out of it; on other displays it is a floating rounded capsule.
struct NotchShape: Shape {
    var shoulder: CGFloat
    var topRadius: CGFloat
    var bottomRadius: CGFloat
    var closed = true

    var animatableData: AnimatablePair<CGFloat, AnimatablePair<CGFloat, CGFloat>> {
        get { AnimatablePair(shoulder, AnimatablePair(topRadius, bottomRadius)) }
        set { shoulder = newValue.first; topRadius = newValue.second.first; bottomRadius = newValue.second.second }
    }

    func path(in r: CGRect) -> Path {
        var p = Path()
        let w = r.width, h = r.height, s = min(shoulder, w / 4)
        let br = max(0, min(bottomRadius, (w - 2 * s) / 2, h / 2))
        if s > 0 {
            let fillet = max(0, min(s, h - br))
            p.move(to: CGPoint(x: r.minX, y: r.minY))
            p.addQuadCurve(to: CGPoint(x: r.minX + s, y: r.minY + fillet), control: CGPoint(x: r.minX + s, y: r.minY))
            p.addLine(to: CGPoint(x: r.minX + s, y: r.maxY - br))
            p.addArc(tangent1End: CGPoint(x: r.minX + s, y: r.maxY), tangent2End: CGPoint(x: r.minX + s + br, y: r.maxY), radius: br)
            p.addLine(to: CGPoint(x: r.maxX - s - br, y: r.maxY))
            p.addArc(tangent1End: CGPoint(x: r.maxX - s, y: r.maxY), tangent2End: CGPoint(x: r.maxX - s, y: r.maxY - br), radius: br)
            p.addLine(to: CGPoint(x: r.maxX - s, y: r.minY + fillet))
            p.addQuadCurve(to: CGPoint(x: r.maxX, y: r.minY), control: CGPoint(x: r.maxX - s, y: r.minY))
            if closed { p.closeSubpath() }
            return p
        }
        let tr = max(0, min(topRadius, w / 2, h / 2))
        return UnevenRoundedRectangle(topLeadingRadius: tr, bottomLeadingRadius: br, bottomTrailingRadius: br,
                                      topTrailingRadius: tr, style: .continuous).path(in: r)
    }
}

private struct HeightKey: PreferenceKey {
    static let defaultValue: [String: CGFloat] = [:]
    static func reduce(value: inout [String: CGFloat], nextValue: () -> [String: CGFloat]) {
        value.merge(nextValue()) { _, new in new }
    }
}

// Layer crossfade: a whisper of scale and blur on top of opacity. Light enough to stay on the GPU fast path
// at 120 Hz, and the outgoing layer clears quickly so the two never read as a double image.
private struct Dissolve: ViewModifier {
    let active: Bool
    func body(content: Content) -> some View {
        content
            .opacity(active ? 0 : 1)
            .scaleEffect(active ? 0.982 : 1, anchor: .top)
            .offset(y: active ? -6 : 0)
            .blur(radius: active ? 1.5 : 0)
    }
}

private extension AnyTransition {
    static func layerSwap(reduced: Bool) -> AnyTransition {
        if reduced { return .opacity.animation(.easeOut(duration: 0.12)) }
        let dissolve = AnyTransition.modifier(active: Dissolve(active: true), identity: Dissolve(active: false))
        return .asymmetric(insertion: dissolve.animation(.spring(response: 0.40, dampingFraction: 0.88).delay(0.035)),
                           removal: dissolve.animation(.easeOut(duration: 0.11)))
    }
}

@MainActor
struct IslandSurface: View {
    @ObservedObject var client: IslandClient
    @ObservedObject var state: IslandPresentation
    @ObservedObject var geometry: IslandGeometry
    @Environment(\.accessibilityReduceMotion) private var reduced

    private var layer: IslandLayer { geometry.layer }
    private var shape: NotchShape {
        let bottom: CGFloat = layer.isPanel ? 16 : layer == .toast ? 13.5 : (geometry.notched ? 11.5 : 9.5)
        return NotchShape(shoulder: geometry.shoulder, topRadius: 0, bottomRadius: bottom)
    }
    private var glass: Bool { state.settings.panelLook == "liquidGlass" && layer.isPanel }
    // A hairline rim that is almost invisible where the shoulders leave the bezel and catches light along the
    // lower arc, like the edge of a glass bezel. Liquid Glass gets a brighter specular edge.
    private var rim: LinearGradient {
        let top = glass ? 0.05 : 0.02, bottom = glass ? 0.20 : 0.11
        return LinearGradient(stops: [.init(color: .white.opacity(top), location: 0),
                                      .init(color: .white.opacity(top + (bottom - top) * 0.35), location: 0.55),
                                      .init(color: .white.opacity(bottom), location: 1)],
                              startPoint: .top, endPoint: .bottom)
    }

    private var halo: (Color, CGFloat, CGFloat, Bool) {
        switch layer {
        case .approval: (Ink.approval.base.opacity(0.18), 18, 4, true)
        case .question: (Ink.question.base.opacity(0.18), 18, 4, true)
        case .plan: (Ink.exploring.base.opacity(0.15), 18, 4, true)
        case .flash:
            state.flash?.tone == "error" ? (Ink.error.bright.opacity(0.18), 16, 3, true)
                : state.flash?.tone == "deny" ? (.clear, 0, 0, false) : (Ink.done.base.opacity(0.18), 16, 3, true)
        case .toast:
            state.toast?.kind == "error" ? (Ink.error.bright.opacity(0.18), 16, 3, true)
                : (Ink.tone(alert: state.toast?.kind ?? "").base.opacity(0.14), 16, 3, true)
        default: (.clear, 0, 0, false)
        }
    }

    var body: some View {
        let lifted = layer != .collapsed
        let total = CGSize(width: geometry.size.width + 2 * geometry.shoulder, height: geometry.size.height)
        ZStack(alignment: .top) {
            chrome
                .shadow(color: .black.opacity(lifted ? 0.56 : 0), radius: lifted ? 8 : 0, y: lifted ? 2 : 0)
                .shadow(color: .black.opacity(lifted ? 0.28 : 0), radius: lifted ? 20 : 0, y: lifted ? 7 : 0)
                .shadow(color: halo.0, radius: halo.3 ? halo.1 : 0, y: halo.3 ? halo.2 : 0)
            ZStack(alignment: .top) {
                content
                    .id(layer.rawValue)
                    .transition(.layerSwap(reduced: reduced))
            }
            .frame(width: total.width, height: total.height, alignment: .top)
            .clipShape(shape)
            NotchShape(shoulder: shape.shoulder, topRadius: shape.topRadius, bottomRadius: shape.bottomRadius,
                       closed: false)
                .stroke(rim, lineWidth: 1)
                .opacity(lifted ? 1 : 0)
                .clipShape(shape)
                .allowsHitTesting(false)
        }
        .frame(width: total.width, height: total.height, alignment: .top)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .onPreferenceChange(HeightKey.self) { value in MainActor.assumeIsolated { geometry.report(value) } }
        .environment(\.openURL, OpenURLAction { _ in .discarded })
        .preferredColorScheme(.dark)
        .environment(\.colorScheme, .dark)
    }

    @ViewBuilder private var chrome: some View {
        ZStack {
            // Avoid keeping a live macOS glass backdrop mounted while in opaque Black mode.
            if glass {
                #if compiler(>=6.2)
                if #available(macOS 26, *) {
                    shape.fill(Color.clear).glassEffect(.regular, in: shape)
                } else {
                    HUDMaterial().clipShape(shape)
                }
                #else
                HUDMaterial().clipShape(shape)
                #endif
            }
            // A dark veil keeps glowing sprites, diffs and options legible over bright windows.
            shape.fill(Color.black.opacity(glass ? max(0.25, state.settings.glassOpacity) : 1))
        }
    }

    @ViewBuilder private var content: some View {
        let width = geometry.contentWidth
        Group {
            switch layer {
            case .collapsed: CollapsedIsland(state: state, geometry: geometry)
            case .toast: ToastDrop(state: state, geometry: geometry)
            case .flash: FlashDrop(state: state, geometry: geometry)
            default:
                PanelLayer(client: client, state: state, geometry: geometry, actions: state.actions, layer: layer)
                    .frame(width: width)
                    .fixedSize(horizontal: false, vertical: true)
                    .background(GeometryReader { proxy in
                        Color.clear.preference(key: HeightKey.self, value: [layer.rawValue: proxy.size.height])
                    })
            }
        }
        .frame(width: width)
        .padding(.horizontal, geometry.shoulder)
    }
}

// MARK: Collapsed

struct CountBadge: View {
    let threads: [IslandThread]
    var body: some View {
        let waiting = threads.filter { $0.status.hasPrefix("needs_") }
        let failed = threads.filter { $0.status == "failed" && $0.isUnread }.count
        let running = threads.filter { $0.status == "running" }.count
        let done = threads.filter { $0.status == "done_unread" }.count
        Group {
            if !waiting.isEmpty {
                let onlyQuestions = waiting.allSatisfy { $0.status == "needs_answer" }
                pill(String(waiting.count), tone: onlyQuestions ? Ink.question : Ink.approval)
            } else if failed > 0 {
                pill(String(failed), tone: Ink.error)
            } else if running > 0 {
                Text(String(running)).font(.system(size: 9.5, weight: .semibold)).monospacedDigit()
                    .foregroundStyle(.white.opacity(0.92))
                    .frame(minWidth: 16, minHeight: 15).padding(.horizontal, 2.5)
                    .background(Color.white.opacity(0.16), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
            } else if done > 0 {
                Image(systemName: "checkmark").font(.system(size: 8, weight: .heavy)).foregroundStyle(Ink.done.bright)
                    .frame(width: 16, height: 15)
                    .background(Ink.done.base.opacity(0.20), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
            } else {
                Circle().fill(Color.white.opacity(0.22)).frame(width: 4, height: 4)
            }
        }
        .accessibilityLabel("\(waiting.count) waiting, \(running) running")
    }
    private func pill(_ text: String, tone: Tone) -> some View {
        Text(text).font(.system(size: 9.5, weight: .semibold)).monospacedDigit()
            .foregroundStyle(tone.bright)
            .frame(minWidth: 16, minHeight: 15).padding(.horizontal, 2.5)
            .background(tone.base.opacity(0.22), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
            .shadow(color: tone.base.opacity(0.35), radius: 3)
    }
}

struct Companion: View {
    let thread: IslandThread?
    let showPet: Bool
    var px: CGFloat = 2.5
    var body: some View {
        let status = thread?.status ?? "idle"
        let activity = thread?.activity ?? "idle"
        if showPet {
            PixelPetView(status: status, activity: activity, px: px)
        } else {
            StatusDot(tone: Ink.tone(status: status, activity: activity), size: px * 2.4,
                      pulse: status.hasPrefix("needs_") || status == "running")
        }
    }
}

private struct CollapsedIsland: View {
    @ObservedObject var state: IslandPresentation
    @ObservedObject var geometry: IslandGeometry
    var body: some View {
        let threads = state.threads
        let lead = threads.first { $0.status != "idle" }
        Button { state.expand(key: false) } label: {
            Group {
                if geometry.notched {
                    // Keep the pet and count locked beside the physical camera while the shell expands around them.
                    HStack(spacing: 0) {
                        Spacer(minLength: 0)
                        Companion(thread: lead, showPet: state.settings.showPixelPet)
                            .frame(width: IslandMetrics.ear, height: geometry.notchHeight)
                        Color.clear.frame(width: geometry.notchWidth)
                        CountBadge(threads: threads)
                            .frame(width: IslandMetrics.ear, height: geometry.notchHeight)
                        Spacer(minLength: 0)
                    }
                    .frame(height: geometry.notchHeight)
                } else {
                    // Seat as a compact mini-notch flush inside the external monitor's menu bar.
                    HStack(spacing: 0) {
                        Spacer(minLength: 0)
                        if let lead {
                            HStack(spacing: 9) {
                                Companion(thread: lead, showPet: state.settings.showPixelPet, px: 2.2)
                                CountBadge(threads: threads)
                            }
                            .frame(width: IslandMetrics.externalActive)
                        } else {
                            Companion(thread: nil, showPet: state.settings.showPixelPet, px: 2.1)
                                .frame(width: IslandMetrics.externalIdle)
                        }
                        Spacer(minLength: 0)
                    }
                    .frame(height: geometry.menuBarHeight)
                }
            }
            .frame(maxWidth: .infinity)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Expand BB Island")
    }
}

// MARK: Toast and confirmation drops

// The pet and the count keep the exact spot they had in the collapsed ears, so the shape grows around them.
private struct TopBand: View {
    @ObservedObject var state: IslandPresentation
    @ObservedObject var geometry: IslandGeometry
    var body: some View {
        let lead = state.threads.first { $0.status != "idle" }
        if geometry.notched {
            HStack(spacing: 0) {
                Spacer(minLength: 0)
                Companion(thread: lead, showPet: state.settings.showPixelPet)
                    .frame(width: IslandMetrics.ear)
                Color.clear.frame(width: geometry.notchWidth)
                CountBadge(threads: state.threads).frame(width: IslandMetrics.ear)
                Spacer(minLength: 0)
            }
            .frame(height: geometry.notchHeight)
        } else {
            HStack(spacing: 0) {
                Spacer(minLength: 0)
                HStack(spacing: 9) {
                    Companion(thread: lead, showPet: state.settings.showPixelPet, px: 2.2)
                    CountBadge(threads: state.threads)
                }
                Spacer(minLength: 0)
            }
            .frame(height: geometry.menuBarHeight)
        }
    }
}

private struct ToastDrop: View {
    @ObservedObject var state: IslandPresentation
    @ObservedObject var geometry: IslandGeometry
    var body: some View {
        VStack(spacing: 0) {
            TopBand(state: state, geometry: geometry)
            if let alert = state.toast {
                let tone = Ink.tone(alert: alert.kind)
                Button { state.openToast() } label: {
                    HStack(spacing: 7) {
                        StatusDot(tone: tone, size: 6, pulse: alert.kind != "completed")
                        Text(alert.threadTitle).font(.system(size: 11, weight: .semibold)).foregroundStyle(.white.opacity(0.94))
                            .lineLimit(1).layoutPriority(1)
                        Text(alert.summary).font(.system(size: 11)).foregroundStyle(.white.opacity(0.50)).lineLimit(1)
                        Spacer(minLength: 2)
                        Image(systemName: "arrow.up.right").font(.system(size: 9, weight: .semibold)).foregroundStyle(.white.opacity(0.42))
                    }
                    .padding(.horizontal, 12)
                    .frame(height: geometry.notched ? 34 : 32)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(alert.threadTitle + ", " + alert.summary)
            }
        }
    }
}

private struct FlashDrop: View {
    @ObservedObject var state: IslandPresentation
    @ObservedObject var geometry: IslandGeometry
    var body: some View {
        VStack(spacing: 0) {
            if geometry.notched { Color.clear.frame(height: geometry.notchHeight) }
            if let flash = state.flash {
                let color: Color = flash.tone == "error" ? Ink.error.bright : flash.tone == "deny" ? .white.opacity(0.78) : Ink.done.bright
                HStack(spacing: 6) {
                    Image(systemName: flash.symbol).font(.system(size: 10.5, weight: .bold))
                    Text(flash.text).font(.system(size: 11.5, weight: .semibold))
                }
                .foregroundStyle(color)
                .frame(maxWidth: .infinity)
                .frame(height: geometry.notched ? 30 : geometry.size.height)
            }
        }
    }
}

private struct HUDMaterial: NSViewRepresentable {
    func makeNSView(context: Context) -> NSVisualEffectView {
        let view = NSVisualEffectView()
        view.material = .hudWindow
        view.blendingMode = .behindWindow
        view.state = .active
        return view
    }
    func updateNSView(_ view: NSVisualEffectView, context: Context) {}
}
