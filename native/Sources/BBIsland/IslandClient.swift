import Foundation
import Combine

private final class LocalSessionDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

enum IslandClientError: LocalizedError {
    case unsafeAddress, unavailable, rejected(Int)
    var errorDescription: String? {
        switch self {
        case .unsafeAddress: "BB requires a local connection."
        case .unavailable: "BB is unavailable."
        case .rejected(let status): status == 409 ? "The thread changed. Check the current card in BB." : "BB declined the action (HTTP \(status))."
        }
    }
}

@MainActor
final class IslandClient: ObservableObject {
    @Published private(set) var snapshot: IslandSnapshot?
    @Published private(set) var connectionStatus = "Connecting"
    var onAlert: ((IslandAlert) -> Void)?
    private let endpoint: URL
    private let token: String
    private let session: URLSession
    private var worker: Task<Void, Never>?
    private var lastSeenAlertId: Int?
    private var invalidated = false

    init(endpoint: URL, token: String) throws {
        guard endpoint.scheme == "http", ["127.0.0.1", "localhost", "::1", "[::1]"].contains(endpoint.host ?? ""),
              endpoint.user == nil, endpoint.password == nil, endpoint.query == nil, endpoint.fragment == nil,
              !token.isEmpty else { throw IslandClientError.unsafeAddress }
        self.endpoint = endpoint
        self.token = token
        let configuration = URLSessionConfiguration.ephemeral
        configuration.urlCache = nil
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        configuration.connectionProxyDictionary = [:]
        configuration.timeoutIntervalForRequest = 32
        self.session = URLSession(configuration: configuration, delegate: LocalSessionDelegate(), delegateQueue: nil)
    }

    private func request(_ path: String) -> URLRequest {
        var request = URLRequest(url: endpoint.appendingPathComponent(path))
        request.setValue(token, forHTTPHeaderField: "x-bb-plugin-token")
        if let revision = snapshot?.revision {
            request.setValue(String(revision), forHTTPHeaderField: "x-island-applied-revision")
        }
        return request
    }

    private func check(_ response: URLResponse) throws {
        guard let http = response as? HTTPURLResponse else { throw IslandClientError.unavailable }
        guard (200..<300).contains(http.statusCode) else { throw IslandClientError.rejected(http.statusCode) }
    }

    func action(_ name: String, _ body: [String: Any]) async throws {
        var request = request("actions/"+name)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (_, response) = try await session.data(for: request)
        try check(response)
    }

    private func sync(baseline: Bool) async throws {
        let (data, response) = try await session.data(for: request("snapshot"))
        try check(response)
        let next = try JSONDecoder().decode(IslandSnapshot.self, from: data)
        try Task.checkCancellation()
        let previouslyApplied = snapshot != nil
        snapshot = next
        connectionStatus = "Connected"
        let previous = lastSeenAlertId
        lastSeenAlertId = max(previous ?? 0, next.alerts.map(\.id).max() ?? 0)
        if !baseline || previouslyApplied { for alert in next.alerts where alert.id > (previous ?? 0) { onAlert?(alert) } }
    }

    private func stream() async throws {
        var r = request("events")
        r.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        let (bytes, response) = try await session.bytes(for: r)
        try check(response)
        guard response.mimeType == "text/event-stream" else { throw IslandClientError.unavailable }
        for try await line in bytes.lines {
            try Task.checkCancellation()
            if line.hasPrefix("data:"), let revision = Int(line.dropFirst(5).trimmingCharacters(in: .whitespaces)),
               revision != snapshot?.revision { try await sync(baseline: false) }
        }
        throw IslandClientError.unavailable
    }

    private func wait() async throws {
        var r = request("wait")
        r.url = r.url?.appending(queryItems: [URLQueryItem(name:"afterRevision",value:String(snapshot?.revision ?? 0)),URLQueryItem(name:"timeoutMs",value:"20000")])
        let (data,response) = try await session.data(for:r)
        try check(response)
        struct Bump: Decodable { let revision: Int }
        if try JSONDecoder().decode(Bump.self,from:data).revision != snapshot?.revision { try await sync(baseline:false) }
    }

    func start() {
        guard worker == nil, !invalidated else { return }
        worker = Task { [weak self] in
            guard let self else { return }
            var failures = 0
            while !Task.isCancelled {
                do {
                    try await sync(baseline:true)
                    if failures > 0 {
                        let retryStreamAt = ContinuousClock.now + .seconds(60)
                        repeat {
                            try Task.checkCancellation()
                            try await wait()
                        } while ContinuousClock.now < retryStreamAt
                    }
                    failures = 0
                    try await stream()
                } catch {
                    if Task.isCancelled { return }
                    connectionStatus = "Reconnecting"
                    failures = min(failures + 1, 5)
                    try? await Task.sleep(for:.milliseconds(250 * (1 << failures)))
                }
            }
        }
    }
    func stop() {
        invalidated = true
        worker?.cancel()
        worker = nil
        session.invalidateAndCancel()
    }
}
