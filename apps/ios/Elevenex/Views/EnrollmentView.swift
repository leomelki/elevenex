import SwiftUI
import UIKit

struct EnrollmentView: View {
    @ObservedObject var model: PhoneModel
    let state: ConnectState

    var body: some View {
        if state.phase == .pending {
            pending
        } else if model.flow.provider != nil || state.phase == .signingIn {
            browser
        } else {
            VStack(alignment: .leading, spacing: 16) {
                Image(systemName: "desktopcomputer.and.macbook")
                    .font(.largeTitle).foregroundStyle(Theme.accent)
                    .padding(16).background(Theme.accentSoft, in: RoundedRectangle(cornerRadius: 16))
                    .accessibilityHidden(true)
                Text("Elevenex Connect").font(Theme.title)
                Text("Use the same provider as on your computer. Google and GitHub are separate accounts.")
                    .foregroundStyle(Theme.muted)
                ProviderChoices(begin: begin)
            }
            .padding(20).raisedSurface()
            InfoLine(
                icon: "lock.shield", title: "Access only",
                detail: "Open shared desktops and servers here. Other devices can’t connect to this one."
            )
        }
    }

    private func begin(_ provider: Provider) {
        model.signIn(provider, name: UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone")
    }

    @ViewBuilder private var browser: some View {
        if let code = state.code, state.phase == .signingIn {
            Text("Compare this code with the one at connect.elevenex.app. Cancel if any group differs.")
            ComparisonCode(label: "Browser code", code: code)
            if model.flow.browserOpened {
                WorkingLabel(text: "Waiting for the browser…")
                Text("Finish signing in, then come back to Elevenex.").foregroundStyle(Theme.muted)
            } else {
                Button("Open browser") { model.browse(code: code) }
                    .buttonStyle(MainAction()).disabled(!model.flow.browserReady)
                    .accessibilityIdentifier("connect.openBrowser")
            }
        } else {
            WorkingLabel(text: "Preparing browser sign-in…")
        }
        Button(action: model.signOut) {
            Text("Cancel sign-in").enrollmentAction()
        }
    }

    @ViewBuilder private var pending: some View {
        if let account = state.account { Text(account).font(Theme.title) }
        Text("On an approved device, open Account and select this device’s request.")
        if let code = state.code {
            ComparisonCode(label: "Device approval code", code: code)
            if state.confirmed == true {
                InfoLine(
                    icon: "checkmark.shield", title: "Confirmed here",
                    detail: "Approve on the other device only if the codes match."
                )
            } else {
                Text("Compare this new code on both devices. Approve there and confirm here only if every group matches.")
                Button("Codes match · Confirm device") { model.confirm(code: code) }
                    .buttonStyle(MainAction()).disabled(model.flow.waiting != nil)
                    .accessibilityIdentifier("connect.confirm")
            }
        } else {
            WorkingLabel(text: "Waiting for a device code…")
        }
        Button(action: model.refresh) { Text("Refresh").enrollmentAction() }
        Button(action: model.reviewSignOut) {
            Text("Sign out").enrollmentAction().foregroundStyle(Theme.danger)
        }
    }
}

private extension Text {
    func enrollmentAction() -> some View {
        font(Theme.title).frame(maxWidth: .infinity, minHeight: 48).contentShape(Rectangle())
    }
}

private struct ProviderChoices: View {
    let begin: (Provider) -> Void
    @ScaledMetric(relativeTo: .headline) private var scaledWidth: CGFloat = 252

    var body: some View {
        // The entire Google label is artwork. Scale both choices together, preserving its 720 × 160 ratio.
        let width = min(324, max(216, scaledWidth))
        VStack(spacing: 12) {
            Button { begin(.google) } label: {
                Image("Google").renderingMode(.original).resizable().scaledToFit()
                    .frame(minHeight: 48).contentShape(Rectangle())
            }
            .accessibilityLabel("Sign in with Google")
            .accessibilityIdentifier("connect.google")

            Button { begin(.github) } label: {
                RoundedRectangle(cornerRadius: 6)
                    .fill(Theme.providerFill)
                    .aspectRatio(4.5, contentMode: .fit)
                    .overlay {
                        RoundedRectangle(cornerRadius: 6).strokeBorder(Theme.providerBorder, lineWidth: 1.5)
                        HStack(spacing: 12) {
                            Image("GitHub").renderingMode(.original).resizable().scaledToFit()
                                .frame(width: 28).accessibilityHidden(true)
                            Text("Sign in with GitHub")
                                .font(.custom("InstrumentSans-SemiBold", fixedSize: width / 14))
                                .foregroundStyle(Theme.ink).lineLimit(1).minimumScaleFactor(0.65)
                        }
                        .padding(.horizontal, 12)
                    }
                    .frame(minHeight: 48).contentShape(Rectangle())
            }
            .accessibilityLabel("Sign in with GitHub")
            .accessibilityIdentifier("connect.github")
        }
        .buttonStyle(ProviderAction())
        .frame(maxWidth: width)
        .frame(maxWidth: .infinity)
    }
}

private struct ProviderAction: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var reduced

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.85 : 1)
            .scaleEffect(configuration.isPressed && !reduced ? 0.97 : 1)
            .animation(
                reduced ? nil : (configuration.isPressed ? .easeOut(duration: 0.08) : Theme.enter),
                value: configuration.isPressed
            )
    }
}

struct ComparisonCode: View {
    let label: String
    let code: String

    var body: some View {
        let groups = code.split(separator: "-")
        VStack(spacing: 8) {
            Text(label).font(Theme.title)
            ViewThatFits(in: .horizontal) {
                Text(code).fixedSize()
                VStack(spacing: 4) {
                    Text(groups.prefix(2).joined(separator: "-"))
                    Text(groups.dropFirst(2).joined(separator: "-"))
                }
                .fixedSize()
                Text(groups.joined(separator: "\n")).fixedSize(horizontal: false, vertical: true)
            }
            .font(Theme.code)
            .environment(\.layoutDirection, .leftToRight)
            .foregroundStyle(Theme.accent)
        }
        .multilineTextAlignment(.center)
        .padding(16).frame(maxWidth: .infinity)
        .background(Theme.accentSoft, in: RoundedRectangle(cornerRadius: 16))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(label)
        .accessibilityValue(code.map(String.init).joined(separator: " "))
        .privacySensitive()
    }
}
