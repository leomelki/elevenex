import Foundation
#if canImport(Darwin)
    import Darwin
#else
    import Glibc
#endif

/// One actor per approved operation. A late append cannot recreate a discarded file.
actor ExportCopy {
    private static let prefix = "Elevenex-Export-"
    // The app starts this once at launch. New copies wait for that same sweep,
    // including across scene reconnects, so it never races a live picker.
    static let startup = Task.detached(priority: .utility) {
        #if os(iOS)
            removeAbandoned(in: FileManager.default.temporaryDirectory)
        #endif
    }

    private let folder: URL
    private let url: URL
    private let total: Int
    private var owned = false
    private var closed = false
    private var handle: FileHandle?

    init(_ proposal: ExportProposal, in root: URL = FileManager.default.temporaryDirectory) {
        folder = root.appendingPathComponent(Self.prefix + UUID().uuidString, isDirectory: true)
        url = folder.appendingPathComponent(proposal.basename, isDirectory: false)
        total = proposal.total
    }

    func append(_ bytes: Data, offset: Int) async throws -> URL? {
        await Self.startup.value
        try Task.checkCancellation()
        guard !closed, (0..<total).contains(offset), bytes.count == min(ExportEvent.chunkSize, total - offset)
        else { throw MobileError.invalidEvent }
        if offset == 0 && !owned { try create() }
        guard let handle, try handle.offset() == UInt64(offset) else { throw MobileError.invalidEvent }
        try handle.write(contentsOf: bytes)
        let next = offset + bytes.count
        guard try handle.offset() == UInt64(next) else { throw MobileError.unavailable }
        guard next == total else { return nil }
        guard try handle.seekToEnd() == UInt64(total) else { throw MobileError.unavailable }
        try handle.close()
        self.handle = nil
        closed = true
        try excludeFromBackup(url)
        return url
    }

    private func create() throws {
        try FileManager.default.createDirectory(
            at: folder, withIntermediateDirectories: false,
            attributes: [.protectionKey: FileProtectionType.complete, .posixPermissions: 0o700]
        )
        owned = true
        try excludeFromBackup(folder)
        try Data().write(to: url, options: [.withoutOverwriting, .completeFileProtection])
        try FileManager.default.setAttributes(
            [.posixPermissions: 0o600, .protectionKey: FileProtectionType.complete], ofItemAtPath: url.path
        )
        try excludeFromBackup(url)
        handle = try FileHandle(forWritingTo: url)
    }

    private func excludeFromBackup(_ location: URL) throws {
        #if os(iOS)
            var item = location
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try item.setResourceValues(values)
        #endif
    }

    func discard() {
        closed = true
        try? handle?.close()
        handle = nil
        guard owned else { return }
        owned = false
        Self.remove(folder, name: url.lastPathComponent)
    }

    static func removeAbandoned(in root: URL) {
        let manager = FileManager.default
        guard let names = try? manager.contentsOfDirectory(atPath: root.path) else { return }
        for name in names where name.hasPrefix(prefix) {
            let suffix = String(name.dropFirst(prefix.count))
            guard let id = UUID(uuidString: suffix), id.uuidString == suffix,
                id.uuid.6 >> 4 == 4, id.uuid.8 >> 6 == 2 else { continue }
            let directory = root.appendingPathComponent(name, isDirectory: true)
            guard let info = try? directory.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey]),
                info.isDirectory == true, info.isSymbolicLink == false,
                let entries = try? manager.contentsOfDirectory(atPath: directory.path), entries.count <= 1
            else { continue }
            if let file = entries.first {
                let pattern = #"\A(download-[1-9][0-9]{0,15}\.bin|report-[a-z0-9][a-z0-9-]{0,63}-r[1-9][0-9]{0,15}\.txt)\z"#
                let url = directory.appendingPathComponent(file, isDirectory: false)
                guard file.range(of: pattern, options: .regularExpression) != nil,
                    let fileInfo = try? url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey]),
                    fileInfo.isRegularFile == true, fileInfo.isSymbolicLink == false
                else { continue }
            }
            remove(directory, name: entries.first)
        }
    }

    // Never recurse, follow a substituted directory symlink, or touch a provider URL.
    private static func remove(_ directory: URL, name: String?) {
        let fd = open(directory.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else { return }
        defer { _ = close(fd) }
        if let name { _ = unlinkat(fd, name, 0) }
        _ = rmdir(directory.path)
    }
}
