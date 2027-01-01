import CMobile
import Dispatch
import Foundation
#if canImport(Darwin)
    import Darwin
#elseif canImport(Glibc)
    import Glibc
#endif

protocol ConnectVault: Sendable {
    func read() throws -> String?
    func write(_ value: String?) throws
}

@MainActor
protocol ConnectClient: AnyObject {
    func start(_ receive: @escaping @MainActor @Sendable (ConnectEvent?) -> Void)
    func send(_ command: ConnectCommand) -> Bool
    func close()
}

/// All blocking calls and vault operations share one serial queue. Deliver one
/// event at a time to main, even when the scene is suspended or slow to render.
@MainActor
final class MobileClient: ConnectClient {
    private let profile: URL
    private let vault: any ConnectVault
    private let queue = DispatchQueue(label: "app.elevenex.phone.mobile")
    private var reader: Task<Void, Never>?
    private var handle: UInt64 = 0

    init(profile: URL, vault: any ConnectVault) {
        self.profile = profile
        self.vault = vault
    }

    func start(_ receive: @escaping @MainActor @Sendable (ConnectEvent?) -> Void) {
        guard reader == nil else { return }
        reader = Task { [weak self, profile, vault, queue] in
            let handle: UInt64 = await withCheckedContinuation { result in
                queue.async {
                    do {
                        let saved = try vault.read()
                        guard saved?.utf8.contains(0) != true, saved?.isEmpty != true else {
                            throw MobileError.unavailable
                        }
                        let id = profile.path.withCString { path in
                            if let saved { return saved.withCString { ex_mobile_create(path, $0) } }
                            return ex_mobile_create(path, nil)
                        }
                        result.resume(returning: id)
                    } catch {
                        result.resume(returning: UInt64(0))
                    }
                }
            }
            guard handle != 0 else {
                if !Task.isCancelled { receive(nil) }
                return
            }
            guard !Task.isCancelled, self != nil else {
                queue.async { ex_mobile_close(handle) }
                return
            }
            self?.handle = handle
            while !Task.isCancelled, self != nil {
                do {
                    let event: ConnectEvent? = try await withCheckedThrowingContinuation { result in
                        queue.async {
                            do {
                                result.resume(returning: try Self.next(handle, vault: vault))
                            } catch {
                                result.resume(throwing: error)
                            }
                        }
                    }
                    guard !Task.isCancelled else { return }
                    if let event { receive(event) }
                } catch {
                    if !Task.isCancelled {
                        self?.close()
                        receive(nil)
                    }
                    return
                }
            }
        }
    }

    func send(_ command: ConnectCommand) -> Bool {
        handle != 0 && Self.enqueue(command, on: handle)
    }

    func close() {
        reader?.cancel()
        reader = nil
        let old = handle
        handle = 0
        // At most one short, bounded read can precede this close. An in-flight
        // store completes before a restarted client reads the same Keychain item.
        if old != 0 { queue.async { ex_mobile_close(old) } }
    }

    deinit {
        reader?.cancel()
        let old = handle
        if old != 0 { queue.async { ex_mobile_close(old) } }
    }

    nonisolated private static func enqueue(_ command: ConnectCommand, on handle: UInt64) -> Bool {
        guard let data = try? JSONEncoder().encode(command) else { return false }
        return String(decoding: data, as: UTF8.self).withCString { ex_mobile_send(handle, $0) == 1 }
    }

    nonisolated private static func next(_ handle: UInt64, vault: any ConnectVault) throws -> ConnectEvent? {
        guard let raw = ex_mobile_next(handle, 500) else { return nil }
        defer { ex_mobile_free(raw) }
        let limit = 1024 * 1024
        let size = strnlen(raw, limit + 1)
        guard size <= limit else { throw MobileError.invalidEvent }
        let event = try JSONDecoder().decode(ConnectEvent.self, from: Data(bytes: raw, count: size))
        guard case .store(let id, let value) = event else { return event }
        let ok: Bool
        do {
            try vault.write(value)
            ok = true
        } catch {
            ok = false
        }
        guard enqueue(.stored(id: id, ok: ok), on: handle), ok else { throw MobileError.unavailable }
        return nil
    }
}
