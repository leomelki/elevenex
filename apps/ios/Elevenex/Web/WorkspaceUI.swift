import UIKit
import WebKit

extension Workspace: WKUIDelegate, UIGestureRecognizerDelegate {
    func trustedMainFrame(_ frame: WKFrameInfo) -> Bool {
        guard frame.isMainFrame else { return false }
        let source = frame.securityOrigin
        let host = source.host.contains(":") && !source.host.hasPrefix("[") ? "[\(source.host)]" : source.host
        let port = source.port == 0 ? 443 : source.port
        guard source.protocol.lowercased() == "https",
            let origin = try? MachineOrigin("https://\(host):\(port)")
        else { return false }
        return origin == policy.origin
    }

    func addMachineActions(to view: WKWebView) {
        // Keep WebKit's one-finger Back/Forward gestures and the page's scroll.
        // This escape hatch also works when the loaded app can't render.
        let machines = UISwipeGestureRecognizer(target: self, action: #selector(machineSwipe))
        machines.direction = .down
        machines.numberOfTouchesRequired = 2
        machines.delegate = self
        view.addGestureRecognizer(machines)
        let back = UIScreenEdgePanGestureRecognizer(target: self, action: #selector(backAtRoot(_:)))
        back.edges = view.effectiveUserInterfaceLayoutDirection == .rightToLeft ? .right : .left
        back.delegate = self
        view.addGestureRecognizer(back)
        view.accessibilityCustomActions = [
            UIAccessibilityCustomAction(name: "Show machines", target: self, selector: #selector(machineAction))
        ]
    }

    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        guard visible else { return false }
        // Defer to WebKit for every Back step that belongs to the page.
        return !(gestureRecognizer is UIScreenEdgePanGestureRecognizer) || webView?.canGoBack == false
    }

    func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        otherGestureRecognizer === webView?.scrollView.panGestureRecognizer
    }

    @objc private func machineSwipe() {
        if visible { showMachines?() }
    }

    @objc private func backAtRoot(_ pan: UIScreenEdgePanGestureRecognizer) {
        guard visible, pan.state == .ended, let webView, !webView.canGoBack else { return }
        let direction: CGFloat = pan.edges == .right ? -1 : 1
        let distance = pan.translation(in: webView).x * direction
        if distance >= 72 || (distance > 16 && pan.velocity(in: webView).x * direction > 500) {
            showMachines?()
        }
    }

    @objc private func machineAction() -> Bool {
        guard visible else { return false }
        showMachines?()
        return true
    }

    func dismissPrompts() {
        picker.cancel()
        externalPrompt?.dismiss(animated: false)
        externalPrompt = nil
    }

    func confirmExternal(_ url: URL) {
        guard visible, let destination = MachineOrigin.of(url), destination != policy.origin,
            let presenter = webView?.window?.rootViewController,
            presenter.presentedViewController == nil
        else { return }
        let prompt = UIAlertController(
            title: "Open outside Elevenex?",
            message: destination.address,
            preferredStyle: .alert
        )
        prompt.addAction(UIAlertAction(title: "Cancel", style: .cancel))
        prompt.addAction(
            UIAlertAction(title: "Open link", style: .default) { [weak self, weak prompt] _ in
                guard let self, self.visible, let prompt, self.externalPrompt === prompt else { return }
                self.externalPrompt = nil
                UIApplication.shared.open(url, options: [:]) { [weak self] opened in
                    if !opened { self?.warning = "No app could open this link." }
                }
            })
        externalPrompt = prompt
        presenter.present(prompt, animated: !UIAccessibility.isReduceMotionEnabled)
    }

    func webView(
        _ view: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor @Sendable ([URL]?) -> Void
    ) {
        guard visible, view === webView, connection.phase == .ready, policy.permitsResponse(view.url),
            trustedMainFrame(frame), !parameters.allowsDirectories,
            let presenter = view.window?.rootViewController
        else {
            completionHandler(nil)
            return
        }
        picker.present(from: presenter, multiple: parameters.allowsMultipleSelection) { [weak self, weak view] urls in
            guard let self, let view, self.visible, view === self.webView,
                self.connection.phase == .ready, self.policy.permitsResponse(view.url), self.trustedMainFrame(frame)
            else {
                completionHandler(nil)
                return
            }
            completionHandler(urls)
        }
    }

    func webView(
        _ view: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
        decisionHandler: @escaping @MainActor @Sendable (WKPermissionDecision) -> Void
    ) {
        decisionHandler(.deny)
    }

    func webView(
        _ view: WKWebView, requestDeviceOrientationAndMotionPermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        decisionHandler: @escaping @MainActor @Sendable (WKPermissionDecision) -> Void
    ) {
        decisionHandler(.deny)
    }

    func webView(
        _ view: WKWebView, contextMenuConfigurationForElement elementInfo: WKContextMenuElementInfo,
        completionHandler: @escaping @MainActor @Sendable (UIContextMenuConfiguration?) -> Void
    ) {
        // Link previews and contextual Open actions must not bypass the policy.
        completionHandler(nil)
    }

    func webView(
        _ view: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        nil
    }
}
