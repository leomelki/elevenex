import SwiftUI

struct WorkspaceView: View {
    @ObservedObject var workspace: Workspace
    let machine: Machine
    @Environment(\.accessibilityReduceMotion) private var reduced

    var body: some View {
        let connection = workspace.connection
        let live = connection.phase == .ready || (connection.phase == .loading && connection.hasPage)
        ZStack {
            VStack(spacing: 0) {
                if connection.offline && live {
                    HStack(spacing: 8) {
                        Label("Offline", systemImage: "wifi.slash")
                            .foregroundStyle(Theme.attention)
                        Spacer(minLength: 0)
                        Button("Machines") { workspace.showMachines?() }
                            .frame(minHeight: 44)
                    }
                    .font(Theme.label).padding(.horizontal, 16)
                }
                WebSurface(workspace: workspace)
                    .ignoresSafeArea(.keyboard, edges: .bottom)
            }
            .opacity(live ? 1 : 0)
            .allowsHitTesting(live)
            .accessibilityHidden(!live)

            if !live {
                ScrollView {
                    VStack(alignment: .leading, spacing: 24) {
                        Brand()
                        VStack(alignment: .leading, spacing: 8) {
                            Text(machine.title).font(Theme.title)
                            Text(machine.origin.address).font(Theme.address)
                                .foregroundStyle(Theme.muted)
                        }
                        .privacySensitive()
                        if case .failed(let issue) = connection.phase {
                            let explanation = issue.explanation
                            VStack(alignment: .leading, spacing: 12) {
                                Image(systemName: explanation.symbol).font(.title2)
                                    .foregroundStyle(issue == .certificate ? Theme.danger : Theme.attention)
                                    .accessibilityHidden(true)
                                Text(explanation.title).displayHeading()
                                Text(explanation.detail).font(Theme.body).foregroundStyle(Theme.muted)
                            }
                            Button("Try again") { workspace.retry() }
                                .buttonStyle(MainAction()).accessibilityIdentifier("workspace.retry")
                        } else {
                            HStack(spacing: 12) {
                                if !reduced { ProgressView().accessibilityHidden(true) }
                                Text("Connecting…").font(Theme.title)
                            }
                        }
                        Button("Choose machine") { workspace.showMachines?() }
                            .font(Theme.title).frame(maxWidth: .infinity, minHeight: 48)
                            .accessibilityIdentifier("workspace.machines")
                    }
                    .foregroundStyle(Theme.ink)
                    .padding(.horizontal, 24).padding(.vertical, 32)
                    .frame(maxWidth: 520).frame(maxWidth: .infinity)
                }
                .transition(.opacity)
            }
        }
        .background(Theme.surface.ignoresSafeArea())
        .animation(reduced ? nil : .easeOut(duration: 0.14), value: live)
        .alert(
            "Elevenex",
            isPresented: Binding(
                get: { workspace.warning != nil }, set: { if !$0 { workspace.warning = nil } }
            )
        ) {
            Button("Machines") { workspace.showMachines?() }
            Button("OK", role: .cancel) {}
        } message: {
            Text(workspace.warning ?? "")
        }
    }
}

private struct WebSurface: UIViewRepresentable {
    let workspace: Workspace

    func makeUIView(context: Context) -> UIView {
        let parent = UIView()
        workspace.attach(to: parent)
        return parent
    }

    func updateUIView(_ uiView: UIView, context: Context) {
        workspace.attach(to: uiView)
    }
}

extension ConnectionIssue {
    fileprivate var explanation: (symbol: String, title: String, detail: String) {
        switch self {
        case .offline:
            (
                "wifi.slash", "You’re offline",
                "Reconnect to the network your computer uses. Elevenex will try again when the network returns."
            )
        case .unreachable:
            (
                "desktopcomputer", "Can’t reach this machine",
                "Check the address and network. Make sure Elevenex is running and accepting phone connections."
            )
        case .certificate:
            (
                "lock.trianglebadge.exclamationmark", "Can’t verify this machine",
                "Check the address and the computer’s HTTPS certificate. Connect only when iOS trusts it."
            )
        case .blocked:
            ("shield", "Page blocked", "Check the address. The workspace must stay on the same secure machine.")
        case .configuration:
            ("shield", "Couldn’t open securely", "Website protection couldn’t start. Try again or reopen Elevenex.")
        case .ended:
            ("arrow.clockwise", "Page closed", "iOS stopped the workspace. Reopen it to check your latest work.")
        case .server(let status) where status == 401 || status == 403:
            (
                "lock", "Access denied",
                "Check phone access on your computer. You can clear local data in Machines and pair again."
            )
        case .server(let status):
            (
                "exclamationmark.triangle", "Machine unavailable",
                "The computer returned HTTP \(status). Check phone access and try again."
            )
        }
    }
}
