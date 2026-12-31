import Foundation

struct NavigationPolicy: Sendable {
    enum Target { case main, child, newWindow }
    enum Decision: Equatable { case allow, machines, confirmExternal, block }

    let origin: MachineOrigin

    /// A targetless popup isn't a top-level navigation. Only an explicit link
    /// from our main frame can even offer to leave the app.
    func decide(
        _ url: URL?,
        target: Target,
        fromTrustedMainFrame: Bool,
        activatedLink: Bool,
        method: String?,
        download: Bool
    ) -> Decision {
        guard let url, !download, let destination = MachineOrigin.of(url) else { return .block }
        if destination != origin {
            return target != .child && activatedLink && fromTrustedMainFrame && method == "GET"
                ? .confirmExternal : .block
        }
        guard target != .newWindow else { return .block }
        if isPicker(url) {
            return target == .main && fromTrustedMainFrame && method == "GET" ? .machines : .block
        }
        // Never replay a form during Back, retry or a machine switch. The phone
        // client makes its mutations with same-origin Fetch, not page navigation.
        guard method == "GET" else { return .block }
        return .allow
    }

    /// Check the final response separately. No redirect, download, or error page
    /// gets to act as a machine switch or open the system browser.
    func permitsResponse(_ url: URL?) -> Bool {
        guard let url else { return false }
        return MachineOrigin.of(url) == origin && !isPicker(url)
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

    private func isPicker(_ url: URL) -> Bool {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: true) else { return false }
        return parts.percentEncodedPath == "/phone/machines"
            && parts.percentEncodedQuery == nil && parts.percentEncodedFragment == nil
    }

    /// WebKit navigation delegates don't see every subresource. Block network
    /// loads by default, then allow just this machine and its secure socket.
    /// The slash following the authority is a required boundary.
    func contentRules() throws -> String {
        let authority = origin.authority
            .replacingOccurrences(of: ".", with: "\\.")
            .replacingOccurrences(of: "[", with: "\\[")
            .replacingOccurrences(of: "]", with: "\\]")
        let rules: [[String: [String: String]]] = [
            ["trigger": ["url-filter": ".*"], "action": ["type": "block"]],
            ["trigger": ["url-filter": "^https://\(authority)/"], "action": ["type": "ignore-previous-rules"]],
            ["trigger": ["url-filter": "^wss://\(authority)/"], "action": ["type": "ignore-previous-rules"]],
            ["trigger": ["url-filter": "^blob:https://\(authority)/"], "action": ["type": "ignore-previous-rules"]],
            ["trigger": ["url-filter": "^data:image/"], "action": ["type": "ignore-previous-rules"]],
        ]
        return String(decoding: try JSONEncoder().encode(rules), as: UTF8.self)
    }
}
