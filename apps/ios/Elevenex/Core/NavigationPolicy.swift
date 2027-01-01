import Foundation
#if canImport(FoundationNetworking)
    import FoundationNetworking
#endif

/// Keep the launch capability out of the origin, script state and subsequent
/// loads. Reopening requires another workspace event from the mobile engine.
struct WorkspaceRequest {
    let policy: NavigationPolicy
    private var launch: String?

    init(_ workspace: WorkspaceLaunch) {
        policy = NavigationPolicy(port: workspace.port)
        launch = workspace.launch
    }

    mutating func take() -> URLRequest? {
        guard let launch, let url = URL(string: policy.entry) else { return nil }
        self.launch = nil
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
        request.httpMethod = "GET"
        request.setValue(launch, forHTTPHeaderField: "X-Elevenex-Launch")
        return request
    }
}

struct NavigationPolicy: Sendable {
    enum Target { case main, child, newWindow }
    enum Decision: Equatable { case allow, machines, reload, block }

    let port: UInt16
    private var origin: String { "http://127.0.0.1:\(port)" }
    var entry: String { origin + "/phone/" }

    func decide(
        _ url: URL?, target: Target, fromTrustedMainFrame: Bool, initial: Bool,
        reload: Bool, carriesLaunch: Bool, method: String?, download: Bool
    ) -> Decision {
        guard let url, isLocal(url), target != .newWindow, !download, method == "GET" else { return .block }
        if initial {
            return target == .main && carriesLaunch && !reload && url.absoluteString == entry ? .allow : .block
        }
        if isPicker(url) {
            return target == .main && fromTrustedMainFrame && !carriesLaunch && !reload ? .machines : .block
        }
        if reload {
            return target == .main && fromTrustedMainFrame ? .reload : .block
        }
        guard !carriesLaunch, target != .main || fromTrustedMainFrame else { return .block }
        return .allow
    }

    private func isLocal(_ url: URL) -> Bool {
        port > 0 && url.absoluteString.hasPrefix(origin + "/")
            && url.scheme == "http" && url.host == "127.0.0.1" && url.port == Int(port)
            && url.user == nil && url.password == nil
    }

    private func isPicker(_ url: URL) -> Bool {
        url.absoluteString == origin + "/phone/machines"
    }

    func permitsResponse(_ url: URL?) -> Bool {
        guard let url else { return false }
        return isLocal(url) && !isPicker(url)
    }

    func responseIssue(
        url: URL?, status: Int?, mainFrame: Bool, canShow: Bool, mimeType: String?, disposition: String?
    ) -> ConnectionIssue? {
        guard permitsResponse(url), let status else { return .blocked }
        if mainFrame && (!(200...299).contains(status) || status == 204 || status == 205) {
            return .server(status)
        }
        let delivery = disposition?.prefix(while: { $0 != ";" })
            .trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard canShow, delivery != "attachment" else { return .blocked }
        if mainFrame {
            let type = mimeType?.lowercased()
            guard type == "text/html" || type == "application/xhtml+xml" else { return .blocked }
        }
        return nil
    }

    /// Navigation delegates do not see all subresources. Require the exact
    /// authority including the slash, even when two launches use the same host.
    func contentRules() throws -> String {
        let authority = "127\\.0\\.0\\.1:\(port)/"
        let rules: [[String: [String: String]]] = [
            ["trigger": ["url-filter": ".*"], "action": ["type": "block"]],
            ["trigger": ["url-filter": "^http://\(authority)"], "action": ["type": "ignore-previous-rules"]],
            ["trigger": ["url-filter": "^ws://\(authority)"], "action": ["type": "ignore-previous-rules"]],
            ["trigger": ["url-filter": "^blob:http://\(authority)"], "action": ["type": "ignore-previous-rules"]],
            ["trigger": ["url-filter": "^data:image/"], "action": ["type": "ignore-previous-rules"]],
        ]
        return String(decoding: try JSONEncoder().encode(rules), as: UTF8.self)
    }
}
