import Foundation

/// Retain the lock bit from older installs, without opening their saved URLs,
/// resuming an old page or passing the legacy directory to the mobile runtime.
struct DirectoryFile: Sendable {
    private struct Settings: Codable { let requiresUnlock: Bool }

    let folder: URL
    private var file: URL { folder.appending(path: "machines.json") }
    var profile: URL { folder.appending(path: "Connect", directoryHint: .isDirectory) }

    func prepare() throws {
        for var directory in [folder, profile] {
            let permissions: [FileAttributeKey: Any] = [
                .protectionKey: FileProtectionType.complete, .posixPermissions: 0o700,
            ]
            try FileManager.default.createDirectory(
                at: directory, withIntermediateDirectories: true, attributes: permissions)
            #if os(iOS)
                try FileManager.default.setAttributes(permissions, ofItemAtPath: directory.path)
            #endif
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try directory.setResourceValues(values)
        }
    }

    func requiresUnlock() throws -> Bool {
        do {
            let handle = try FileHandle(forReadingFrom: file)
            defer { try? handle.close() }
            guard let bytes = try handle.read(upToCount: 65_537), bytes.count <= 65_536 else {
                throw MobileError.unavailable
            }
            return try JSONDecoder().decode(Settings.self, from: bytes).requiresUnlock
        } catch CocoaError.fileReadNoSuchFile {
            return false
        }
    }

    func save(requiresUnlock: Bool) throws {
        try prepare()
        try JSONEncoder().encode(Settings(requiresUnlock: requiresUnlock))
            .write(to: file, options: [.atomic, .completeFileProtection])
    }
}
