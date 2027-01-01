import UIKit
import UniformTypeIdentifiers

/// The only URLs handed to an HTML file input come from a visible Files
/// picker. Import mode gives us temporary copies, never the originals.
@MainActor
final class AttachmentPicker: NSObject, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate {
    typealias Reply = @MainActor @Sendable ([URL]?) -> Void

    private weak var panel: UIDocumentPickerViewController?
    private var reply: Reply?
    private var imports: Set<URL> = []
    var busy: Bool { reply != nil }

    func present(from presenter: UIViewController, multiple: Bool, reply: @escaping Reply) {
        guard self.reply == nil, presenter.presentedViewController == nil,
            presenter.viewIfLoaded?.window != nil
        else {
            reply(nil)
            return
        }
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.data], asCopy: true)
        picker.allowsMultipleSelection = multiple
        picker.delegate = self
        picker.presentationController?.delegate = self
        self.reply = reply
        panel = picker
        presenter.present(picker, animated: !UIAccessibility.isReduceMotionEnabled)
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard controller === panel else { return }
        guard urls.allSatisfy(\.isFileURL), !urls.isEmpty,
            controller.allowsMultipleSelection || urls.count == 1
        else {
            finish(nil)
            return
        }
        imports.formUnion(urls)
        finish(urls)
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        if controller === panel { finish(nil) }
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        if presentationController.presentedViewController === panel { finish(nil) }
    }

    func cancel() {
        let displayed = panel
        finish(nil)
        displayed?.dismiss(animated: false)
    }

    func close() {
        cancel()
        // Only clean copies in this app's own temp area. iOS owns the lifetime
        // of any other imported URL. Never delete an external provider's file.
        let temporary = URL.temporaryDirectory.resolvingSymlinksInPath().path + "/"
        for url in imports where url.resolvingSymlinksInPath().path.hasPrefix(temporary) {
            try? FileManager.default.removeItem(at: url)
        }
        imports.removeAll()
    }

    private func finish(_ urls: [URL]?) {
        let completion = reply
        reply = nil
        panel?.delegate = nil
        panel = nil
        completion?(urls)
    }
}
