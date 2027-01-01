import Foundation

enum ExportOutcome: String, Sendable {
    case saved, failed, unknown

    // Export-as-copy reports one new destination for our one input. Inspect
    // the callback only. Never retain, open or delete the provider's URLs.
    static func receipt(for urls: [URL], copying source: URL) -> Self {
        guard urls.count == 1, let destination = urls.first, destination.isFileURL,
            !destination.hasDirectoryPath, destination.path.hasPrefix("/"),
            destination.query == nil, destination.fragment == nil,
            destination.standardizedFileURL.path != source.standardizedFileURL.path
        else { return .unknown }
        return .saved
    }
}

/// Only these display fields cross into the native confirmation.
struct ExportProposal: Sendable {
    enum Source: Sendable {
        case report(id: String, revision: Int)
        case download(origin: String?)
    }

    let source: Source
    let task: Int
    let label: String
    let basename: String
    let mime: String
    let total: Int

    fileprivate init(_ fields: Fields) throws {
        let details = try fields.nestedContainer(keyedBy: Field.self, forKey: "source")
        task = try details.positive("taskId")
        total = try fields.positive("total")
        label = try Self.displayLabel(fields.string("label"))

        switch try details.string("kind") {
        case "artefact":
            try details.require(["kind", "taskId", "artefactId", "revision"])
            let id = try details.string("artefactId")
            let revision = try details.positive("revision")
            guard total <= 512 * 1024, (1...64).contains(id.utf8.count), !id.hasPrefix("-"),
                id.utf8.allSatisfy({ (97...122).contains($0) || (48...57).contains($0) || $0 == 45 })
            else { throw MobileError.invalidEvent }
            source = .report(id: id, revision: revision)
            basename = "report-\(id)-r\(revision).txt"
            mime = "text/plain"
        case "download":
            try details.require(["kind", "taskId", "origin"])
            let origin = try details.decode(String?.self, forKey: "origin")
            guard total <= 32 * 1024 * 1024, origin.map(Self.site) ?? true else { throw MobileError.invalidEvent }
            source = .download(origin: origin)
            basename = "download-\(task).bin"
            mime = "application/octet-stream"
        default:
            throw MobileError.invalidEvent
        }
        // Build the path component locally. Never accept a path or extension from a label.
        guard try fields.string("basename").utf8.elementsEqual(basename.utf8),
            try fields.string("mime") == mime
        else { throw MobileError.invalidEvent }
    }

    private static func displayLabel(_ raw: String) throws -> String {
        guard raw.unicodeScalars.count <= 120, !raw.isEmpty,
            raw == raw.trimmingCharacters(in: .whitespacesAndNewlines)
        else { throw MobileError.invalidEvent }
        var result = ""
        for scalar in raw.unicodeScalars {
            // Rust strips these controls. Other invisible formatting can still
            // occur in a valid label, so replace it for native display only.
            switch scalar.value {
            case 0...31, 127...159, 0x61c, 0x200b...0x200f, 0x2028...0x202e, 0x2060...0x206f, 0xfeff:
                throw MobileError.invalidEvent
            default:
                result.unicodeScalars.append(scalar.properties.generalCategory == .format ? "\u{fffd}" : scalar)
            }
        }
        return result
    }

    private static func site(_ raw: String) -> Bool {
        guard raw.utf8.count <= 300, raw.utf8.allSatisfy({
            (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || ".-:[]/".utf8.contains($0)
        }), let parts = URLComponents(string: raw), let scheme = parts.scheme,
            scheme == "https" || scheme == "http", let host = parts.encodedHost, !host.isEmpty
        else { return false }
        let port = parts.port.map { ":\($0)" } ?? ""
        return (parts.port ?? 0) <= 65535 && raw == "\(scheme)://\(host)\(port)"
    }
}

struct ExportEvent: Decodable, Sendable {
    static let chunkSize = 192 * 1024
    enum Body: Sendable {
        case offer(machine: String, port: UInt16, scope: UUID, proposal: ExportProposal)
        case claimed(total: Int)
        case chunk(offset: Int, total: Int, bytes: Data)
        case ended
    }

    let claim: String
    let body: Body

    // JSONDecoder coalesces duplicate keys and accepts 1.0 or 1e0 for Int.
    // After type/key validation, count actual members and reject non-integer
    // number spellings outside strings. The only other literal here is null.
    func validateWire(_ data: Data) throws {
        var members = 0
        var quoted = false
        var escaped = false
        for byte in data {
            if escaped { escaped = false }
            else if quoted && byte == UInt8(ascii: "\\") { escaped = true }
            else if byte == UInt8(ascii: "\"") { quoted.toggle() }
            else if !quoted {
                switch byte {
                case UInt8(ascii: ":"): members += 1
                case UInt8(ascii: "-"), UInt8(ascii: "."), UInt8(ascii: "E"), UInt8(ascii: "e"):
                    throw MobileError.invalidEvent
                default: break
                }
            }
        }
        let expected: Int
        switch body {
        case .offer(_, _, _, let proposal):
            switch proposal.source {
            case .download: expected = 11 + 3
            case .report: expected = 11 + 4
            }
        case .claimed, .ended: expected = 4
        case .chunk: expected = 6
        }
        guard members == expected else { throw MobileError.invalidEvent }
    }

    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: Field.self)
        let common: Set<String> = ["type", "event", "claimId"]
        claim = try fields.identifier("claimId")
        guard try fields.string("type") == "export" else { throw MobileError.invalidEvent }
        switch try fields.string("event") {
        case "offer":
            try fields.require(common.union(["machineId", "port", "scopeId", "source", "label", "basename", "mime", "total"]))
            let port = try fields.decode(UInt16.self, forKey: "port")
            let raw = try fields.string("scopeId")
            guard port > 0, let scope = UUID(uuidString: raw), raw == scope.uuidString.lowercased(),
                scope.uuid.6 >> 4 == 4, scope.uuid.8 >> 6 == 2
            else { throw MobileError.invalidEvent }
            body = .offer(
                machine: try fields.identifier("machineId"), port: port, scope: scope,
                proposal: try ExportProposal(fields)
            )
        case "claimed":
            try fields.require(common.union(["total"]))
            body = .claimed(total: try fields.positive("total", limit: 32 * 1024 * 1024))
        case "chunk":
            try fields.require(common.union(["offset", "total", "base64"]))
            let total = try fields.positive("total", limit: 32 * 1024 * 1024)
            let offset = try fields.decode(Int.self, forKey: "offset")
            guard (0..<total).contains(offset), offset.isMultiple(of: Self.chunkSize) else {
                throw MobileError.invalidEvent
            }
            // Runs on MobileClient's serial reader. Reject noncanonical padding and pad bits.
            let size = min(Self.chunkSize, total - offset)
            let encoded = try fields.string("base64")
            guard encoded.utf8.count == ((size + 2) / 3) * 4,
                let bytes = Data(base64Encoded: encoded), bytes.count == size,
                bytes.base64EncodedString() == encoded
            else { throw MobileError.invalidEvent }
            body = .chunk(offset: offset, total: total, bytes: bytes)
        case "ended":
            try fields.require(common.union(["status"]))
            guard try ["saved", "cancelled", "expired", "failed", "unknown"].contains(fields.string("status"))
            else { throw MobileError.invalidEvent }
            body = .ended
        default:
            throw MobileError.invalidEvent
        }
    }
}

// A fixed CodingKey enum would hide unexpected fields from allKeys.
private struct Field: CodingKey, ExpressibleByStringLiteral {
    let stringValue: String
    var intValue: Int? { nil }
    init(stringValue: String) { self.stringValue = stringValue }
    init(stringLiteral value: String) { self.init(stringValue: value) }
    init?(intValue: Int) { nil }
}

private typealias Fields = KeyedDecodingContainer<Field>
private extension KeyedDecodingContainer where Key == Field {
    func require(_ names: Set<String>) throws {
        guard Set(allKeys.map(\.stringValue)) == names else { throw MobileError.invalidEvent }
    }

    func string(_ key: Field) throws -> String { try decode(String.self, forKey: key) }

    func identifier(_ key: Field) throws -> String {
        let value = try string(key)
        guard value.utf8.count == 64, value.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) })
        else { throw MobileError.invalidEvent }
        return value
    }

    func positive(_ key: Field, limit: Int = 9_007_199_254_740_991) throws -> Int {
        let value = try decode(Int.self, forKey: key)
        guard (1...limit).contains(value) else { throw MobileError.invalidEvent }
        return value
    }
}
