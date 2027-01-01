import Combine
import Foundation
import LocalAuthentication

@MainActor
final class PhoneModel: ObservableObject {
    @Published private(set) var flow = ConnectFlow()
    @Published private(set) var protection = ProtectionState(requiresUnlock: true)
    @Published private(set) var requiresUnlock = false
    @Published private(set) var workspace: Workspace?
    @Published private(set) var opening: Device?
    @Published private(set) var readFailed = false
    @Published private(set) var authenticationMessage: String?

    private let file: DirectoryFile
    private let client: any ConnectClient
    private let openBrowser: (URL) async -> Bool
    private var context: LAContext?
    private var generation: UUID?
    private var closingID: String?
    private var deadline: Task<Void, Never>?
    private var disconnected = false
    var setCover: ((Bool) -> Void)?
    var showingMachines: Bool { workspace == nil }
    private var available: Bool { generation != nil && !protection.covered && !readFailed && !disconnected }

    init(file: DirectoryFile, client: any ConnectClient, openBrowser: @escaping (URL) async -> Bool) {
        self.file = file
        self.client = client
        self.openBrowser = openBrowser
        readDirectory()
    }

    func readDirectory() {
        guard generation == nil, !disconnected else { return }
        let active = protection.active
        do {
            requiresUnlock = try file.requiresUnlock()
            readFailed = false
            protection = ProtectionState(requiresUnlock: requiresUnlock)
        } catch {
            // Only the retry surface is accessible if the lock setting is unknown.
            readFailed = true
            protection = ProtectionState(requiresUnlock: false)
        }
        if active { becameActive() }
    }

    func becameActive() {
        guard !disconnected else { return }
        protection.becameActive()
        refreshVisibility()
    }

    func resign() {
        protection.resigned()
        setCover?(true)
        workspace?.setVisible(false)
    }

    func background() {
        resign()
        protection.enteredBackground(requiresUnlock: requiresUnlock && !readFailed)
        context?.invalidate()
        context = nil
        workspace?.picker.cancel()
        workspace?.exports.interrupt(locked: protection.locked)
        if case .review = flow.page { flow.account() }
        if flow.page == .signOut { flow.home() }
    }

    func disconnect() {
        disconnected = true
        background()
        stop()
        setCover = nil
    }

    private func stop() {
        generation = nil
        closingID = nil
        cancelDeadline()
        closeWorkspace()
        client.close()
        flow = ConnectFlow()
    }

    private func fail() {
        stop()
        readFailed = true
        // A vault failure can arrive while locked. Expose only Retry. Reading
        // the lock setting again must precede any new runtime or account data.
        if protection.locked {
            let active = protection.active
            protection = ProtectionState(requiresUnlock: false)
            if active { protection.becameActive() }
            setCover?(protection.covered)
        }
    }

    private func refreshVisibility() {
        guard !disconnected else { return }
        if !protection.covered && !readFailed {
            if generation == nil {
                do { try file.prepare() } catch {
                    fail()
                    setCover?(false)
                    return
                }
                let session = UUID()
                generation = session
                setDeadline()
                client.start { [weak self] event in
                    guard let self, self.generation == session else { return }
                    self.receive(event)
                }
            } else if flow.state != nil {
                send(.refresh)
            }
        }
        workspace?.setVisible(available)
        setCover?(protection.covered)
    }

    /// Enabling, disabling and unlocking all require a new device-owner check.
    func authenticate(setting: Bool? = nil) {
        guard !readFailed, !disconnected, protection.locked == (setting == nil),
            let request = protection.beginAuthentication()
        else { return }
        let check = LAContext()
        authenticationMessage = nil
        guard check.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) else {
            _ = protection.finish(request, authenticated: false)
            authenticationMessage = "Set a device passcode in Settings, then try again."
            return
        }
        context = check
        let reason = setting == nil ? "Unlock Elevenex." : "Change the lock for Elevenex."
        Task { [weak self] in
            let success = (try? await check.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)) == true
            guard let self, self.context === check, !self.disconnected else { return }
            self.context = nil
            guard self.protection.finish(request, authenticated: success) else {
                self.authenticationMessage = "Authentication didn’t finish. Try again."
                return
            }
            if let setting {
                do {
                    try self.file.save(requiresUnlock: setting)
                    self.requiresUnlock = setting
                } catch {
                    self.authenticationMessage = "Couldn’t save the lock setting. Try again."
                }
            }
            self.refreshVisibility()
        }
    }

    func signIn(_ provider: Provider, name: String) {
        guard available else { return }
        send(flow.signIn(provider, name: name))
    }

    func browse(code: String) {
        guard available, let url = flow.takeBrowserURL(code: code) else { return }
        let session = generation
        Task { [weak self] in
            guard let self, self.available, self.generation == session, self.flow.browserOpened,
                self.flow.state?.code == code, self.flow.state?.phase == .signingIn
            else { return }
            let opened = await self.openBrowser(url)
            if !opened, self.generation == session, self.flow.state?.code == code, self.flow.browserOpened {
                self.flow.message = "Couldn’t open the browser. Cancel and try signing in again."
            }
        }
    }

    func confirm(code: String) {
        guard available else { return }
        send(flow.confirm(code))
    }

    func account() {
        guard available, opening == nil, workspace == nil else { return }
        flow.account()
    }

    func review(_ device: Device) {
        guard available else { return }
        flow.review(device)
    }

    func decide(_ decision: ConnectFlow.Decision, review: DeviceReview) {
        guard available else { return }
        send(flow.decide(decision, review: review))
    }

    func reviewSignOut() {
        guard available else { return }
        flow.reviewSignOut()
    }

    func signOut() {
        guard available, let command = flow.signOut() else { return }
        closeWorkspace()
        send(command)
    }

    func refresh() {
        guard available, flow.state != nil else { return }
        flow.message = nil
        send(.refresh)
    }

    func dismissMessage() { flow.message = nil }

    func open(_ device: Device) {
        guard available, flow.page == .machines, flow.waiting == nil,
            flow.state?.canOpen(device) == true, opening == nil, workspace == nil
        else { return }
        flow.message = nil
        opening = device
        send(.open(id: device.id, exports: true))
    }

    func showMachines() {
        let cancelledOpen = opening != nil
        let hadSession = cancelledOpen || workspace != nil
        if let workspace { closingID = workspace.machineID }
        closeWorkspace()
        flow.home()
        if hadSession { send(.disconnect) }
        if cancelledOpen && generation != nil {
            // Workspace events have a device ID but no request ID. Retire a
            // cancelled dial before the same machine can be selected again.
            stop()
            refreshVisibility()
        }
    }

    private func closeWorkspace() {
        if opening != nil { cancelDeadline() }
        opening = nil
        workspace?.close()
        workspace = nil
    }

    private func reopen(_ current: Workspace) {
        guard available, workspace === current else { return }
        let device = flow.state?.machines.first { $0.id == current.machineID }
        showMachines()
        guard available, let device, flow.state?.canOpen(device) == true else {
            flow.message = "This machine is offline. Refresh when it’s available again."
            return
        }
        open(device)
    }

    private func send(_ command: ConnectCommand?) {
        guard let command, generation != nil else { return }
        guard client.send(command) else {
            fail()
            return
        }
        if command != .refresh && command != .disconnect { setDeadline() }
    }

    private func setDeadline() {
        cancelDeadline()
        deadline = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(45)) } catch { return }
            guard let self else { return }
            if self.opening != nil {
                self.showMachines()
                self.flow.message = "This machine didn’t respond. Check sharing and try again."
            } else if self.flow.state == nil || self.flow.waiting != nil {
                // A missing result is ambiguous. Never replay a mutation.
                self.fail()
            }
        }
    }

    private func cancelDeadline() {
        deadline?.cancel()
        deadline = nil
    }

    private func receive(_ event: ConnectEvent?) {
        switch event {
        case .state(let state):
            let changedAccount = flow.state?.account != state.account
            let previous = flow.state
            flow.update(state)
            if opening == nil && flow.waiting == nil { cancelDeadline() }
            if let id = opening?.id ?? workspace?.machineID {
                let selected = opening ?? previous?.machines.first { $0.id == id }
                if changedAccount || selected.map(state.canOpen) != true
                    || (opening != nil && state.error != nil)
                {
                    showMachines()
                    flow.message = "Connection ended. Check your account and machine sharing."
                }
            }
        case .browser(let url):
            flow.offer(url)
        case .export(let event):
            workspace?.exports.receive(event)
        case .workspace(let launch):
            guard let target = opening, target.id == launch.id, target.name == launch.name, workspace == nil,
                flow.state?.canOpen(target) == true
            else {
                workspace?.exports.cancel()
                return
            }
            cancelDeadline()
            closingID = nil
            opening = nil
            let next = Workspace(launch: launch)
            let session = generation
            next.sendExport = { [weak self, weak next] command in
                guard let self, let next, self.workspace === next,
                    self.generation == session, session != nil else { return false }
                return self.client.send(command)
            }
            next.showMachines = { [weak self, weak next] in
                guard let self, let next, self.workspace === next else { return }
                self.showMachines()
            }
            next.reopen = { [weak self, weak next] in
                guard let self, let next else { return }
                self.reopen(next)
            }
            workspace = next
            next.start()
            next.setVisible(available)
        case .closed(let id, let failed):
            // A normal close from disconnect can arrive while a replacement
            // for that same device is still being opened.
            if closingID == id && !failed {
                closingID = nil
                return
            }
            guard id == opening?.id || id == workspace?.machineID else { return }
            closeWorkspace()
            flow.message = failed ? "Connection lost. Check sharing and open the machine again." : "Workspace closed."
        case .store, nil:
            // Store events must have been acknowledged inside the native binding.
            fail()
        }
    }
}
