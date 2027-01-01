import SwiftUI

struct AccountView: View {
    @ObservedObject var model: PhoneModel
    let state: ConnectState

    var body: some View {
        if let account = state.account {
            VStack(alignment: .leading, spacing: 4) {
                Text(account).font(Theme.title)
                if state.phase == .offline {
                    Label("Offline", systemImage: "wifi.slash").font(Theme.note).foregroundStyle(Theme.attention)
                }
            }
        }
        if state.enrolled {
            let pending = state.devices.filter { !$0.local && $0.pending }
            let members = state.devices.filter { $0.local || !$0.pending }
            if model.flow.waiting != nil { WorkingLabel(text: "Updating access…") }
            if !pending.isEmpty {
                group("Waiting for approval", devices: pending)
            }
            if !members.isEmpty { group("Devices", devices: members) }
            Button("Refresh devices", action: model.refresh)
                .font(Theme.title).frame(maxWidth: .infinity, minHeight: 44)
        }
        VStack(alignment: .leading, spacing: 8) {
            Toggle(
                "Lock Elevenex",
                isOn: Binding(get: { model.requiresUnlock }, set: { model.authenticate(setting: $0) })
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
            detail: "Elevenex covers your workspace whenever you leave the app."
        )
        if state.enrolled || state.phase == .pending {
            Button("Sign out", action: model.reviewSignOut)
                .font(Theme.title).foregroundStyle(Theme.danger).frame(maxWidth: .infinity, minHeight: 48)
                .accessibilityIdentifier("account.signOut")
        }
    }

    private func group(_ title: String, devices: [Device]) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(title).font(Theme.title).accessibilityAddTraits(.isHeader)
            ForEach(devices) { device in
                Button {
                    model.review(device)
                } label: {
                    HStack(spacing: 12) {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(device.name).font(Theme.title)
                            Text(detail(device)).font(Theme.note).foregroundStyle(Theme.muted)
                            if device.local { Text(device.code).font(Theme.note.monospaced()) }
                        }
                        .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 0)
                        if !device.local && state.phase == .online {
                            Image(systemName: "chevron.forward").foregroundStyle(Theme.accent).accessibilityHidden(true)
                        }
                    }
                    .padding(16).contentShape(Rectangle()).raisedSurface()
                }
                .buttonStyle(.plain)
                .disabled(device.local || state.phase != .online || model.flow.waiting != nil)
                .accessibilityHint(device.local ? "" : "Review device access")
            }
        }
    }

    private func detail(_ device: Device) -> String {
        if device.local { return "This device · Access only" }
        if device.pending { return "Review request" }
        guard let host = device.host else { return "Access only" }
        let role = host == .server ? "Server" : "Desktop"
        return role + (state.canOpen(device) ? " · Online" : " · Offline")
    }
}

struct ReviewView: View {
    @ObservedObject var model: PhoneModel
    let review: DeviceReview

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(review.device.name).font(Theme.title)
            if let account = review.account { Text(account).font(Theme.note).foregroundStyle(Theme.muted) }
        }
        ComparisonCode(label: review.device.pending ? "Device approval code" : "Device code", code: review.device.code)
        if review.device.pending {
            Text("Compare every group on the requesting device. A name alone can’t identify it.")
            InfoLine(
                icon: "exclamationmark.shield", title: "Full access",
                detail: "Approving lets this device control shared machines, run commands and approve other devices."
            )
            Button("Codes match · Approve device") { model.decide(.approve, review: review) }
                .buttonStyle(MainAction()).accessibilityIdentifier("account.approve")
        } else {
            Text("Revoking removes this device from the account. It will need to join again to use shared machines.")
        }
        Button(role: .destructive) {
            model.decide(.revoke, review: review)
        } label: {
            Text(review.device.pending ? "Reject request" : "Revoke access")
                .font(Theme.title).foregroundStyle(Theme.danger)
                .frame(maxWidth: .infinity, minHeight: 48).contentShape(Rectangle())
        }
        .accessibilityIdentifier("account.revoke")
    }
}
