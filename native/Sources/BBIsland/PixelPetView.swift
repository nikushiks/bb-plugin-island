import SwiftUI

// The island companion: a 6×4 pixel sprite after the one on vibeisland.app. Two antenna tips, a
// two-row body with cut-out eyes and two stubby feet. Every cell lands on the 0.5 pt device grid.
struct PixelPetView: View {
    let status: String
    var activity = "working"
    var px: CGFloat = 2.5
    var animate = true
    var sleeping = false
    @Environment(\.accessibilityReduceMotion) private var reduced

    private var interval: Double {
        switch status {
        case "running": activity == "exploring" ? 0.46 : 0.32
        case "needs_approval": 0.34
        case "needs_answer": 0.40
        case "needs_plan": 0.44
        case "done_unread": 0.40
        default: 0.55
        }
    }

    var body: some View {
        let tone = sleeping ? Ink.idle : Ink.tone(status: status, activity: activity)
        let live = animate && !reduced
        TimelineView(.animation(minimumInterval: interval, paused: !live)) { context in
            let frame = live ? Int(context.date.timeIntervalSinceReferenceDate / interval) : 0
            let pose = Pose(status: sleeping ? "sleep" : status, activity: activity, frame: frame)
            Canvas(opaque: false, rendersAsynchronously: false) { c, _ in
                func cell(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ color: Color) {
                    c.fill(Path(CGRect(x: x * px, y: y * px, width: w * px, height: px)), with: .color(color))
                }
                if pose.tips {
                    let tip = pose.tipsBright ? tone.bright : tone.base
                    cell(1, 0, 1, tip)
                    cell(4, 0, 1, tip)
                }
                cell(0, 1, 6, tone.base)
                cell(0, 2, 6, tone.base)
                if !pose.eyesClosed {
                    let row: CGFloat = pose.eyesLow ? 2 : 1
                    cell(1 + CGFloat(pose.eyeShift), row, 1, .black)
                    cell(4 + CGFloat(pose.eyeShift), row, 1, .black)
                }
                if pose.stride {
                    cell(1, 3, 1, tone.base)
                    cell(5, 3, 1, tone.base)
                } else {
                    cell(1, 3, 2, tone.base)
                    cell(4, 3, 2, tone.base)
                }
            }
            .frame(width: 6 * px, height: 4 * px)
            .overlay(alignment: .topTrailing) {
                if pose.spark {
                    Canvas { c, _ in
                        c.fill(Path(CGRect(x: 0, y: 0, width: px, height: 2 * px)), with: .color(tone.bright))
                        c.fill(Path(CGRect(x: 0, y: 3 * px, width: px, height: px)), with: .color(tone.bright))
                    }
                    .frame(width: px, height: 4 * px)
                    .offset(x: px * 1.6)
                }
            }
            .offset(y: -pose.lift)
            .opacity(pose.alpha)
            // Twin-tone glow: a tight core that crisps the sprite's edge and a faint, wider ambient bloom,
            // small enough to fade out well inside the 32 pt ear.
            .shadow(color: tone.base.opacity(0.55 * pose.glow), radius: px * 0.6)
            .shadow(color: tone.base.opacity(0.30 * pose.glow), radius: px * 1.8)
        }
        .frame(width: 6 * px, height: 4 * px)
        .accessibilityHidden(true)
    }
}

private struct Pose {
    var lift: CGFloat = 0
    var eyeShift = 0
    var eyesClosed = false
    var eyesLow = false
    var tips = true
    var tipsBright = true
    var stride = false
    var spark = false
    var glow = 1.0
    var alpha = 1.0

    init(status: String, activity: String, frame f: Int) {
        switch status {
        case "running" where activity == "exploring":
            eyeShift = [0, -1, 0, 1][f % 4]
        case "running":
            lift = f % 2 == 1 ? 1 : 0
            stride = f % 2 == 1
            tipsBright = f % 2 == 0
        case "needs_approval":
            lift = f % 4 == 0 ? 2 : 0
            eyesClosed = f % 6 == 5
            spark = f % 2 == 0
            tipsBright = f % 2 == 0
        case "needs_answer":
            lift = [0, 1, 1, 0][f % 4]
            eyesClosed = f % 6 == 5
        case "needs_plan":
            glow = [0.55, 0.75, 1, 0.75][f % 4]
        case "done_unread":
            lift = [0, 0.5, 1, 1, 0.5, 0][f % 6]
            eyesClosed = f % 12 == 8 || f % 12 == 10
        case "failed":
            tips = false
            eyesLow = true
            alpha = [1, 0.84, 0.7, 0.84][f % 4]
        case "sleep":
            eyesClosed = true
            tipsBright = false
            glow = 0.3
        default:
            tipsBright = false
            eyesClosed = f % 10 == 9
            glow = 0.55
        }
    }
}
