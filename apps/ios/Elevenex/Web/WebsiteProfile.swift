import Foundation
import WebKit

@MainActor
enum WebsiteProfile {
    static func configuration(for policy: NavigationPolicy) async throws -> WKWebViewConfiguration {
        try Task.checkCancellation()
        let rules = try await compile(policy)
        try Task.checkCancellation()

        let configuration = WKWebViewConfiguration()
        // Keep WebKit's user agent and any existing mobile suffix. The token is
        // a presentation hint only. The gateway still owns authentication.
        let suffix = configuration.applicationNameForUserAgent ?? ""
        configuration.applicationNameForUserAgent = [suffix, "ElevenexPhone/1 ElevenexConnect/1"]
            .filter { !$0.isEmpty }.joined(separator: " ")
        configuration.websiteDataStore = .nonPersistent()
        configuration.userContentController.add(rules)
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.defaultWebpagePreferences.preferredContentMode = .mobile
        configuration.ignoresViewportScaleLimits = true
        configuration.allowsInlineMediaPlayback = true
        configuration.allowsPictureInPictureMediaPlayback = false
        configuration.allowsAirPlayForMediaPlayback = false
        configuration.mediaTypesRequiringUserActionForPlayback = .all
        configuration.dataDetectorTypes = []
        return configuration
    }

    private static func compile(_ policy: NavigationPolicy) async throws -> WKContentRuleList {
        // A compiled list includes the private port. Keep only the live
        // object. Don't leave a history of origins in the default rule store.
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        try FileManager.default.createDirectory(
            at: folder, withIntermediateDirectories: false,
            attributes: [.protectionKey: FileProtectionType.complete]
        )
        defer { try? FileManager.default.removeItem(at: folder) }
        guard let store = WKContentRuleListStore(url: folder),
            let rules = try await store.compileContentRuleList(
                forIdentifier: "Machine", encodedContentRuleList: policy.contentRules()
            )
        else { throw URLError(.cannotLoadFromNetwork) }
        return rules
    }
}
