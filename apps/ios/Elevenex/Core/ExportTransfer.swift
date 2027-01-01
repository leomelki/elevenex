import Foundation

@MainActor
protocol ExportPresenter: AnyObject {
    var isPicking: Bool { get }
    func review(_ proposal: ExportProposal, decide: @escaping (Bool) -> Void) -> Bool
    func pick(_ file: URL, reply: @escaping (ExportOutcome?) -> Void)
    func dismiss()
}

/// One live workspace, one Rust reservation and at most one outstanding read.
/// The reader remains free to deliver revocations during file and picker work.
@MainActor
final class ExportTransfer {
    private struct Ticket: Equatable {
        // Only the offer carries the Rust scope. Later events identify it by
        // claim. Native callbacks must also match this particular presentation.
        let scope: UUID
        let claim: String
        let presentation = UUID()
    }

    private enum Phase {
        case review, claiming, reading(Int), writing, picking, returning(ExportOutcome), ending
    }

    private let machine: String
    private let port: UInt16
    private let presenter: any ExportPresenter
    private let send: (ConnectCommand) -> Bool
    private let ready: () -> Bool
    private var ticket: Ticket?
    private var phase: Phase = .review
    private var total = 0
    private var copy: ExportCopy?
    private var writing: Task<Void, Never>?
    private var timeout: Task<Void, Never>?
    var busy: Bool { ticket != nil }

    init(
        machine: String, port: UInt16, presenter: any ExportPresenter,
        ready: @escaping () -> Bool, send: @escaping (ConnectCommand) -> Bool
    ) {
        self.machine = machine
        self.port = port
        self.presenter = presenter
        self.ready = ready
        self.send = send
    }

    func receive(_ event: ExportEvent) {
        if case .offer(let id, let offeredPort, let scope, let proposal) = event.body {
            guard !busy, ready(), machine == id, port == offeredPort else {
                let previous = ticket?.claim
                cancel()
                if previous != event.claim { _ = send(.exportCancel(event.claim)) }
                return
            }
            let current = Ticket(scope: scope, claim: event.claim)
            ticket = current
            phase = .review
            total = proposal.total
            timeout = Task { [weak self] in
                do { try await Task.sleep(for: .seconds(180)) } catch { return }
                if self?.ticket == current { self?.cancel() }
            }
            let shown = presenter.review(proposal) { [weak self] save in
                guard let self, self.ticket == current else { return }
                switch self.phase {
                case .picking, .returning, .ending: return
                default: break
                }
                guard save, self.ready() else { return self.cancel() }
                guard case .review = self.phase else { return }
                self.phase = .claiming
                self.copy = ExportCopy(proposal)
                if !self.send(.exportClaim(current.claim)) { self.reset() }
            }
            if !shown { cancel() }
            return
        }

        guard let current = ticket else { return }
        if case .ended = event.body {
            if current.claim == event.claim { reset() }
            return
        }
        guard current.claim == event.claim, ready() else { return cancel() }
        switch (phase, event.body) {
        case (.claiming, .claimed(let count)) where count == total:
            read(current, offset: 0)
        case (.reading(let expected), .chunk(let offset, let count, let bytes))
            where offset == expected && count == total:
            guard let copy else { return cancel() }
            phase = .writing
            writing = Task { [weak self] in
                do {
                    let file = try await copy.append(bytes, offset: offset)
                    guard let self, self.ticket == current, !Task.isCancelled else { return }
                    self.writing = nil
                    guard self.ready() else { return self.cancel() }
                    if let file {
                        self.phase = .picking
                        self.presenter.pick(file) { [weak self] result in
                            self?.picked(current, result: result)
                        }
                    } else {
                        self.read(current, offset: offset + bytes.count)
                    }
                } catch {
                    guard let self, self.ticket == current, !Task.isCancelled else { return }
                    self.releaseCopy()
                    self.finish(current, outcome: .failed)
                }
            }
        default:
            cancel()
        }
    }

    private func read(_ current: Ticket, offset: Int) {
        phase = .reading(offset)
        if !send(.exportRead(current.claim, offset: offset)) { reset() }
    }

    private func picked(_ current: Ticket, result: ExportOutcome?) {
        guard ticket == current, case .picking = phase else { return }
        guard let result else { return cancel() }
        // A provider can return while the scene is still covered. Discard
        // its input immediately and defer the receipt until reactivation.
        phase = .returning(result)
        releaseCopy()
        resume()
    }

    func resume() {
        guard let ticket, case .returning(let result) = phase, ready() else { return }
        finish(ticket, outcome: result)
    }

    func interrupt(locked: Bool) {
        if !locked {
            if case .picking = phase, presenter.isPicking { return }
            if case .returning = phase { return }
        }
        cancel()
    }

    private func finish(_ current: Ticket, outcome: ExportOutcome) {
        phase = .ending
        // Rust accepts or refuses immediately. Never replay, even on refusal.
        if !send(.exportFinish(current.claim, outcome: outcome)) { reset() }
    }

    func cancel() {
        guard let ticket else { return }
        if case .ending = phase { return reset() }
        reset()
        _ = send(.exportCancel(ticket.claim))
    }

    private func reset() {
        ticket = nil
        timeout?.cancel()
        timeout = nil
        releaseCopy()
    }

    private func releaseCopy() {
        presenter.dismiss()
        writing?.cancel()
        writing = nil
        if let copy { Task { await copy.discard() } }
        copy = nil
    }
}
