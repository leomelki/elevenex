import Foundation

enum Provider: String, Sendable {
    case google, github
}

enum ConnectCommand: Encodable, Equatable, Sendable {
    case signIn(Provider, name: String)
    case confirm(code: String)
    case approve(id: String, code: String)
    case revoke(id: String, code: String)
    case signOut, refresh, disconnect
    case open(id: String, exports: Bool = false)
    case exportClaim(String)
    case exportRead(String, offset: Int)
    case exportCancel(String)
    case exportFinish(String, outcome: ExportOutcome)
    case stored(id: UInt64, ok: Bool)

    private enum Key: CodingKey { case type, provider, name, code, id, ok, exports, claimId, offset, outcome }

    func encode(to encoder: Encoder) throws {
        var fields = encoder.container(keyedBy: Key.self)
        let type: String
        switch self {
        case .signIn(let provider, let name):
            type = "sign-in"
            try fields.encode(provider.rawValue, forKey: .provider)
            try fields.encode(name, forKey: .name)
        case .confirm(let code):
            type = "confirm"
            try fields.encode(code, forKey: .code)
        case .approve(let id, let code), .revoke(let id, let code):
            if case .approve = self { type = "approve" } else { type = "revoke" }
            try fields.encode(id, forKey: .id)
            try fields.encode(code, forKey: .code)
        case .signOut:
            type = "sign-out"
        case .refresh:
            type = "refresh"
        case .disconnect:
            type = "disconnect"
        case .open(let id, let exports):
            type = "open"
            try fields.encode(id, forKey: .id)
            if exports { try fields.encode(true, forKey: .exports) }
        case .exportClaim(let claim):
            type = "export-claim"
            try fields.encode(claim, forKey: .claimId)
        case .exportRead(let claim, let offset):
            type = "export-read"
            try fields.encode(claim, forKey: .claimId)
            try fields.encode(offset, forKey: .offset)
        case .exportCancel(let claim):
            type = "export-cancel"
            try fields.encode(claim, forKey: .claimId)
        case .exportFinish(let claim, let outcome):
            type = "export-finish"
            try fields.encode(claim, forKey: .claimId)
            try fields.encode(outcome.rawValue, forKey: .outcome)
        case .stored(let id, let ok):
            type = "stored"
            try fields.encode(id, forKey: .id)
            try fields.encode(ok, forKey: .ok)
        }
        try fields.encode(type, forKey: .type)
    }
}

struct Device: Decodable, Identifiable, Equatable, Sendable {
    enum Host: String, Decodable, Sendable { case desktop, server }

    let id: String
    let name: String
    let code: String
    let host: Host?
    let local: Bool
    let pending: Bool
    let online: Bool

    var shared: Bool { !local && !pending && host != nil }
}

struct ConnectState: Decodable, Equatable, Sendable {
    enum Phase: String, Decodable, Sendable {
        case signedOut = "signed-out"
        case signingIn = "signing-in"
        case pending, online, offline
    }

    let phase: Phase
    let account: String?
    let confirmed: Bool?
    let code: String?
    let error: String?
    let devices: [Device]

    var machines: [Device] { devices.filter(\.shared) }
    var enrolled: Bool { phase == .online || phase == .offline }
    func canOpen(_ device: Device) -> Bool {
        phase == .online && device.shared && device.online && devices.contains(device)
    }

    fileprivate func validate() throws {
        guard phase != .online || (confirmed != false && !devices.contains(where: { $0.local && $0.pending })),
            devices.count <= 32, Set(devices.map(\.id)).count == devices.count,
            devices.filter(\.local).count <= 1, account.map(validLabel) ?? true,
            code.map(validCode) ?? true,
            devices.allSatisfy({
                validLabel($0.id) && validLabel($0.name) && validCode($0.code)
                    && (!$0.pending || $0.host == nil)
            })
        else { throw MobileError.invalidEvent }
    }
}

private func validLabel(_ value: String) -> Bool {
    !value.isEmpty && value.utf8.count <= 640
        && value.rangeOfCharacter(from: .controlCharacters.union(.newlines)) == nil
}

/// Both desktop comparison codes are four groups of uppercase hex digits.
private func validCode(_ code: String) -> Bool {
    let parts = code.split(separator: "-", omittingEmptySubsequences: false)
    return parts.count == 4 && parts.allSatisfy {
        $0.utf8.count == 4 && $0.utf8.allSatisfy { (48...57).contains($0) || (65...70).contains($0) }
    }
}

enum MobileError: Error { case invalidEvent, unavailable }

struct WorkspaceLaunch: Decodable, Sendable {
    let id: String
    let name: String
    let port: UInt16
    let launch: String
}

enum ConnectEvent: Decodable, Sendable {
    case state(ConnectState)
    case browser(URL)
    case store(id: UInt64, value: String?)
    case workspace(WorkspaceLaunch)
    case export(ExportEvent)
    case closed(id: String, failed: Bool)

    private enum Key: CodingKey { case type, url, id, value, error }

    static func decode(_ data: Data) throws -> Self {
        let event = try JSONDecoder().decode(Self.self, from: data)
        if case .export(let value) = event { try value.validateWire(data) }
        return event
    }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: Key.self)
        switch try fields.decode(String.self, forKey: .type) {
        case "state":
            let state = try ConnectState(from: decoder)
            try state.validate()
            self = .state(state)
        case "browser":
            let raw = try fields.decode(String.self, forKey: .url)
            let prefix = "https://connect.elevenex.app/auth/start/"
            let token = raw.utf8.dropFirst(prefix.utf8.count)
            guard raw.utf8.starts(with: prefix.utf8), token.count == 43,
                token.allSatisfy({
                    (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0)
                        || $0 == 45 || $0 == 95
                }), let url = URL(string: raw)
            else { throw MobileError.invalidEvent }
            self = .browser(url)
        case "store":
            // A missing value is malformed. Only an explicit null can erase the vault.
            let value = try fields.decode(String?.self, forKey: .value)
            if let value, value.isEmpty || value.utf8.contains(0) { throw MobileError.invalidEvent }
            self = .store(id: try fields.decode(UInt64.self, forKey: .id), value: value)
        case "workspace":
            let item = try WorkspaceLaunch(from: decoder)
            guard validLabel(item.id), validLabel(item.name), item.port > 0,
                item.launch.utf8.count == 64,
                item.launch.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) })
            else { throw MobileError.invalidEvent }
            self = .workspace(item)
        case "export":
            self = .export(try ExportEvent(from: decoder))
        case "closed":
            self = .closed(
                id: try fields.decode(String.self, forKey: .id),
                failed: try fields.decodeIfPresent(String.self, forKey: .error) != nil
            )
        default:
            throw MobileError.invalidEvent
        }
    }
}
