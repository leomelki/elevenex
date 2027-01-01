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
                Text("Open a shared desktop or server").font(Theme.title)
                Text("Sign in to Elevenex Connect with the same provider you use on your computer.")
                    .foregroundStyle(Theme.muted)
                Button("Continue with Google") { begin(.google) }
                    .buttonStyle(MainAction()).accessibilityIdentifier("connect.google")
                Button("Continue with GitHub") { begin(.github) }
                    .buttonStyle(MainAction()).accessibilityIdentifier("connect.github")
            }
            .padding(20).raisedSurface()
            InfoLine(
                icon: "lock.shield", title: "Access only",
                detail: "This device can open shared machines. Other devices can’t connect to it."
            )
        }
    }

    private func begin(_ provider: Provider) {
        model.signIn(provider, name: UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone")
    }

    @ViewBuilder private var browser: some View {
        if let code = state.code, state.phase == .signingIn {
            Text("Check that the browser shows this sign-in code before you continue. Cancel if it differs.")
            ComparisonCode(code: code)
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
        Button("Cancel sign-in", action: model.signOut)
            .font(Theme.title).frame(maxWidth: .infinity, minHeight: 48)
    }

    @ViewBuilder private var pending: some View {
        if let account = state.account { Text(account).font(Theme.title) }
        Text("On an approved device, open Account and review this device. Compare the second code on both screens.")
        if let code = state.code {
            ComparisonCode(code: code)
            if state.confirmed == true {
                InfoLine(
                    icon: "checkmark.shield", title: "Confirmed here",
                    detail: "Approve on the other device only if the codes match."
                )
            } else {
                Button("The codes match") { model.confirm(code: code) }
                    .buttonStyle(MainAction()).disabled(model.flow.waiting != nil)
                    .accessibilityIdentifier("connect.confirm")
                Text("If anything differs, sign out without confirming.").font(Theme.note).foregroundStyle(Theme.muted)
            }
        } else {
            WorkingLabel(text: "Waiting for a device code…")
        }
        Button("Refresh", action: model.refresh).font(Theme.title).frame(maxWidth: .infinity, minHeight: 44)
        Button("Sign out", action: model.reviewSignOut)
            .font(Theme.title).foregroundStyle(Theme.danger).frame(maxWidth: .infinity, minHeight: 44)
    }
}

struct ComparisonCode: View {
    let code: String

    var body: some View {
        Text(code)
            .font(Theme.code)
            .multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)
            .environment(\.layoutDirection, .leftToRight)
            .padding(16).frame(maxWidth: .infinity)
            .foregroundStyle(Theme.accent)
            .background(Theme.accentSoft, in: RoundedRectangle(cornerRadius: 16))
            .accessibilityLabel("Comparison code")
            .accessibilityValue(code.map(String.init).joined(separator: " "))
            .privacySensitive()
    }
}
