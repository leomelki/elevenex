import SwiftUI

struct MachinesView: View {
    private enum Screen: Hashable {
        case loading, signIn, browser, pending, machines, account, review, signOut, opening
    }

    @ObservedObject var model: PhoneModel
    @Environment(\.accessibilityReduceMotion) private var reduced
    @AccessibilityFocusState private var headingFocused: Bool

    private var screen: Screen {
        guard let state = model.flow.state else { return .loading }
        switch model.flow.page {
        case .account: return .account
        case .review: return .review
        case .signOut: return .signOut
        case .machines:
            if model.opening != nil { return .opening }
            switch state.phase {
            case .signedOut: return model.flow.provider == nil ? .signIn : .browser
            case .signingIn: return .browser
            case .pending: return .pending
            case .online, .offline: return .machines
            }
        }
    }

    private var title: String {
        switch screen {
        case .account: "Account"
        case .review: "Review device"
        case .signOut: "Sign out?"
        case .browser: "Browser sign-in"
        case .pending: model.flow.state?.confirmed == true ? "Waiting for approval" : "Confirm this device"
        case .opening: model.opening?.name ?? "Opening"
        default: "Machines"
        }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                HStack(spacing: 8) {
                    Brand()
                    Spacer(minLength: 4)
                    switch screen {
                    case .signIn, .machines, .pending:
                        Button(action: model.account) {
                            Image(systemName: "person.crop.circle")
                                .font(.title2).frame(width: 48, height: 48).contentShape(Circle())
                        }
                        .accessibilityLabel("Account and privacy")
                        .accessibilityIdentifier("machines.account")
                    case .account, .review, .signOut:
                        Button(screen == .account ? "Done" : "Cancel", action: back)
                            .font(Theme.title).frame(minHeight: 48)
                    default:
                        EmptyView()
                    }
                }
                VStack(alignment: .leading, spacing: 20) {
                    Text(title).displayHeading()
                        .accessibilityFocused($headingFocused)
                        .fixedSize(horizontal: false, vertical: true)
                    if let message = model.flow.message {
                        HStack(spacing: 8) {
                            Text(message).font(Theme.note)
                            Spacer(minLength: 0)
                            Button(action: model.dismissMessage) {
                                Image(systemName: "xmark").frame(width: 44, height: 44)
                            }
                            .accessibilityLabel("Dismiss")
                        }
                        .padding(.leading, 12)
                        .background(Theme.accentSoft, in: RoundedRectangle(cornerRadius: 11))
                    }
                    content
                }
                .id(screen)
                .transition(reduced ? .identity : .opacity.combined(with: .offset(y: 8)))
                .task(id: screen) { headingFocused = true }
            }
            .padding(.horizontal, 20).padding(.top, 8).padding(.bottom, 32)
            .frame(maxWidth: 560).frame(maxWidth: .infinity)
            .privacySensitive()
        }
        .background(Theme.surface.ignoresSafeArea())
        .foregroundStyle(Theme.ink)
        .animation(reduced ? nil : Theme.enter, value: screen)
        .accessibilityAction(.escape, back)
    }

    @ViewBuilder private var content: some View {
        if model.flow.waiting == .signOut {
            WorkingLabel(text: "Signing out…")
        } else if let device = model.opening {
            WorkingLabel(text: "Opening a secure workspace…")
            Text(device.host == .server ? "Shared server" : "Shared desktop")
                .font(Theme.note).foregroundStyle(Theme.muted)
            Button("Cancel", action: model.showMachines).buttonStyle(MainAction())
        } else if let state = model.flow.state {
            switch model.flow.page {
            case .machines:
                if state.enrolled {
                    SharedMachines(model: model, state: state)
                } else {
                    EnrollmentView(model: model, state: state)
                }
            case .account:
                AccountView(model: model, state: state)
            case .review(let review):
                ReviewView(model: model, review: review)
            case .signOut:
                if let account = state.account { Text(account).font(Theme.title) }
                Text("This device will lose access to shared machines. You’ll need approval to join again.")
                if state.phase == .offline {
                    Text("You’re offline. Check for this device in Account on another approved device after signing out.")
                        .foregroundStyle(Theme.attention)
                }
                Button("Sign out", role: .destructive, action: model.signOut)
                    .font(Theme.title).frame(maxWidth: .infinity, minHeight: 48)
                    .foregroundStyle(Theme.danger).raisedSurface()
                    .accessibilityIdentifier("account.confirmSignOut")
            }
        } else {
            WorkingLabel(text: "Opening Connect…")
        }
    }

    private func back() {
        switch screen {
        case .review, .signOut: model.account()
        case .account, .opening: model.showMachines()
        default: break
        }
    }
}

private struct SharedMachines: View {
    @ObservedObject var model: PhoneModel
    let state: ConnectState
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let pending = state.devices.filter { !$0.local && $0.pending }.count
        HStack(spacing: 8) {
            if state.phase == .offline {
                Label("Connect is offline", systemImage: "wifi.slash").foregroundStyle(Theme.attention)
            } else {
                Label("Elevenex Connect", systemImage: "checkmark.shield").foregroundStyle(Theme.accent)
            }
            Spacer(minLength: 0)
            Button(action: model.refresh) {
                Image(systemName: "arrow.clockwise").frame(width: 44, height: 44).contentShape(Circle())
            }
            .accessibilityLabel("Refresh machines")
        }
        .font(Theme.title)
        if pending > 0 && state.phase == .online {
            Button(action: model.account) {
                Label(pending == 1 ? "Review a new device" : "Review \(pending) new devices", systemImage: "person.badge.plus")
                    .font(Theme.title).padding(12).frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
                    .background(Theme.accentSoft, in: RoundedRectangle(cornerRadius: 16))
            }
        }
        if state.machines.isEmpty {
            InfoLine(
                icon: "desktopcomputer", title: state.phase == .offline ? "Waiting for machines" : "No shared machines",
                detail: state.phase == .offline
                    ? "Check your internet connection and refresh."
                    : "On your desktop, sign in with the same provider. Choose “Add this computer” in Machines."
            )
            .padding(16).raisedSurface()
        } else {
            VStack(spacing: 12) {
                ForEach(state.machines) { machine in
                    row(machine)
                }
            }
            Text("Tap the machine on Desk or swipe down with two fingers to switch.")
                .font(Theme.note).foregroundStyle(Theme.muted)
        }
    }

    private func row(_ device: Device) -> some View {
        let online = state.canOpen(device)
        let server = device.host == .server
        return Button {
            model.open(device)
        } label: {
            HStack(spacing: 12) {
                if !typeSize.isAccessibilitySize {
                    Image(systemName: server ? "server.rack" : "desktopcomputer")
                        .font(.title3).foregroundStyle(online ? Theme.accent : Theme.muted)
                        .frame(width: 44, height: 44)
                        .background(online ? Theme.accentSoft : Theme.sunken, in: RoundedRectangle(cornerRadius: 11))
                        .accessibilityHidden(true)
                }
                VStack(alignment: .leading, spacing: 4) {
                    Text(device.name).font(Theme.title)
                    Label(
                        "\(server ? "Server" : "Desktop") · \(online ? "Online" : "Offline")",
                        systemImage: online ? "checkmark.circle.fill" : "circle"
                    )
                    .font(Theme.note).foregroundStyle(online ? Theme.accent : Theme.muted)
                }
                .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                if online {
                    Image(systemName: "chevron.forward").font(.footnote).foregroundStyle(Theme.muted)
                        .accessibilityHidden(true)
                }
            }
            .padding(16).contentShape(Rectangle()).raisedSurface()
        }
        .buttonStyle(.plain)
        .disabled(!online || model.flow.waiting != nil)
        .accessibilityHint(online ? "Open workspace" : "Refresh when this machine is back online")
    }
}

struct WorkingLabel: View {
    let text: String
    @Environment(\.accessibilityReduceMotion) private var reduced

    var body: some View {
        HStack(spacing: 12) {
            if !reduced { ProgressView().accessibilityHidden(true) }
            Text(text).font(Theme.title)
        }
    }
}
