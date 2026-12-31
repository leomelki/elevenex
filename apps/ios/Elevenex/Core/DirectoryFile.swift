import Foundation

/// A small, bounded directory of labels and origins, separate from WebKit's
/// cookie stores. Atomic writes keep a failed save from replacing the last list.
struct DirectoryFile {
    let folder: URL
    private var file: URL { folder.appending(path: "machines.json") }

    func read() throws -> MachineDirectory {
        do {
            // Even the largest allowed list is well below this bound. A
            // damaged file should never require a large allocation on launch.
            let handle = try FileHandle(forReadingFrom: file)
            defer { try? handle.close() }
            guard let bytes = try handle.read(upToCount: 65_537), bytes.count <= 65_536 else {
                throw MachineDirectory.Invalid.damaged
            }
            return try JSONDecoder().decode(MachineDirectory.self, from: bytes)
        } catch CocoaError.fileReadNoSuchFile {
            return MachineDirectory()
        }
    }

    func save(_ directory: MachineDirectory) throws {
        var local = folder
        try FileManager.default.createDirectory(
            at: local, withIntermediateDirectories: true,
            attributes: [.protectionKey: FileProtectionType.complete]
        )
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try local.setResourceValues(values)
        try JSONEncoder().encode(directory).write(to: file, options: [.atomic, .completeFileProtection])
    }
}
