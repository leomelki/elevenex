import SwiftUI

struct MachinesView: View {
    private enum Sheet: Identifiable {
        case add
        case rename(Machine)
        case privacy
        var id: String {
            switch self {
            case .add: "add"
            case .rename(let machine): machine.id.uuidString
            case .privacy: "privacy"
            }
        }
    }

    private struct Confirmation: Identifiable {
        enum Action: String {
            case reload = "Reload workspace"
            case clear = "Clear local data"
            case remove = "Remove machine"
        }

        let machine: Machine
        let action: Action
        var id: UUID { machine.id }

        var detail: String {
            switch action {
            case .reload: "This reloads the machine without clearing sign-in data. Unsaved changes may be lost."
            case .clear:
                "This deletes local sign-in and website data, including drafts. The address stays. Pair again to reconnect."
            case .remove:
                "This deletes the address, sign-in and website data from this device. Nothing on the computer is deleted."
            }
        }
    }

    @ObservedObject var model: PhoneModel
    @State private var sheet: Sheet?
    @State private var confirmation: Confirmation?
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduced

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                HStack(spacing: 8) {
                    Brand()
                    Spacer(minLength: 4)
                    Button {
                        sheet = .privacy
                    } label: {
                        Image(systemName: model.directory.requiresUnlock ? "lock.shield" : "shield")
                            .font(.title3).foregroundStyle(Theme.accent)
                            .frame(width: 48, height: 48)
                            .contentShape(Circle())
                    }
                    .accessibilityLabel("Privacy and device lock")
                    .accessibilityIdentifier("machines.privacy")
                }
                if let message = model.message {
                    HStack(spacing: 8) {
                        Text(message).font(Theme.note)
                        Spacer(minLength: 0)
                        Button {
                            model.message = nil
                        } label: {
                            Image(systemName: "xmark").frame(width: 44, height: 44)
                        }
                        .accessibilityLabel("Dismiss")
                    }
                    .padding(.leading, 12)
                    .background(Theme.accentSoft, in: RoundedRectangle(cornerRadius: 11))
                }
                if model.directory.machines.isEmpty {
                    MachineForm(model: model)
                } else {
                    savedMachines
                }
            }
            .padding(.horizontal, 16).padding(.top, 8).padding(.bottom, 32)
            .frame(maxWidth: 560)
            .frame(maxWidth: .infinity)
        }
        .disabled(model.clearing != nil)
        .scrollDismissesKeyboard(.interactively)
        .background(Theme.surface.ignoresSafeArea())
        .foregroundStyle(Theme.ink)
        .sheet(item: $sheet) { destination in
            NavigationStack {
                ScrollView {
                    Group {
                        switch destination {
                        case .add:
                            MachineForm(model: model) { sheet = nil }
                        case .rename(let machine):
                            MachineForm(model: model, editing: machine) { sheet = nil }
                        case .privacy:
                            PrivacySettings(model: model)
                        }
                    }
                    .padding(16).frame(maxWidth: 560).frame(maxWidth: .infinity)
                }
                .background(Theme.surface.ignoresSafeArea())
                .scrollDismissesKeyboard(.interactively)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button(destination.id == "privacy" ? "Done" : "Cancel") { sheet = nil }
                    }
                }
                .toolbarBackground(Theme.surface, for: .navigationBar)
                .navigationBarTitleDisplayMode(.inline)
            }
            .tint(Theme.accent)
        }
        .alert(item: $confirmation) { request in
            let action = request.action.rawValue
            return Alert(
                title: Text("\(action)?"),
                message: Text("\(request.machine.origin.address)\n\n\(request.detail)"),
                primaryButton: .destructive(Text(action)) {
                    if request.action == .reload {
                        model.open(request.machine, reload: true)
                    } else {
                        Task { await model.clear(request.machine, removing: request.action == .remove) }
                    }
                },
                secondaryButton: .cancel()
            )
        }
    }

    private var savedMachines: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("Machines").displayHeading()
            VStack(spacing: 0) {
                ForEach(model.directory.machines) { machine in
                    if machine.id != model.directory.machines.first?.id {
                        Rectangle().fill(Theme.line).frame(height: 1).padding(.leading, 16)
                    }
                    row(machine)
                }
            }
            .raisedSurface().privacySensitive()
            .animation(reduced ? nil : Theme.enter, value: model.directory.machines)
            Button {
                sheet = .add
            } label: {
                Label("Add machine", systemImage: "plus")
            }
            .buttonStyle(MainAction())
            .accessibilityIdentifier("machines.add")
            Text("To return here, tap the machine on Desk or swipe down with two fingers.")
                .font(Theme.note).foregroundStyle(Theme.muted)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func row(_ machine: Machine) -> some View {
        let current = machine.id == model.workspace?.machineID
        let clearing = machine.id == model.clearing
        return HStack(spacing: 0) {
            Button {
                model.open(machine)
            } label: {
                HStack(alignment: .center, spacing: 12) {
                    if !typeSize.isAccessibilitySize {
                        Image(systemName: "desktopcomputer")
                            .font(.body).foregroundStyle(current ? Theme.accent : Theme.muted)
                            .frame(width: 36, height: 36)
                            .background(
                                current ? Theme.accentSoft : Theme.sunken, in: RoundedRectangle(cornerRadius: 11)
                            )
                            .accessibilityHidden(true)
                    }
                    VStack(alignment: .leading, spacing: 4) {
                        Text(machine.title).font(Theme.title)
                        if !machine.name.isEmpty {
                            Text(machine.origin.authority).font(Theme.address).foregroundStyle(Theme.muted)
                        }
                        if clearing {
                            Text("Clearing…").font(Theme.label).foregroundStyle(Theme.muted)
                        } else if current, let workspace = model.workspace {
                            CurrentMachineStatus(workspace: workspace)
                        }
                    }
                    .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                }
                .padding(.vertical, 16).padding(.leading, 12)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint("Open this machine")
            Menu {
                Button("Rename", systemImage: "pencil") { sheet = .rename(machine) }
                if current {
                    Button("Reload workspace", systemImage: "arrow.clockwise") {
                        confirmation = Confirmation(machine: machine, action: .reload)
                    }
                }
                Button("Clear local data", systemImage: "eraser", role: .destructive) {
                    confirmation = Confirmation(machine: machine, action: .clear)
                }
                Button("Remove machine", systemImage: "trash", role: .destructive) {
                    confirmation = Confirmation(machine: machine, action: .remove)
                }
            } label: {
                Image(systemName: "ellipsis").foregroundStyle(Theme.muted)
                    .frame(width: 48, height: 48).contentShape(Rectangle())
            }
            .accessibilityLabel("Manage \(machine.title)")
        }
    }
}

private struct CurrentMachineStatus: View {
    @ObservedObject var workspace: Workspace

    var body: some View {
        Group {
            switch workspace.connection.phase {
            case .preparing, .loading:
                Label("Connecting…", systemImage: "ellipsis.circle").foregroundStyle(Theme.muted)
            case .ready where workspace.connection.offline:
                Label("Offline", systemImage: "wifi.slash").foregroundStyle(Theme.attention)
            case .ready:
                Label("Return to workspace", systemImage: "arrow.uturn.left").foregroundStyle(Theme.accent)
            case .failed(let issue):
                Label("Try again", systemImage: "arrow.clockwise")
                    .foregroundStyle(issue == .certificate ? Theme.danger : Theme.attention)
            }
        }
        .font(Theme.label)
    }
}

private struct PrivacySettings: View {
    @ObservedObject var model: PhoneModel

    var body: some View {
        VStack(alignment: .leading, spacing: 24) {
            Text("Privacy").displayHeading()
            VStack(alignment: .leading, spacing: 8) {
                Toggle(
                    "Lock Elevenex",
                    isOn: Binding(
                        get: { model.directory.requiresUnlock },
                        set: { model.authenticate(setting: $0) }
                    )
                )
                .font(Theme.title)
                .disabled(model.protection.challenge != nil)
                .accessibilityIdentifier("privacy.lock")
                Text("Use Face ID, Touch ID or your passcode each time you reopen the app.")
                    .font(Theme.note).foregroundStyle(Theme.muted)
                if let problem = model.authenticationMessage {
                    Text(problem).font(Theme.note).foregroundStyle(Theme.danger)
                }
            }
            .padding(16).raisedSurface()
            InfoLine(
                icon: "rectangle.on.rectangle", title: "Hidden in the app switcher",
                detail: "Your workspace stays covered whenever you leave Elevenex."
            )
            InfoLine(
                icon: "eraser", title: "Clear a machine’s data",
                detail:
                    "Open the menu beside a machine to clear its sign-in and website data. You can also remove its saved address."
            )
            InfoLine(
                icon: "hand.tap", title: "If a page stops responding",
                detail: "Press and hold the Elevenex icon on the Home Screen, then choose Machines."
            )
        }
        .foregroundStyle(Theme.ink)
    }
}
