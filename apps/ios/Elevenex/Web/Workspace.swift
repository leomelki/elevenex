import Combine
import Network
import UIKit
import WebKit

/// One live document and history, bound to an immutable origin and profile.
/// Going to Machines retains it. Opening a different machine closes it.
@MainActor
final class Workspace: NSObject, ObservableObject {
    @Published private(set) var connection = ConnectionState()
    @Published var warning: String?
    var showMachines: (() -> Void)?
    var didOpen: (() -> Void)?

    let policy: NavigationPolicy
    let picker = AttachmentPicker()
    weak var externalPrompt: UIAlertController?
    private(set) var webView: WKWebView?
    private(set) var visible = false
    private let machine: Machine
    private weak var container: UIView?
    private let path = NWPathMonitor()
    private var preparation: Task<Void, Never>?
    private var timeout: Task<Void, Never>?
    private var navigation: WKNavigation?
    private var closed = false

    var machineID: UUID { machine.id }

    init(machine: Machine) {
        self.machine = machine
        policy = NavigationPolicy(origin: machine.origin)
        super.init()
    }

    func start() {
        path.pathUpdateHandler = { [weak self] update in
            let online = update.status == .satisfied
            Task { @MainActor [weak self] in
                guard let self, !self.closed else { return }
                self.connection.networkChanged(online: online)
                self.recoverIfNeeded()
            }
        }
        path.start(queue: .main)
        prepare()
    }

    private func prepare() {
        guard preparation == nil, !closed else { return }
        connection = ConnectionState()
        preparation = Task { [weak self, machine] in
            do {
                let configuration = try await WebsiteProfile.configuration(for: machine)
                guard let self, !self.closed, !Task.isCancelled else { return }
                self.preparation = nil
                let view = WKWebView(frame: .zero, configuration: configuration)
                view.navigationDelegate = self
                view.uiDelegate = self
                view.allowsBackForwardNavigationGestures = true
                view.allowsLinkPreview = false
                view.isOpaque = false
                view.backgroundColor = .clear
                view.scrollView.contentInsetAdjustmentBehavior = .never
                view.scrollView.keyboardDismissMode = .interactive
                self.addMachineActions(to: view)
                self.webView = view
                if let container = self.container { self.attach(to: container) }
                if self.visible { self.retry() }
            } catch {
                guard let self, !self.closed else { return }
                self.preparation = nil
                self.fail(.configuration)
            }
        }
    }

    func attach(to parent: UIView) {
        container = parent
        guard let webView, webView.superview !== parent else { return }
        webView.frame = parent.bounds
        webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        parent.addSubview(webView)
    }

    func setVisible(_ visible: Bool) {
        guard !closed, self.visible != visible else { return }
        self.visible = visible
        if !visible {
            webView?.endEditing(true)
            webView?.pauseAllMediaPlayback(completionHandler: nil)
            return
        }
        if webView != nil && connection.phase == .preparing { retry() }
        if connection.phase == .ready { didOpen?() }
        recoverIfNeeded()
    }

    func back() {
        guard visible else { return }
        if let webView, webView.canGoBack {
            webView.goBack()
        } else {
            showMachines?()
        }
    }

    func retry() {
        guard !closed, visible else { return }
        guard let webView else {
            prepare()
            return
        }
        // A retry is always a new, idempotent request to the saved origin.
        // Never reload an arbitrary URL or resubmit a form.
        navigation = nil
        webView.stopLoading()
        let request = URLRequest(
            url: policy.origin.root, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
        guard let attempt = webView.load(request) else {
            fail(.unreachable)
            return
        }
        began(attempt)
    }

    func close() {
        guard !closed else { return }
        closed = true
        visible = false
        preparation?.cancel()
        preparation = nil
        timeout?.cancel()
        timeout = nil
        navigation = nil
        path.cancel()
        dismissPrompts()
        picker.close()
        webView?.navigationDelegate = nil
        webView?.uiDelegate = nil
        webView?.stopLoading()
        webView?.removeFromSuperview()
        webView = nil
        container = nil
        showMachines = nil
        didOpen = nil
    }

    private func began(_ attempt: WKNavigation) {
        guard navigation !== attempt else { return }
        dismissPrompts()
        navigation = attempt
        connection.loading()
        timeout?.cancel()
        timeout = Task { [weak self, weak attempt] in
            do { try await Task.sleep(for: .seconds(40)) } catch { return }
            guard let self, let attempt, self.navigation === attempt else { return }
            // Cancel before any retry. A path restoration can race this timer.
            self.navigation = nil
            self.webView?.stopLoading()
            self.refused(.unreachable)
        }
    }

    private func recoverIfNeeded() {
        if connection.shouldReconnect(visible: visible) { retry() }
    }

    private func fail(_ issue: ConnectionIssue) {
        timeout?.cancel()
        timeout = nil
        navigation = nil
        connection.failed(issue)
        recoverIfNeeded()
    }

    private func refused(_ issue: ConnectionIssue, notify: Bool = true) {
        guard connection.hasPage, let webView, webView.hasOnlySecureContent,
            policy.permitsResponse(webView.url)
        else {
            fail(issue)
            return
        }
        timeout?.cancel()
        timeout = nil
        navigation = nil
        connection.completed()
        if visible && notify {
            warning = issue == .blocked ? "This link can’t open in the workspace." : "Couldn’t open the next page."
        }
    }
}

extension Workspace: WKNavigationDelegate {
    func webView(_ view: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard view === webView else { return .cancel }
        let target: NavigationPolicy.Target = action.targetFrame.map { $0.isMainFrame ? .main : .child } ?? .newWindow
        // A redirect during a provisional load must never inherit the initial
        // tap's ability to leave the workspace or open a system app.
        let canHandOff = navigation == nil && connection.phase == .ready && trustedMainFrame(action.sourceFrame)
        let decision = policy.decide(
            action.request.url, target: target, fromTrustedMainFrame: canHandOff,
            activatedLink: action.navigationType == .linkActivated, method: action.request.httpMethod,
            download: action.shouldPerformDownload
        )
        switch decision {
        case .allow:
            return .allow
        case .machines:
            if visible { showMachines?() }
        case .confirmExternal:
            if visible, let url = action.request.url { confirmExternal(url) }
        case .block:
            if target == .main { refused(.blocked) }
        }
        return .cancel
    }

    func webView(_ view: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy
    {
        guard view === webView else { return .cancel }
        let http = response.response as? HTTPURLResponse
        let issue = policy.responseIssue(
            url: http?.url, status: http?.statusCode, mainFrame: response.isForMainFrame,
            canShow: response.canShowMIMEType, mimeType: http?.mimeType,
            disposition: http?.value(forHTTPHeaderField: "Content-Disposition")
        )
        guard let issue else { return .allow }
        if response.isForMainFrame { refused(issue) }
        return .cancel
    }

    func webView(_ view: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        guard view === webView, let navigation else { return }
        began(navigation)
    }

    func webView(_ view: WKWebView, didReceiveServerRedirectForProvisionalNavigation navigation: WKNavigation!) {
        guard view === webView, navigation === self.navigation else { return }
        if let url = view.url, !policy.permitsResponse(url) {
            refused(.blocked)
            view.stopLoading()
        }
    }

    func webView(_ view: WKWebView, didCommit navigation: WKNavigation!) {
        guard view === webView, let navigation, navigation === self.navigation else { return }
        connection.committed()
        guard policy.permitsResponse(view.url) else {
            fail(.blocked)
            view.stopLoading()
            return
        }
    }

    func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
        guard view === webView, let navigation, navigation === self.navigation else { return }
        guard policy.permitsResponse(view.url), view.hasOnlySecureContent else {
            fail(.blocked)
            return
        }
        timeout?.cancel()
        timeout = nil
        self.navigation = nil
        connection.completed()
        if visible { didOpen?() }
    }

    func webView(_ view: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard view === webView, let navigation, navigation === self.navigation else { return }
        refused(ConnectionIssue(error), notify: (error as NSError).code != NSURLErrorCancelled)
    }

    func webView(_ view: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        guard view === webView, let navigation, navigation === self.navigation else { return }
        fail(ConnectionIssue(error))
    }

    func webViewWebContentProcessDidTerminate(_ view: WKWebView) {
        guard view === webView else { return }
        dismissPrompts()
        fail(.ended)
    }

    func webView(
        _ view: WKWebView, respondTo challenge: URLAuthenticationChallenge
    ) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        guard view === webView,
            challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust
        else {
            return (.cancelAuthenticationChallenge, nil)
        }
        // iOS performs certificate, host and chain verification. No bypass UI.
        return (.performDefaultHandling, nil)
    }

    func webView(
        _ view: WKWebView, authenticationChallenge: URLAuthenticationChallenge,
        shouldAllowDeprecatedTLS decisionHandler: @escaping @MainActor @Sendable (Bool) -> Void
    ) {
        decisionHandler(false)
    }
}
