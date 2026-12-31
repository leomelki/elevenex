import Foundation

enum ConnectionIssue: Equatable, Sendable {
    case offline, unreachable, certificate, blocked, configuration, ended
    case server(Int)

    init(_ error: Error) {
        let failure = error as NSError
        guard failure.domain == NSURLErrorDomain else {
            self = .unreachable
            return
        }
        switch URLError.Code(rawValue: failure.code) {
        case .notConnectedToInternet, .dataNotAllowed, .internationalRoamingOff:
            self = .offline
        case .serverCertificateHasBadDate, .serverCertificateHasUnknownRoot,
            .serverCertificateNotYetValid, .serverCertificateUntrusted, .secureConnectionFailed,
            .clientCertificateRejected, .clientCertificateRequired, .appTransportSecurityRequiresSecureConnection:
            self = .certificate
        case .unsupportedURL, .badURL, .httpTooManyRedirects:
            self = .blocked
        default:
            self = .unreachable
        }
    }
}

struct ConnectionState: Equatable, Sendable {
    enum Phase: Equatable {
        case preparing, loading, ready
        case failed(ConnectionIssue)
    }

    private(set) var phase: Phase = .preparing
    private(set) var offline = false
    private(set) var hasPage = false
    private var restored = false

    mutating func loading() {
        phase = .loading
        restored = false
    }

    /// Until WebKit commits a replacement, a refused link can still return to
    /// the intact document and its drafts without starting another request.
    mutating func committed() {
        hasPage = false
    }

    mutating func completed() {
        phase = .ready
        hasPage = true
        restored = false
    }

    mutating func failed(_ issue: ConnectionIssue) {
        hasPage = false
        phase = .failed(issue)
    }

    mutating func networkChanged(online: Bool) {
        if !online { restored = false }
        if offline && online { restored = true }
        offline = !online
    }

    /// The web workspace owns live reconnects and drafts. Native recovery can
    /// start only a fresh GET of the root after a failed, document-less opening.
    mutating func shouldReconnect(visible: Bool) -> Bool {
        guard visible, restored, !hasPage,
            phase == .failed(.offline) || phase == .failed(.unreachable)
        else { return false }
        restored = false
        return true
    }
}
