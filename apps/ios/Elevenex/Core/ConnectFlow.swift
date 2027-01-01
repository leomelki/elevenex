import Foundation

/// A review retains the identity, code and access level the person actually saw.
/// Never look a command up by the row's current index or silently replace its code.
struct DeviceReview: Equatable, Sendable {
    let account: String?
    let device: Device
}

struct ConnectFlow: Sendable {
    enum Page: Equatable { case machines, account, review(DeviceReview), signOut }
    enum Decision { case approve, revoke }

    private(set) var state: ConnectState?
    private(set) var page = Page.machines
    private(set) var provider: Provider?
    private(set) var browserOpened = false
    private var browser: URL?
    private(set) var waiting: ConnectCommand?
    var message: String?

    var browserReady: Bool {
        state?.phase == .signingIn && state?.code != nil && provider != nil
            && browser != nil && !browserOpened && waiting == nil
    }

    mutating func update(_ next: ConnectState) {
        let changedAccount = next.account != state?.account
        if state?.phase == .signingIn, next.phase == .signingIn, let code = state?.code, code != next.code {
            clearBrowser()
            message = "The sign-in code changed. Cancel and start again."
        }
        if changedAccount || (state?.enrolled == true && !next.enrolled) {
            page = .machines
            message = nil
        }
        state = next
        if next.error != nil {
            message = "Connect couldn’t finish. Check your connection and refresh before trying again."
            waiting = nil
        }
        switch waiting {
        case .signOut where next.phase != .signedOut:
            return
        case .confirm(let code) where next.phase == .pending && next.code == code && next.confirmed != true:
            break
        case .approve(let id, let code) where next.devices.contains(where: {
            $0.id == id && $0.code == code && $0.pending
        }):
            break
        case .revoke(let id, let code) where next.devices.contains(where: { $0.id == id && $0.code == code }):
            break
        default:
            waiting = nil
        }
        if next.phase != .signingIn || next.error != nil {
            clearBrowser()
        }
        if case .review(let review) = page, !canReview(review) {
            page = .account
            message = "This device changed. Review it again before continuing."
        }
    }

    mutating func home() {
        page = .machines
    }

    mutating func account() {
        page = .account
    }

    mutating func signIn(_ provider: Provider, name: String) -> ConnectCommand? {
        guard page == .machines, state?.phase == .signedOut, waiting == nil else { return nil }
        message = nil
        self.provider = provider
        waiting = .signIn(provider, name: name)
        return waiting
    }

    mutating func offer(_ url: URL) {
        guard provider != nil, waiting != .signOut, browser == nil, !browserOpened else { return }
        browser = url
    }

    mutating func takeBrowserURL(code: String) -> URL? {
        guard page == .machines, browserReady, code == state?.code else { return nil }
        browserOpened = true
        defer { browser = nil }
        return browser
    }

    private mutating func clearBrowser() {
        provider = nil
        browser = nil
        browserOpened = false
    }

    mutating func confirm(_ code: String) -> ConnectCommand? {
        guard page == .machines, let state, state.phase == .pending,
            state.confirmed != true, state.code == code, waiting == nil
        else { return nil }
        message = nil
        waiting = .confirm(code: code)
        return waiting
    }

    mutating func review(_ device: Device) {
        let review = DeviceReview(account: state?.account, device: device)
        guard page == .account, waiting == nil, canReview(review) else { return }
        message = nil
        page = .review(review)
    }

    private func canReview(_ review: DeviceReview) -> Bool {
        guard let state, state.phase == .online, state.account == review.account,
            !review.device.local, state.devices.contains(review.device)
        else { return false }
        return true
    }

    mutating func decide(_ decision: Decision, review: DeviceReview) -> ConnectCommand? {
        guard page == .review(review), canReview(review), waiting == nil else { return nil }
        let device = review.device
        switch decision {
        case .approve:
            guard device.pending else { return nil }
            waiting = .approve(id: device.id, code: device.code)
        case .revoke:
            waiting = .revoke(id: device.id, code: device.code)
        }
        page = .account
        return waiting
    }

    mutating func reviewSignOut() {
        guard let state, state.enrolled || state.phase == .pending, waiting != .signOut else { return }
        page = .signOut
    }

    mutating func signOut() -> ConnectCommand? {
        guard waiting != .signOut,
            page == .signOut || state?.phase == .signingIn || provider != nil
        else { return nil }
        page = .machines
        clearBrowser()
        message = nil
        waiting = .signOut
        return waiting
    }
}
