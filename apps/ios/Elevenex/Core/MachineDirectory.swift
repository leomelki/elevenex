import Foundation

struct Machine: Identifiable, Codable, Equatable, Sendable {
    // The opaque ID is also the WebKit profile ID. It never follows a new origin.
    let id: UUID
    let origin: MachineOrigin
    fileprivate(set) var name: String
    var title: String { name.isEmpty ? origin.authority : name }
}

struct MachineDirectory: Codable, Equatable, Sendable {
    enum Invalid: LocalizedError {
        case name, duplicate, limit, missing, damaged

        var errorDescription: String? {
            switch self {
            case .name: "Use a shorter name, on one line."
            case .duplicate: "This address is already in Machines. Open it from the list."
            case .limit: "Remove a machine before adding another."
            case .missing: "This machine is no longer saved."
            case .damaged: "The saved list couldn’t be read."
            }
        }
    }

    private(set) var machines: [Machine] = []
    private(set) var resumeID: UUID?
    var requiresUnlock = false
    var resumable: Machine? { machines.first { $0.id == resumeID } }

    init() {}

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        requiresUnlock = try values.decode(Bool.self, forKey: .requiresUnlock)
        for machine in try values.decode([Machine].self, forKey: .machines) {
            _ = try add(origin: machine.origin, name: machine.name, id: machine.id)
        }
        try remember(try values.decodeIfPresent(UUID.self, forKey: .resumeID))
    }

    mutating func add(origin: MachineOrigin, name: String, id: UUID = UUID()) throws -> Machine {
        guard machines.count < 64 else { throw Invalid.limit }
        guard !machines.contains(where: { $0.origin == origin }) else { throw Invalid.duplicate }
        // Only accept the random version-4 identifiers this directory issues.
        // WebKit can raise an exception for reserved IDs in a corrupt file.
        guard id.uuid.6 >> 4 == 4, id.uuid.8 >> 6 == 2, !machines.contains(where: { $0.id == id }) else {
            throw Invalid.damaged
        }
        let machine = Machine(id: id, origin: origin, name: try Self.cleanName(name))
        machines.append(machine)
        return machine
    }

    mutating func rename(_ id: UUID, to name: String) throws {
        guard let index = machines.firstIndex(where: { $0.id == id }) else { throw Invalid.missing }
        machines[index].name = try Self.cleanName(name)
    }

    /// Only remember a machine after a successful load. Never serialize a page
    /// URL, WebKit history, credentials, the pairing code, or a task's content.
    mutating func remember(_ id: UUID?) throws {
        if let id, !machines.contains(where: { $0.id == id }) { throw Invalid.missing }
        resumeID = id
    }

    mutating func remove(_ id: UUID) {
        machines.removeAll { $0.id == id }
        if resumeID == id { resumeID = nil }
    }

    private static func cleanName(_ input: String) throws -> String {
        let name = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard name.count <= 48, name.utf8.count <= 192,
            !name.unicodeScalars.contains(where: {
                CharacterSet.controlCharacters.contains($0) || CharacterSet.newlines.contains($0)
            })
        else { throw Invalid.name }
        return name
    }
}
