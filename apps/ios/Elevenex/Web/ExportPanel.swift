import SwiftUI
import UIKit

@MainActor
final class ExportPanel: NSObject, ExportPresenter, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate {
    private let machine: String
    private let root: () -> UIViewController?
    private var reviewController: UIViewController?
    private var picker: UIDocumentPickerViewController?
    private var decline: (() -> Void)?
    private var reply: ((ExportOutcome?) -> Void)?
    private var source: URL?

    init(machine: String, root: @escaping () -> UIViewController?) {
        self.machine = machine
        self.root = root
    }

    var isPicking: Bool { picker != nil && reply != nil }

    private var presenter: UIViewController? {
        guard let controller = root(), controller.presentedViewController == nil,
            controller.viewIfLoaded?.window?.isKeyWindow == true, !controller.isBeingDismissed
        else { return nil }
        return controller
    }

    func review(_ proposal: ExportProposal, decide: @escaping (Bool) -> Void) -> Bool {
        guard reviewController == nil, picker == nil, let presenter else { return false }
        let view = ExportReview(machine: machine, proposal: proposal, decide: decide)
        let controller = UIHostingController(rootView: view)
        controller.modalPresentationStyle = .pageSheet
        controller.presentationController?.delegate = self
        reviewController = controller
        decline = { decide(false) }
        presenter.view.endEditing(true)
        presenter.present(controller, animated: !UIAccessibility.isReduceMotionEnabled)
        return controller.presentingViewController != nil
    }

    func pick(_ file: URL, reply: @escaping (ExportOutcome?) -> Void) {
        guard let controller = reviewController, !controller.isBeingDismissed,
            controller.presentingViewController != nil else { return reply(nil) }
        controller.presentationController?.delegate = nil
        decline = nil
        self.reply = reply
        controller.dismiss(animated: !UIAccessibility.isReduceMotionEnabled) { [weak self, weak controller] in
            guard let self, let controller, self.reviewController === controller else { return }
            self.reviewController = nil
            guard let presenter = self.presenter else { return self.complete(.failed) }
            let panel = UIDocumentPickerViewController(forExporting: [file], asCopy: true)
            panel.shouldShowFileExtensions = true
            panel.delegate = self
            panel.presentationController?.delegate = self
            self.source = file
            self.picker = panel
            presenter.present(panel, animated: !UIAccessibility.isReduceMotionEnabled)
            if panel.presentingViewController == nil { self.complete(.failed) }
        }
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard controller === picker, let source else { return }
        complete(.receipt(for: urls, copying: source))
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        if controller === picker { complete(nil) }
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        let dismissed = presentationController.presentedViewController
        if dismissed === picker { complete(nil) }
        if dismissed === reviewController { decline?() }
    }

    private func complete(_ outcome: ExportOutcome?) {
        let callback = reply
        reply = nil
        callback?(outcome)
    }

    func dismiss() {
        let controller: UIViewController? = picker ?? reviewController
        picker?.delegate = nil
        controller?.presentationController?.delegate = nil
        decline = nil
        reply = nil
        source = nil
        picker = nil
        reviewController = nil
        guard let controller else { return }
        controller.viewIfLoaded?.isUserInteractionEnabled = false
        // A revocation can race the entry animation or a swipe that the
        // person subsequently abandons. Retire only that exact controller.
        if let transition = controller.transitionCoordinator,
            transition.animate(alongsideTransition: nil, completion: { [weak controller] _ in
                if let controller, controller.presentingViewController != nil {
                    controller.dismiss(animated: false)
                }
            }) {
            return
        }
        if !controller.isBeingDismissed { controller.dismiss(animated: false) }
    }
}
