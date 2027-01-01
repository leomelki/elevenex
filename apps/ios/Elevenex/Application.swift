import SwiftUI
import UIKit

@main
@MainActor
final class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(
        _ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        _ = ExportCopy.startup
        return true
    }

    func application(
        _ application: UIApplication,
        configurationForConnecting session: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: "Elevenex", sessionRole: session.role)
        configuration.delegateClass = PhoneScene.self
        return configuration
    }
}

@MainActor
final class PhoneScene: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private var cover: UIWindow?
    private var model: PhoneModel?
    private let machinesAction = "app.elevenex.phone.machines"

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let folder = URL.applicationSupportDirectory.appending(path: "Machines", directoryHint: .isDirectory)
        let file = DirectoryFile(folder: folder)
        let client = MobileClient(profile: file.profile, vault: KeychainVault(service: "app.elevenex.phone.connect"))
        let model = PhoneModel(file: file, client: client) { url in
            await UIApplication.shared.open(url, options: [:])
        }
        let main = UIWindow(windowScene: scene)
        let shield = UIWindow(windowScene: scene)
        self.model = model
        window = main
        cover = shield

        main.rootViewController = PhoneController(model: model)
        shield.rootViewController = UIHostingController(rootView: PrivacyCover(model: model))
        shield.backgroundColor = UIColor(named: "Surface") ?? .systemBackground
        shield.windowLevel = UIWindow.Level(rawValue: UIWindow.Level.alert.rawValue + 1)
        model.setCover = { [weak self] covered in self?.setCovered(covered) }
        main.isHidden = false
        setCovered(true)
    }

    private func setCovered(_ covered: Bool) {
        guard let window, let cover else { return }
        window.isUserInteractionEnabled = !covered
        window.accessibilityElementsHidden = covered
        if covered {
            window.endEditing(true)
            cover.makeKeyAndVisible()
            cover.layoutIfNeeded()
        } else {
            cover.isHidden = true
            window.makeKeyAndVisible()
        }
    }

    func sceneWillResignActive(_ scene: UIScene) { model?.resign() }
    func sceneDidEnterBackground(_ scene: UIScene) { model?.background() }
    func sceneDidBecomeActive(_ scene: UIScene) { model?.becameActive() }

    func sceneDidDisconnect(_ scene: UIScene) {
        model?.disconnect()
        model = nil
        cover?.isHidden = true
        cover = nil
        window = nil
    }

    func windowScene(
        _ windowScene: UIWindowScene, performActionFor shortcutItem: UIApplicationShortcutItem,
        completionHandler: @escaping (Bool) -> Void
    ) {
        let handled = shortcutItem.type == machinesAction && model != nil
        if handled { model?.showMachines() }
        completionHandler(handled)
    }
}

@MainActor
private final class PhoneController: UIHostingController<PhoneRoot> {
    init(model: PhoneModel) {
        super.init(rootView: PhoneRoot(model: model))
    }

    @available(*, unavailable)
    required dynamic init?(coder: NSCoder) { fatalError("The scene creates its own root view.") }

    override var keyCommands: [UIKeyCommand]? {
        guard !rootView.model.showingMachines, !rootView.model.protection.covered,
            presentedViewController == nil
        else { return super.keyCommands }
        let machines = UIKeyCommand(input: "m", modifierFlags: [.command, .shift], action: #selector(openMachines))
        machines.discoverabilityTitle = "Show machines"
        let back = UIKeyCommand(input: "[", modifierFlags: .command, action: #selector(goBack))
        back.discoverabilityTitle = "Back"
        return (super.keyCommands ?? []) + [machines, back]
    }

    @objc private func openMachines() { rootView.model.showMachines() }
    @objc private func goBack() { rootView.model.workspace?.back() }

    override func accessibilityPerformEscape() -> Bool {
        guard !rootView.model.showingMachines, !rootView.model.protection.covered,
            presentedViewController == nil
        else { return super.accessibilityPerformEscape() }
        goBack()
        return true
    }
}
