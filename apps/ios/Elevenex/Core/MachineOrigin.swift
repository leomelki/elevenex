import Foundation

/// A machine is exactly one HTTPS origin. Nothing after the authority is saved.
/// Parse the original spelling first so URL repair cannot silently change hosts.
struct MachineOrigin: Hashable, Codable, Sendable {
    enum Invalid: LocalizedError {
        case scheme, authority, port, extras

        var errorDescription: String? {
            switch self {
            case .scheme: "Start the address with https://."
            case .authority: "Use a host name or IP address without spaces or sign-in details."
            case .port: "Use a port from 1 to 65535."
            case .extras: "Use just the address. Leave out paths, codes and other details."
            }
        }
    }

    let host: String
    let port: Int
    let root: URL

    var authority: String { port == 443 ? host : "\(host):\(port)" }
    var address: String { "https://\(authority)" }

    init(_ input: String) throws {
        let value = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard value.prefix(8).lowercased() == "https://" else { throw Invalid.scheme }
        var rest = value.dropFirst(8)
        if rest.last == "/" { rest = rest.dropLast() }
        guard !rest.contains(where: { "/?#".contains($0) }) else { throw Invalid.extras }
        guard !rest.isEmpty, rest.utf8.count <= 260,
            rest.utf8.allSatisfy({ (33...126).contains($0) }),
            !rest.contains(where: { "@%\\".contains($0) })
        else { throw Invalid.authority }

        let suffix: Substring
        if rest.first == "[" {
            guard let end = rest.firstIndex(of: "]"),
                let ip = Self.ipv6(String(rest[..<end].dropFirst()))
            else { throw Invalid.authority }
            host = "[\(ip)]"
            suffix = rest[rest.index(after: end)...]
        } else {
            let name = rest.prefix(while: { $0 != ":" }).lowercased()
            guard Self.validHost(name) else { throw Invalid.authority }
            host = name
            suffix = rest.dropFirst(name.count)
        }

        if suffix.isEmpty {
            port = 443
        } else {
            let number = suffix.dropFirst()
            guard suffix.first == ":", let parsed = Int(number), (1...65535).contains(parsed),
                String(parsed) == number
            else { throw Invalid.port }
            port = parsed
        }
        let portSuffix = port == 443 ? "" : ":\(port)"
        guard let url = URL(string: "https://\(host)\(portSuffix)/", encodingInvalidCharacters: false)
        else { throw Invalid.authority }
        root = url
    }

    /// Uses the same grammar for initial URLs, WebKit actions, responses and frame URLs.
    static func of(_ url: URL) -> MachineOrigin? {
        let raw = url.absoluteURL.absoluteString
        guard raw.prefix(8).lowercased() == "https://", url.user == nil, url.password == nil else {
            return nil
        }
        let authority = raw.dropFirst(8).prefix(while: { !"/?#".contains($0) })
        return try? MachineOrigin("https://\(authority)")
    }

    init(from decoder: Decoder) throws {
        try self.init(decoder.singleValueContainer().decode(String.self))
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(address)
    }

    private static func validHost(_ name: String) -> Bool {
        let labels = name.split(separator: ".", omittingEmptySubsequences: false)
        guard name.count <= 253, let last = labels.last,
            labels.allSatisfy({ label in
                (1...63).contains(label.count) && label.first != "-" && label.last != "-"
                    && label.allSatisfy { $0.isLetter || $0.isNumber || $0 == "-" }
            })
        else { return false }

        // WebKit can interpret decimal, octal, hex and shortened names as IPv4.
        // Accept only four unambiguous decimal octets when the end looks numeric.
        if last.hasPrefix("0x") && last.dropFirst(2).allSatisfy(\.isHexDigit) { return false }
        guard last.allSatisfy(\.isNumber) else { return true }
        return labels.count == 4
            && labels.allSatisfy { octet in
                guard let number = UInt8(octet) else { return false }
                return String(number) == octet
            }
    }

    /// Normalize bracketed IPv6 the same way as the web URL parser, without DNS.
    private static func ipv6(_ value: String) -> String? {
        let halves = value.components(separatedBy: "::")
        guard halves.count <= 2 else { return nil }
        var groups: [String] = []
        var gap = 0
        for half in halves {
            gap = groups.count
            if half.isEmpty { continue }
            for word in half.split(separator: ":", omittingEmptySubsequences: false) {
                guard (1...4).contains(word.count), word.allSatisfy(\.isHexDigit),
                    let number = UInt16(word, radix: 16)
                else { return nil }
                groups.append(String(number, radix: 16))
            }
        }
        if halves.count == 2, groups.count < 8 {
            groups.insert(contentsOf: repeatElement("0", count: 8 - groups.count), at: gap)
        } else if halves.count != 1 || groups.count != 8 {
            return nil
        }
        var longest = 0..<0
        var start = 0
        for index in groups.indices {
            if groups[index] != "0" {
                start = index + 1
            } else if index + 1 - start > longest.count {
                longest = start..<(index + 1)
            }
        }
        guard longest.count >= 2 else { return groups.joined(separator: ":") }
        return groups[..<longest.lowerBound].joined(separator: ":") + "::"
            + groups[longest.upperBound...].joined(separator: ":")
    }
}
