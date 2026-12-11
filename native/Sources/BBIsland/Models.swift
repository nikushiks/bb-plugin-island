import Foundation

// Wire models mirror lib/contract.ts. No host objects or untyped provider payloads cross this boundary.
struct IslandSnapshot: Codable, Sendable {
    let revision: Int
    let alerts: [IslandAlert]
    let threads: [IslandThread]
    let settings: IslandSettings
}

struct IslandSettings: Codable, Equatable, Sendable {
    var nativeEnabled = true
    var panelLook = "black"
    var glassOpacity = 0.68
    var screenMode = "external"
    var hideWhenIdle = false
    var showMenuBarIcon = true
    var showPixelPet = true
    var autoExpandAttention = true
    var hoverToExpand = true
    var hoverToOpenDone = true
    var hoverDelayMs = 180
    var toastSeconds = 4.5
    var showSubtasks = true
    var showContextUsage = true
    var maxIdleThreads = 6
    var soundMode = "soft"
    var soundVolume = 0.18
    var customSoundDir = ""
    var muteWhenBBFocused = false
    var soundOnApproval = true
    var soundOnQuestion = true
    var soundOnPlan = true
    var soundOnCompleted = true
    var soundOnError = true

    init() {}
    // Tolerate snapshots from an older or newer plugin build: missing keys keep their defaults.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func v<T: Decodable>(_ key: CodingKeys, _ fallback: T) -> T { (try? c.decodeIfPresent(T.self, forKey: key)) ?? fallback }
        let d = IslandSettings()
        nativeEnabled = v(.nativeEnabled, d.nativeEnabled)
        panelLook = v(.panelLook, d.panelLook)
        glassOpacity = v(.glassOpacity, d.glassOpacity)
        screenMode = v(.screenMode, d.screenMode)
        hideWhenIdle = v(.hideWhenIdle, d.hideWhenIdle)
        showMenuBarIcon = v(.showMenuBarIcon, d.showMenuBarIcon)
        showPixelPet = v(.showPixelPet, d.showPixelPet)
        autoExpandAttention = v(.autoExpandAttention, d.autoExpandAttention)
        hoverToExpand = v(.hoverToExpand, d.hoverToExpand)
        hoverToOpenDone = v(.hoverToOpenDone, d.hoverToOpenDone)
        hoverDelayMs = v(.hoverDelayMs, d.hoverDelayMs)
        toastSeconds = v(.toastSeconds, d.toastSeconds)
        showSubtasks = v(.showSubtasks, d.showSubtasks)
        showContextUsage = v(.showContextUsage, d.showContextUsage)
        maxIdleThreads = v(.maxIdleThreads, d.maxIdleThreads)
        soundMode = v(.soundMode, d.soundMode)
        soundVolume = v(.soundVolume, d.soundVolume)
        customSoundDir = v(.customSoundDir, d.customSoundDir)
        muteWhenBBFocused = v(.muteWhenBBFocused, d.muteWhenBBFocused)
        soundOnApproval = v(.soundOnApproval, d.soundOnApproval)
        soundOnQuestion = v(.soundOnQuestion, d.soundOnQuestion)
        soundOnPlan = v(.soundOnPlan, d.soundOnPlan)
        soundOnCompleted = v(.soundOnCompleted, d.soundOnCompleted)
        soundOnError = v(.soundOnError, d.soundOnError)
    }
}

struct IslandAlert: Codable, Identifiable, Equatable, Sendable {
    let id: Int
    let threadId, projectName, threadTitle, kind, summary: String
    let createdAtMs: Int
}

struct IslandInteraction: Codable, Identifiable, Sendable {
    let id, rawKind, kind, title, subtitle, toolName, plan: String
    let subjectKind: String?
    let previewTruncated: Bool?
    let options: [IslandOption]
    let questions: [IslandQuestion]
    let diff: [IslandDiffLine]
    let added, removed: Int
    let canCancel, canFeedback: Bool
}

struct IslandOption: Codable, Identifiable, Sendable {
    let id, label: String
    let description: String?
}

struct IslandQuestion: Codable, Identifiable, Sendable {
    let id, prompt, header: String
    let multiSelect, allowOther, required: Bool
    let options: [IslandOption]
}

struct IslandDiffLine: Codable, Sendable {
    let kind, text: String
    let oldLine, newLine: Int?
}

struct IslandThread: Codable, Identifiable, Sendable {
    let id, title, projectId, projectName, status: String
    let isUnread: Bool
    let provider, model, reasoningLevel: String
    let providerName: String?
    let activityKind: String?
    let startedAtMs: Int?
    let updatedAtMs: Int
    let lastUserPrompt, activityLine, lastAssistantPreview, errorMessage: String
    let failedTurnRequestId: String?
    let contextUsage: IslandContext?
    let subtasks: [IslandSubtask]
    let backgroundTaskCount: Int
    let backgroundTaskLabels: [String]
    let interactions: [IslandInteraction]

    var needsAttention: Bool { !interactions.isEmpty }
    var activity: String { activityKind ?? (status == "running" ? "working" : "idle") }
    var providerShort: String { providerName ?? provider }
}

struct IslandContext: Codable, Sendable {
    let usedTokens, limit: Int?
    let fillPercent: Double?
}

struct IslandSubtask: Codable, Identifiable, Sendable {
    let id, title, provider, model, status, activityLine: String
    let providerName: String?
    let activityKind: String?
}

struct CardEntry: Identifiable {
    let thread: IslandThread
    let interaction: IslandInteraction
    var id: String { thread.id + "/" + interaction.id }
}
