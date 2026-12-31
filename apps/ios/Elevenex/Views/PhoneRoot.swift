import SwiftUI

struct PhoneRoot: View {
    @ObservedObject var model: PhoneModel
    @Environment(\.accessibilityReduceMotion) private var reduced

    var body: some View {
        ZStack {
            Theme.surface.ignoresSafeArea()
            if model.readFailed {
                ScrollView {
                    VStack(alignment: .leading, spacing: 24) {
                        Brand()
                        Text("Can’t open Machines").displayHeading()
                        Text("Unlock your device and try again. Your saved sign-ins haven’t been opened.")
                            .font(Theme.body).foregroundStyle(Theme.muted)
                        Button("Try again") { model.readDirectory() }.buttonStyle(MainAction())
                    }
                    .padding(24).frame(maxWidth: 520)
                }
            } else if let workspace = model.workspace, !model.showingMachines,
                let machine = model.directory.machines.first(where: { $0.id == workspace.machineID })
            {
                WorkspaceView(workspace: workspace, machine: machine)
                    .id(machine.id)
                    .transition(.opacity.combined(with: .offset(x: 24)))
            } else {
                MachinesView(model: model)
                    .transition(.opacity.combined(with: .offset(x: -16)))
            }
        }
        .animation(reduced ? nil : (model.showingMachines ? Theme.leave : Theme.enter), value: model.showingMachines)
        .tint(Theme.accent)
        .foregroundStyle(Theme.ink)
        .font(Theme.body)
    }
}

/// Hosted in a second, opaque UIWindow above every sheet, alert and web view.
struct PrivacyCover: View {
    @ObservedObject var model: PhoneModel

    var body: some View {
        ZStack {
            Theme.surface.ignoresSafeArea()
            if model.protection.active && model.protection.locked {
                ScrollView {
                    VStack(alignment: .leading, spacing: 24) {
                        Brand()
                        Image(systemName: "lock.shield").font(.largeTitle).foregroundStyle(Theme.accent)
                            .accessibilityHidden(true)
                        Text("Elevenex is locked").displayHeading()
                        if let message = model.authenticationMessage {
                            Text(message).font(Theme.body).foregroundStyle(Theme.muted)
                        }
                        Button("Unlock") { model.authenticate() }
                            .buttonStyle(MainAction())
                            .disabled(model.protection.challenge != nil)
                            .accessibilityIdentifier("privacy.unlock")
                    }
                    .padding(24).frame(maxWidth: 520).frame(maxWidth: .infinity)
                }
            } else {
                Brand()
            }
        }
        .foregroundStyle(Theme.ink)
        .tint(Theme.accent)
    }
}
