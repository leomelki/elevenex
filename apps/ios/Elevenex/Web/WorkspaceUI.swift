import UIKit
import WebKit

extension Workspace: WKUIDelegate, UIGestureRecognizerDelegate {
    func trustedMainFrame(_ frame: WKFrameInfo) -> Bool {
        guard frame.isMainFrame else { return false }
        let source = frame.securityOrigin
        return source.protocol == "http" && source.host == "127.0.0.1" && source.port == Int(policy.port)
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
        exports.cancel()
        picker.cancel()
    }

    func webView(
        _ view: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor @Sendable ([URL]?) -> Void
    ) {
        guard visible, !exports.busy, view === webView, connection.phase == .ready, policy.permitsResponse(view.url),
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
