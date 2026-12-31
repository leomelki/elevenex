import Combine
import Foundation
import LocalAuthentication

@MainActor
final class PhoneModel: ObservableObject {
    @Published private(set) var directory = MachineDirectory()
    @Published private(set) var protection = ProtectionState(requiresUnlock: true)
    @Published private(set) var workspace: Workspace?
    @Published private(set) var showingMachines = true
    @Published private(set) var clearing: UUID?
    @Published private(set) var readFailed = false
    @Published private(set) var authenticationMessage: String?
    @Published var message: String?

    private let file: DirectoryFile
    private var context: LAContext?
    private var pendingResume = true
    private var disconnected = false
    var setCover: ((Bool) -> Void)?

    init(file: DirectoryFile, openMachines: Bool = false) {
        self.file = file
        pendingResume = !openMachines
        readDirectory()
    }

    func readDirectory() {
        let active = protection.active
        do {
            directory = try file.read()
            readFailed = false
            protection = ProtectionState(requiresUnlock: directory.requiresUnlock)
        } catch {
            // Don't open any profile with an unknown protection setting.
            readFailed = true
            protection = ProtectionState(requiresUnlock: false)
        }
        if active { becameActive() }
    }

    func becameActive() {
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
        protection.enteredBackground(requiresUnlock: directory.requiresUnlock)
        context?.invalidate()
        context = nil
        workspace?.dismissPrompts()
    }

    func disconnect() {
        disconnected = true
        background()
        workspace?.close()
        workspace = nil
        setCover = nil
    }

    private func refreshVisibility() {
        guard !disconnected else { return }
        if !protection.covered && !readFailed {
            if pendingResume {
                pendingResume = false
                if let machine = directory.resumable { open(machine) }
            } else if showingMachines {
                // A Home Screen shortcut can arrive before the first unlock.
                // Record the return to Machines only after protection lifts.
                remember(nil)
            }
        }
        workspace?.setVisible(!showingMachines && !protection.covered)
        setCover?(protection.covered)
    }

    /// Enabling, disabling and unlocking all require a new device-owner check.
    func authenticate(setting: Bool? = nil) {
        guard !readFailed, !disconnected, clearing == nil,
            protection.locked == (setting == nil),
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
                var next = self.directory
                next.requiresUnlock = setting
                do { try self.commit(next) } catch {
                    self.authenticationMessage = "Couldn’t save the lock setting. Try again."
                }
            }
            self.refreshVisibility()
        }
    }

    func save(address: String, name: String, editing machine: Machine?) throws {
        guard !readFailed, !protection.covered, clearing == nil else { throw MachineDirectory.Invalid.missing }
        var next = directory
        if let machine {
            try next.rename(machine.id, to: name)
            try commit(next)
        } else {
            let newMachine = try next.add(origin: MachineOrigin(address), name: name)
            try commit(next)
            open(newMachine)
        }
    }

    func open(_ machine: Machine, reload: Bool = false) {
        guard !disconnected, !readFailed, !protection.covered, clearing == nil,
            directory.machines.contains(machine)
        else { return }
        pendingResume = false
        if reload || workspace?.machineID != machine.id {
            remember(nil)
            workspace?.close()
            let next = Workspace(machine: machine)
            next.showMachines = { [weak self, weak next] in
                guard let self, let next, self.workspace === next else { return }
                self.showMachines()
            }
            next.didOpen = { [weak self, weak next] in
                guard let self, let next, self.workspace === next, !self.showingMachines,
                    !self.protection.covered
                else { return }
                self.remember(next.machineID)
            }
            workspace = next
            next.start()
        } else if workspace?.connection.phase == .ready {
            remember(machine.id)
        }
        showingMachines = false
        workspace?.setVisible(true)
        if let workspace, case .failed = workspace.connection.phase { workspace.retry() }
    }

    func showMachines() {
        pendingResume = false
        workspace?.setVisible(false)
        workspace?.dismissPrompts()
        showingMachines = true
        if !readFailed && !protection.covered { remember(nil) }
    }

    func clear(_ machine: Machine, removing: Bool) async {
        guard showingMachines, !protection.covered, clearing == nil, !readFailed,
            directory.machines.contains(machine)
        else { return }
        clearing = machine.id
        defer { clearing = nil }
        if workspace?.machineID == machine.id {
            workspace?.close()
            workspace = nil
        }
        do {
            // Never forget the profile identifier before WebKit confirms deletion.
            try await WebsiteProfile.erase(machine.id)
            guard !disconnected else { return }
            var next = directory
            if next.resumeID == machine.id { try next.remember(nil) }
            if removing { next.remove(machine.id) }
            try commit(next)
            message = removing ? "Machine removed from this device." : "Local data cleared. Pair again to reconnect."
        } catch {
            message = "Couldn’t finish clearing this machine. Close Elevenex and try again."
        }
    }

    private func remember(_ id: UUID?) {
        guard id != directory.resumeID else { return }
        var next = directory
        do {
            try next.remember(id)
            try commit(next)
        } catch {
            message = "Couldn’t save your place for next time."
        }
    }

    private func commit(_ next: MachineDirectory) throws {
        try file.save(next)
        directory = next
    }
}
