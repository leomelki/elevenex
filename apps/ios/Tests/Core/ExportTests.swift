import Foundation
import XCTest

@testable import Elevenex

enum ExportFixture {
    static let machine = String(repeating: "a", count: 64)
    static let claim = String(repeating: "b", count: 64)
    static let other = String(repeating: "c", count: 64)
    static let scope = "12345678-9abc-4def-b012-3456789abcde"
    static let report = """
        {"type":"export","event":"offer","claimId":"\(claim)","machineId":"\(machine)","port":41007,
        "scopeId":"\(scope)","source":{"kind":"artefact","taskId":4,"artefactId":"notes","revision":7},
        "label":"../evil.pdf","basename":"report-notes-r7.txt","mime":"text/plain","total":3}
        """
    static let download = """
        {"type":"export","event":"offer","claimId":"\(claim)","machineId":"\(machine)","port":41007,
        "scopeId":"\(scope)","source":{"kind":"download","taskId":4,"origin":null},
        "label":"[Open](https://bad.test)","basename":"download-4.bin","mime":"application/octet-stream","total":3}
        """

    static func event(_ json: String) throws -> ExportEvent {
        guard case .export(let event) = try ConnectEvent.decode(Data(json.utf8)) else { throw MobileError.invalidEvent }
        return event
    }

    static func proposal(_ json: String) throws -> ExportProposal {
        guard case .offer(_, _, _, let proposal) = try event(json).body else { throw MobileError.invalidEvent }
        return proposal
    }

    static func reply(_ event: String, _ details: String, id: String = claim) throws -> ExportEvent {
        try self.event(#"{"type":"export","event":"\#(event)","claimId":"\#(id)",\#(details)}"#)
    }
}

@MainActor
private final class SimulatedFiles: ExportPresenter {
    var decision: ((Bool) -> Void)?
    var result: ((ExportOutcome?) -> Void)?
    var file: URL?
    var isPicking: Bool { result != nil }
    var visible = true

    func review(_ proposal: ExportProposal, decide: @escaping (Bool) -> Void) -> Bool {
        guard visible else { return false }
        decision = decide
        return true
    }

    func pick(_ file: URL, reply: @escaping (ExportOutcome?) -> Void) {
        self.file = file
        result = reply
    }

    func dismiss() {
        decision = nil
        result = nil
        file = nil
    }
}

@MainActor
private final class FilesTrial {
    let panel = SimulatedFiles()
    var ready = true
    var accepting = true
    var commands: [ConnectCommand] = []
    lazy var transfer = ExportTransfer(
        machine: ExportFixture.machine, port: 41007, presenter: panel,
        ready: { [weak self] in self?.ready == true },
        send: { [weak self] command in
            self?.commands.append(command)
            return self?.accepting == true
        }
    )

    func start(total: Int = 3) throws {
        let wire = ExportFixture.download.replacingOccurrences(of: #""total":3"#, with: "\"total\":\(total)")
        transfer.receive(try ExportFixture.event(wire))
        let save = try XCTUnwrap(panel.decision)
        XCTAssertTrue(commands.isEmpty)
        save(true)
        save(true)
        XCTAssertEqual(commands, [.exportClaim(ExportFixture.claim)])
        transfer.receive(try ExportFixture.reply("claimed", "\"total\":\(total)"))
        XCTAssertEqual(commands.last, .exportRead(ExportFixture.claim, offset: 0))
    }

    func chunk(_ data: Data, offset: Int = 0, total: Int = 3) throws {
        let encoded = data.base64EncodedString()
        transfer.receive(try ExportFixture.reply("chunk", """
            "offset":\(offset),"total":\(total),"base64":"\(encoded)"
            """))
    }

    func waitForPicker() async throws -> URL {
        for _ in 0..<200 where panel.file == nil { try await Task.sleep(for: .milliseconds(5)) }
        return try XCTUnwrap(panel.file)
    }
}

final class ExportTests: XCTestCase {
    private typealias Wire = ExportFixture

    func testOnlyOneNewFileURLConfirmsProviderCompletion() throws {
        let source = URL(fileURLWithPath: "/private/copy.txt")
        let saved = URL(fileURLWithPath: "/provider/copy.txt")
        let remote = try XCTUnwrap(URL(string: "https://example.test/receipt"))
        for urls in [[], [source], [remote], [saved, saved], [saved.deletingLastPathComponent()]] {
            XCTAssertEqual(ExportOutcome.receipt(for: urls, copying: source), .unknown)
        }
        XCTAssertEqual(ExportOutcome.receipt(for: [saved], copying: source), .saved)
    }

    func testExactSourcesNamesAndOrigin() throws {
        let report = try Wire.proposal(Wire.report)
        XCTAssertEqual(report.label, "../evil.pdf")
        let hidden = Wire.report.replacingOccurrences(of: "../evil.pdf", with: #"proof\u00ad.pdf"#)
        XCTAssertEqual(try Wire.proposal(hidden).label, "proof\u{fffd}.pdf")
        XCTAssertEqual(report.basename, "report-notes-r7.txt")
        guard case .report("notes", 7) = report.source,
            case .download(nil) = try Wire.proposal(Wire.download).source else { return XCTFail("Source lost") }
        for site in ["https://example.test", "http://127.0.0.1:8080", "https://[::1]:443", "https://xn--bcher-kva.test"] {
            let item = try Wire.proposal(Wire.download.replacingOccurrences(of: "null", with: "\"\(site)\""))
            guard case .download(let origin) = item.source else { return XCTFail("Expected download") }
            XCTAssertEqual(origin, site)
        }
        for site in ["", "file://local", "HTTPS://example.test", "https://a/b", "http://a/",
            "https://a:70000", "http://a:080", "https://a?b", "https://a#b", "http://user@a",
            "https://a%2fb", "https://bad.test\\u202e", "https://" + String(repeating: "a", count: 300)] {
            XCTAssertThrowsError(try Wire.event(Wire.download.replacingOccurrences(of: "null", with: "\"\(site)\"")))
        }
        for (from, to) in [
            (#","origin":null"#, ""), ("null", "false"), ("download-4.bin", "../download-4.bin"),
            ("download-4.bin", "download-5.bin"), ("application/octet-stream", "text/plain"),
            (#""total":3"#, #""total":33554433"#), (#""total":3"#, #""total":0"#),
        ] {
            XCTAssertThrowsError(try Wire.event(Wire.download.replacingOccurrences(of: from, with: to)))
        }
    }

    func testMalformedAndAmbiguousOffersFailClosed() throws {
        for (from, to) in [
            (Wire.claim, Wire.claim.uppercased()), (Wire.machine, "a"), (Wire.scope, Wire.scope.uppercased()),
            ("-4def-", "-7def-"), ("-b012-", "-f012-"), ("41007", "0"), ("41007", "65536"),
            ("41007", "41007.0"), ("41007", "41007,\"port\":41007"),
            ("notes", "../escape"), ("notes", "-bad"), ("notes", "UPPER"), ("notes", "x%2ftxt"),
            ("notes", String(repeating: "x", count: 65)), ("report-notes", "/report-notes"),
            ("r7.txt", "r8.txt"), ("text/plain", "text/html"), ("artefact\"", "html\""),
            (#""taskId":4"#, #""taskId":9007199254740992"#), (#""revision":7"#, #""revision":0"#),
            (#""revision":7"#, #""revision":7,"extra":null"#), (#""total":3"#, #""total":524289"#),
            (#""total":3"#, #""total":3,"path":"a""#), ("../evil.pdf", #"\u202e"#),
            ("../evil.pdf", #"\nSave"#), ("../evil.pdf", " "), ("../evil.pdf", String(repeating: "x", count: 121)),
        ] {
            XCTAssertThrowsError(try Wire.event(Wire.report.replacingOccurrences(of: from, with: to)), from)
        }
        for bad in ["A", "A===", "AR==", "AA", "AA== ", "AA-_", "AAAA", "AAAAAA=="] {
            XCTAssertThrowsError(try Wire.reply("chunk", #""offset":0,"total":1,"base64":"\#(bad)""#))
        }
        XCTAssertThrowsError(try Wire.reply("chunk", #""offset":1,"total":2,"base64":"AA==""#))
        XCTAssertThrowsError(try Wire.reply("claimed", #""total":0"#))
        XCTAssertThrowsError(try Wire.reply("ended", #""status":"pending""#))
    }

    @MainActor
    func testSequentialOpaqueCopyAndSingleProviderReceipt() async throws {
        let trial = FilesTrial()
        defer { trial.transfer.cancel() }
        let block = Data(repeating: 0xff, count: 196_608)
        let tail = Data([0, 0x80, 255])
        let total = block.count + tail.count
        try trial.start(total: total)
        try trial.chunk(block, total: total)
        XCTAssertEqual(trial.commands.count, 2)
        for _ in 0..<200 where trial.commands.count == 2 { try await Task.sleep(for: .milliseconds(5)) }
        XCTAssertEqual(trial.commands.last, .exportRead(Wire.claim, offset: block.count))
        XCTAssertNil(trial.panel.file)
        try trial.chunk(tail, offset: block.count, total: total)
        let file = try await trial.waitForPicker()
        XCTAssertEqual(file.lastPathComponent, "download-4.bin")
        XCTAssertEqual(try Data(contentsOf: file), block + tail)
        XCTAssertEqual(trial.commands.count, 3)
        let reply = try XCTUnwrap(trial.panel.result)
        trial.ready = false
        trial.transfer.interrupt(locked: false)
        reply(.saved)
        reply(.failed)
        XCTAssertEqual(trial.commands.count, 3)
        trial.ready = true
        trial.transfer.resume()
        XCTAssertEqual(trial.commands.last, .exportFinish(Wire.claim, outcome: .saved))
        XCTAssertTrue(trial.transfer.busy)
        trial.transfer.receive(try Wire.reply("ended", #""status":"saved""#))
        XCTAssertFalse(trial.transfer.busy)
        try await assertRemoved(file)
    }

    @MainActor
    private func assertRemoved(_ file: URL) async throws {
        let directory = file.deletingLastPathComponent()
        for _ in 0..<200 where FileManager.default.fileExists(atPath: directory.path) {
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: directory.path))
    }

    @MainActor
    func testProviderFailureDismissalLockAndRevocationDiscardOnlyOurCopy() async throws {
        for action in ["cancel", "failed", "unknown", "locked", "expired"] {
            let trial = FilesTrial()
            defer { trial.transfer.cancel() }
            try trial.start()
            try trial.chunk(Data([0, 42, 0xff]))
            let file = try await trial.waitForPicker()
            let reply = try XCTUnwrap(trial.panel.result)
            switch action {
            case "expired":
                trial.transfer.receive(try Wire.reply("ended", #""status":"unknown""#))
                XCTAssertEqual(trial.commands.count, 2)
            case "locked":
                trial.transfer.interrupt(locked: true)
                XCTAssertEqual(trial.commands.last, .exportCancel(Wire.claim))
            case "cancel":
                reply(nil)
                XCTAssertEqual(trial.commands.last, .exportCancel(Wire.claim))
            default:
                let status = try XCTUnwrap(ExportOutcome(rawValue: action))
                reply(status)
                XCTAssertEqual(trial.commands.last, .exportFinish(Wire.claim, outcome: status))
            }
            let commands = trial.commands
            reply(.saved)
            XCTAssertEqual(trial.commands, commands)
            try await assertRemoved(file)
        }
    }

    @MainActor
    func testWrongOwnerStaleConfirmationAndRefusal() throws {
        for wire in [Wire.report.replacingOccurrences(of: Wire.machine, with: Wire.other),
            Wire.report.replacingOccurrences(of: "41007", with: "41008")] {
            let trial = FilesTrial()
            trial.transfer.receive(try Wire.event(wire))
            XCTAssertNil(trial.panel.decision)
            XCTAssertEqual(trial.commands, [.exportCancel(Wire.claim)])
        }
        let trial = FilesTrial()
        trial.transfer.receive(try Wire.event(Wire.report))
        let old = try XCTUnwrap(trial.panel.decision)
        old(false)
        let replacement = Wire.report.replacingOccurrences(of: Wire.claim, with: Wire.other)
            .replacingOccurrences(of: "12345678-", with: "22345678-")
        trial.transfer.receive(try Wire.event(replacement))
        old(true)
        trial.transfer.receive(try Wire.reply("ended", #""status":"cancelled""#))
        XCTAssertEqual(trial.commands, [.exportCancel(Wire.claim)])
        trial.accepting = false
        trial.panel.decision?(true)
        XCTAssertEqual(trial.commands, [.exportCancel(Wire.claim), .exportClaim(Wire.other)])
        XCTAssertFalse(trial.transfer.busy)
        XCTAssertNil(trial.panel.decision)
    }

    @MainActor
    func testBusyPresenterWrongClaimedTotalAndReadRefusalStopBeforeWriting() throws {
        for action in ["busy", "refused", "total"] {
            let trial = FilesTrial()
            trial.panel.visible = action != "busy"
            trial.transfer.receive(try Wire.event(Wire.report))
            if action != "busy" {
                trial.panel.decision?(true)
                trial.accepting = action != "refused"
                trial.transfer.receive(try Wire.reply("claimed", action == "total" ? #""total":4"# : #""total":3"#))
            }
            if action == "refused" {
                XCTAssertEqual(trial.commands, [.exportClaim(Wire.claim), .exportRead(Wire.claim, offset: 0)])
            } else {
                XCTAssertEqual(trial.commands.last, .exportCancel(Wire.claim))
            }
            XCTAssertFalse(trial.transfer.busy)
            XCTAssertNil(trial.panel.file)
        }
    }

    @MainActor
    func testOldPickerCannotFinishReplacementAndRefusedFinishIsNeverReplayed() async throws {
        let trial = FilesTrial()
        try trial.start()
        try trial.chunk(Data([0, 1, 2]))
        let file = try await trial.waitForPicker()
        let previous = try XCTUnwrap(trial.panel.result)
        trial.transfer.receive(try Wire.reply("ended", #""status":"unknown""#))
        let replacement = Wire.report.replacingOccurrences(of: Wire.claim, with: Wire.other)
        trial.transfer.receive(try Wire.event(replacement))
        previous(.saved)
        XCTAssertTrue(trial.transfer.busy)
        XCTAssertEqual(trial.commands.count, 2)
        trial.panel.decision?(true)
        trial.transfer.receive(try Wire.reply("claimed", #""total":3"#, id: Wire.other))
        trial.transfer.receive(try Wire.reply("chunk", #""offset":0,"total":3,"base64":"YWIh""#, id: Wire.other))
        let next = try await trial.waitForPicker()
        XCTAssertEqual(try Data(contentsOf: next), Data("ab!".utf8))
        XCTAssertEqual(next.lastPathComponent, "report-notes-r7.txt")
        previous(.saved)
        trial.accepting = false
        let finish = try XCTUnwrap(trial.panel.result)
        finish(.unknown)
        finish(.saved)
        trial.transfer.resume()
        XCTAssertFalse(trial.transfer.busy)
        XCTAssertEqual(trial.commands.count, 5)
        XCTAssertEqual(trial.commands.last, .exportFinish(Wire.other, outcome: .unknown))
        try await assertRemoved(file)
        try await assertRemoved(next)
    }

    @MainActor
    func testInterruptedWriteMismatchedClaimOffsetTotalAndDuplicateChunk() async throws {
        for action in ["interrupt", "duplicate", "wrongClaim", "offset", "total", "replacement"] {
            let trial = FilesTrial()
            try trial.start(total: action == "offset" ? 196_609 : 3)
            switch action {
            case "wrongClaim":
                trial.transfer.receive(try Wire.reply("chunk", #""offset":0,"total":3,"base64":"AAAA""#, id: Wire.other))
            case "total":
                try trial.chunk(Data([1, 2]), total: 2)
            case "offset":
                try trial.chunk(Data([1]), offset: 196_608, total: 196_609)
            case "replacement":
                trial.transfer.receive(try Wire.event(Wire.report))
            default:
                try trial.chunk(Data([1, 2, 3]))
                if action == "duplicate" { try trial.chunk(Data([1, 2, 3])) }
                else { trial.transfer.interrupt(locked: false) }
            }
            await Task.yield()
            XCTAssertFalse(trial.transfer.busy)
            XCTAssertNil(trial.panel.result)
            XCTAssertEqual(trial.commands.last, .exportCancel(Wire.claim))
        }
    }

    func testInterruptedPartialCopyRejectsAnotherFirstBlockAndPreservesUnrelatedFiles() async throws {
        let manager = FileManager.default
        let root = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try manager.createDirectory(at: root, withIntermediateDirectories: false)
        defer { try? manager.removeItem(at: root) }
        let wire = Wire.download.replacingOccurrences(of: #""total":3"#, with: #""total":196609"#)
        let proposal = try Wire.proposal(wire)
        let partial = ExportCopy(proposal, in: root)
        let block = Data(repeating: 0xab, count: 196_608)
        let incomplete = try await partial.append(block, offset: 0)
        XCTAssertNil(incomplete)
        do {
            _ = try await partial.append(block, offset: 0)
            XCTFail("Accepted duplicate first chunk")
        } catch {}
        let folder = try XCTUnwrap(manager.contentsOfDirectory(at: root, includingPropertiesForKeys: nil).first)
        let own = folder.appendingPathComponent(proposal.basename)
        let unrelated = folder.appendingPathComponent("keep.txt")
        try Data("keep".utf8).write(to: unrelated)
        XCTAssertEqual(try Data(contentsOf: own), block)
        await partial.discard()
        ExportCopy.removeAbandoned(in: root)
        XCTAssertFalse(manager.fileExists(atPath: own.path))
        XCTAssertEqual(try Data(contentsOf: unrelated), Data("keep".utf8))
    }

    func testExclusiveTemporaryOwnershipAndAbandonedCleanup() async throws {
        let manager = FileManager.default
        let root = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try manager.createDirectory(at: root, withIntermediateDirectories: false)
        defer { try? manager.removeItem(at: root) }
        let proposal = try Wire.proposal(Wire.report)
        let first = ExportCopy(proposal, in: root)
        let second = ExportCopy(proposal, in: root)
        let bytes = Data("abc".utf8)
        let one = try await first.append(bytes, offset: 0)
        let two = try await second.append(bytes, offset: 0)
        let file = try XCTUnwrap(one)
        let other = try XCTUnwrap(two)
        XCTAssertNotEqual(file, other)
        XCTAssertEqual(file.lastPathComponent, "report-notes-r7.txt")
        #if os(iOS)
            for url in [file, file.deletingLastPathComponent()] {
                XCTAssertEqual(try url.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
                let attrs = try manager.attributesOfItem(atPath: url.path)
                XCTAssertEqual(attrs[.protectionKey] as? FileProtectionType, .complete)
            }
        #endif
        await first.discard()
        XCTAssertFalse(manager.fileExists(atPath: file.path))
        XCTAssertEqual(try Data(contentsOf: other), bytes)
        do {
            _ = try await first.append(bytes, offset: 0)
            XCTFail("Discarded copy reopened")
        } catch {}
        let external = root.appendingPathComponent("unrelated", isDirectory: true)
        try manager.createDirectory(at: external, withIntermediateDirectories: false)
        let keep = external.appendingPathComponent(proposal.basename)
        try bytes.write(to: keep)
        let link = root.appendingPathComponent("Elevenex-Export-" + UUID().uuidString)
        try manager.createSymbolicLink(at: link, withDestinationURL: external)
        ExportCopy.removeAbandoned(in: root)
        XCTAssertFalse(manager.fileExists(atPath: other.path))
        XCTAssertEqual(try Data(contentsOf: keep), bytes)
        XCTAssertEqual(try manager.destinationOfSymbolicLink(atPath: link.path), external.path)
    }
}
