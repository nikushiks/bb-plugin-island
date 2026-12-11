import AppKit
import AVFoundation

@MainActor
final class SoundEngine {
    private let engine = AVAudioEngine()
    private let player = AVAudioPlayerNode()
    private let format = AVAudioFormat(standardFormatWithSampleRate: 44100, channels: 2)!
    private var connected = false
    private var idle: Task<Void, Never>?
    private var sample: NSSound?
    private var lastPlay: [String: Date] = [:]
    private var cache: [String: AVAudioPCMBuffer] = [:]
    var quietUntil: Date = .distantPast

    func play(_ kind: String, thread: String? = nil, settings: IslandSettings, preview: Bool = false) {
        let enabled = ["approval": settings.soundOnApproval, "question": settings.soundOnQuestion,
                       "plan": settings.soundOnPlan, "completed": settings.soundOnCompleted, "error": settings.soundOnError]
        guard enabled[kind] != nil, settings.soundMode != "off", settings.soundVolume > 0 else { return }
        if !preview {
            guard Date() >= quietUntil, enabled[kind] == true, !(settings.muteWhenBBFocused && BBLauncher.isFocused) else { return }
            let key = (thread ?? "") + "/" + kind
            let now = Date()
            lastPlay = lastPlay.filter { now.timeIntervalSince($0.value) < 1.5 }
            guard lastPlay[key] == nil else { return }
            lastPlay[key] = now
        }
        let volume = Self.perceived(settings.soundVolume)
        if settings.soundMode == "system" {
            let names = ["approval": "Pop", "question": "Bottle", "plan": "Glass", "completed": "Tink", "error": "Basso"]
            if let sound = NSSound(named: NSSound.Name(names[kind] ?? "Tink")) {
                playSample(sound, volume)
                return
            }
        }
        if settings.soundMode == "custom", !settings.customSoundDir.isEmpty {
            let dir = URL(fileURLWithPath: (settings.customSoundDir as NSString).expandingTildeInPath)
            for ext in ["wav", "aiff", "aif", "caf", "m4a", "mp3"] {
                let url = dir.appendingPathComponent(kind).appendingPathExtension(ext)
                guard let attributes = try? url.resourceValues(forKeys: [.volumeIsLocalKey, .isRegularFileKey, .fileSizeKey]),
                      attributes.volumeIsLocal == true, attributes.isRegularFile == true,
                      (attributes.fileSize ?? Int.max) <= 8_388_608,
                      let sound = NSSound(contentsOf: url, byReference: false) else { continue }
                playSample(sound, volume)
                return
            }
        }
        let retro = settings.soundMode == "retro8bit"
        let key = (retro ? "retro/" : "soft/") + kind
        guard let buffer = cache[key] ?? (retro ? retroBuffer(kind) : softBuffer(kind)) else { return }
        cache[key] = buffer
        schedule(buffer, volume, interrupt: preview)
    }

    /// Slider position to linear gain. Loudness is roughly logarithmic, so a power curve gives the lower half
    /// of the slider whisper-level steps instead of jumping straight to loud: 18% ≈ 0.046, 50% ≈ 0.29.
    static func perceived(_ volume: Double) -> Float {
        Float(pow(min(1, max(0, volume)), 1.8))
    }

    private func playSample(_ sound: NSSound, _ volume: Float) {
        sample?.stop()
        sound.volume = volume
        sample = sound
        sound.play()
    }

    // Soft cues: a pure sine fundamental with a faint warm 2nd partial that dies away much faster than it
    // (no 3rd partial, so nothing glassy rings on laptop tweeters). 15 ms raised-cosine attack, a tight
    // exponential tail and a little stereo width; quiet and polite rather than lingering.
    private func softBuffer(_ kind: String) -> AVAudioPCMBuffer? {
        typealias Note = (frequency: Double, offset: Double, tail: Double, gain: Double, pan: Double)
        let notes: [Note]
        var warmth = 1.0
        switch kind {
        case "completed": notes = [(698.46, 0, 0.40, 0.9, -0.16), (1046.50, 0.090, 0.40, 0.66, 0.16)]
        case "approval": notes = [(659.25, 0, 0.25, 0.9, -0.14), (830.61, 0.085, 0.25, 0.8, 0.14)]
        case "question": notes = [(587.33, 0, 0.32, 0.85, -0.15), (880.00, 0.095, 0.32, 0.7, 0.15)]
        case "plan": notes = [(523.25, 0, 0.44, 0.75, -0.2), (659.25, 0.065, 0.44, 0.66, 0), (987.77, 0.130, 0.44, 0.5, 0.2)]
        default:
            notes = [(329.63, 0, 0.30, 0.9, -0.1), (261.63, 0.110, 0.30, 0.85, 0.1)]
            warmth = 0.6
        }
        let rate = format.sampleRate
        let duration = (notes.map { $0.offset + $0.tail }.max() ?? 0.4) + 0.04
        let frames = Int(rate * duration)
        var left = [Double](repeating: 0, count: frames), right = left
        let attack = 0.015
        for note in notes {
            let start = Int(note.offset * rate)
            let tau = note.tail / 5.6
            let angle = (note.pan + 1) * Double.pi / 4
            let gl = cos(angle), gr = sin(angle)
            for i in 0..<(frames - start) {
                let t = Double(i) / rate
                let rise = t < attack ? 0.5 - 0.5 * cos(Double.pi * t / attack) : 1
                let body = exp(-t / tau)
                let phase = 2 * Double.pi * note.frequency * t
                let tone = sin(phase) + 0.06 * warmth * exp(-t / (tau * 0.28)) * sin(2 * phase + 0.3)
                let v = note.gain * rise * body * tone
                left[start + i] += v * gl
                right[start + i] += v * gr
            }
        }
        return render(left, right, peak: 0.34)
    }

    // Kept for anyone who prefers it: a band-limited square wave in the console style.
    private func retroBuffer(_ kind: String) -> AVAudioPCMBuffer? {
        let notes: [Double]
        switch kind {
        case "approval": notes = [392, 523]
        case "question": notes = [440, 0, 587]
        case "plan": notes = [330, 392, 494]
        case "completed": notes = [523, 659, 784]
        default: notes = [311, 247, 196]
        }
        let rate = format.sampleRate
        let noteLength = Int(rate * 0.106)
        var mono = [Double](repeating: 0, count: noteLength * notes.count)
        for (index, frequency) in notes.enumerated() {
            for frame in 0..<noteLength {
                let t = Double(frame) / rate
                let phase = 2 * Double.pi * frequency * t
                let wave = sin(phase) + sin(3 * phase) / 3 + sin(5 * phase) / 5
                let envelope = max(0, min(1, t / 0.009, Double(noteLength - 1 - frame) / (rate * 0.029)))
                mono[index * noteLength + frame] = envelope * wave
            }
        }
        return render(mono, mono, peak: 0.24)
    }

    // Normalise into fixed headroom, soften any remaining peaks and fade the last 16 ms to silence.
    private func render(_ left: [Double], _ right: [Double], peak: Double) -> AVAudioPCMBuffer? {
        let count = left.count
        guard count > 0, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count)),
              let channels = buffer.floatChannelData else { return nil }
        buffer.frameLength = AVAudioFrameCount(count)
        let maximum = max(left.map(abs).max() ?? 0, right.map(abs).max() ?? 0, 1e-6)
        let scale = peak / maximum
        let fade = Int(format.sampleRate * 0.016)
        for i in 0..<count {
            let tail = i >= count - fade ? Double(count - 1 - i) / Double(fade) : 1
            channels[0][i] = Float(tanh(left[i] * scale * 1.1) / 1.1 * tail)
            channels[1][i] = Float(tanh(right[i] * scale * 1.1) / 1.1 * tail)
        }
        return buffer
    }

    private func schedule(_ buffer: AVAudioPCMBuffer, _ volume: Float, interrupt: Bool) {
        if !connected {
            engine.attach(player)
            engine.connect(player, to: engine.mainMixerNode, format: format)
            connected = true
        }
        if !engine.isRunning {
            do { try engine.start() } catch { return }
        }
        player.volume = volume
        // A preview while a cue is still ringing should be heard at the new level at once, not queued.
        if interrupt, player.isPlaying { player.stop() }
        player.scheduleBuffer(buffer, completionHandler: nil)
        player.play()
        idle?.cancel()
        idle = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(3)) } catch { return }
            self?.player.stop()
            self?.engine.stop()
        }
    }

    func stop() {
        idle?.cancel()
        player.stop()
        engine.stop()
        sample?.stop()
    }
}
