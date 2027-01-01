import Foundation

/// A temporary interruption (including the system authentication dialog) covers
/// the scene. Real backgrounding invalidates an in-flight unlock and locks again.
struct ProtectionState: Equatable, Sendable {
    private(set) var active = false
    private(set) var locked: Bool
    private(set) var challenge: UUID?
    var covered: Bool { !active || locked }

    init(requiresUnlock: Bool) {
        locked = requiresUnlock
    }

    mutating func becameActive() { active = true }
    mutating func resigned() { active = false }

    mutating func enteredBackground(requiresUnlock: Bool) {
        active = false
        locked = requiresUnlock
        challenge = nil
    }

    mutating func beginAuthentication() -> UUID? {
        guard active, challenge == nil else { return nil }
        let id = UUID()
        challenge = id
        return id
    }

    /// Late callbacks from a dismissed or superseded system dialog must have
    /// no effect, even when iOS delivers a successful result.
    mutating func finish(_ id: UUID, authenticated: Bool) -> Bool {
        guard challenge == id else { return false }
        challenge = nil
        guard authenticated else { return false }
        locked = false
        return true
    }
}
