import Foundation
import XCTest
#if SWIFT_PACKAGE
    import MobileFixture
#endif

@testable import Elevenex

final class ConnectTests: XCTestCase {
    private let browserCode = "CAFE-0123-4567-89AB"
    private let deviceCode = "F00D-9876-1234-BEEF"
    private let start = "https://connect.elevenex.app/auth/start/" + String(repeating: "A", count: 43)

    private func event(_ text: String) throws -> ConnectEvent {
        try ConnectEvent.decode(Data(text.utf8))
    }

    private func snapshot(_ phase: String, _ details: String = "") throws -> ConnectState {
        let json = #"{"type":"state","phase":"\#(phase)",\#(details)"devices":[]}"#
        guard case .state(let state) = try event(json) else { throw MobileError.invalidEvent }
        return state
    }

    func testProtectedSettingsSurviveUpgradeWithoutImportingAnAddress() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = DirectoryFile(folder: folder)
        XCTAssertFalse(try file.requiresUnlock())
        try file.prepare()
        let settings = folder.appendingPathComponent("machines.json")
        try Data(#"{"machines":[{"origin":"https://unused.invalid"}],"requiresUnlock":true}"#.utf8)
            .write(to: settings)
        XCTAssertTrue(try file.requiresUnlock())
        try file.save(requiresUnlock: false)
        XCTAssertFalse(try file.requiresUnlock())
        XCTAssertFalse(try String(contentsOf: settings, encoding: .utf8).contains("origin"))
        for bytes in [Data(), Data("{}".utf8), Data(repeating: 32, count: 65_537)] {
            try bytes.write(to: settings)
            XCTAssertThrowsError(try file.requiresUnlock())
        }
    }

    func testOnlyExactBrowserStartIsAcceptedAndOnlyAfterShowingItsCode() throws {
        for raw in [
            start + "?x", start + "#", start + "a", start + "/", String(start.dropLast()),
            start.replacingOccurrences(of: "https://", with: "http://"),
            start.replacingOccurrences(of: ".app/", with: ".app@other/"),
            start.replacingOccurrences(of: "start/", with: "start/%"),
        ] {
            XCTAssertThrowsError(try event(#"{"type":"browser","url":"\#(raw)"}"#))
        }
        guard case .browser(let url) = try event(#"{"type":"browser","url":"\#(start)"}"#) else {
            return XCTFail("Missing browser event")
        }
        var flow = ConnectFlow()
        flow.update(try snapshot("signed-out"))
        flow.offer(url)
        XCTAssertFalse(flow.browserReady)
        XCTAssertEqual(flow.signIn(.google, name: "iPhone"), .signIn(.google, name: "iPhone"))
        XCTAssertNil(flow.signIn(.github, name: "iPhone"))
        flow.offer(url)
        XCTAssertNil(flow.takeBrowserURL(code: browserCode))
        flow.update(try snapshot("signing-in", #""code":"\#(browserCode)","#))
        XCTAssertTrue(flow.browserReady)
        XCTAssertNil(flow.takeBrowserURL(code: deviceCode))
        XCTAssertEqual(flow.takeBrowserURL(code: browserCode), url)
        flow.offer(url)
        XCTAssertNil(flow.takeBrowserURL(code: browserCode))
        XCTAssertEqual(flow.signOut(), .signOut)
        flow.offer(url)
        XCTAssertNil(flow.takeBrowserURL(code: browserCode))
        XCTAssertNil(flow.signOut())
    }

    func testConfirmationIsAnExplicitSeparateStepAndDoesNotGrantAccess() throws {
        var flow = ConnectFlow()
        flow.update(try snapshot("signing-in", #""code":"\#(browserCode)","#))
        XCTAssertNil(flow.confirm(browserCode))
        let pending = try snapshot("pending", #""code":"\#(deviceCode)","confirmed":false,"#)
        flow.update(pending)
        XCTAssertNil(flow.waiting)
        XCTAssertNil(flow.confirm(browserCode))
        XCTAssertEqual(flow.confirm(deviceCode), .confirm(code: deviceCode))
        flow.update(pending)
        XCTAssertNil(flow.confirm(deviceCode))
        flow.update(try snapshot("pending", #""code":"\#(deviceCode)","confirmed":true,"#))
        XCTAssertNil(flow.confirm(deviceCode))
        XCTAssertFalse(try XCTUnwrap(flow.state).enrolled)
    }

    func testPresenceAndReviewAreBoundToACurrentAccountDeviceAndCode() throws {
        let wire = """
            {"type":"state","phase":"online","account":"github:42","devices":[
            {"id":"a","name":"Phone","code":"AAAA-FFFF-2222-1111","host":null,"local":true,"pending":false,"online":false},
            {"id":"b","name":"Mac","code":"BBBB-FFFF-2222-1111","host":"desktop","local":false,"pending":false,"online":true},
            {"id":"c","name":"Lab","code":"CCCC-FFFF-2222-1111","host":"server","local":false,"pending":false,"online":false},
            {"id":"d","name":"New","code":"DDDD-FFFF-2222-1111","host":null,"local":false,"pending":true,"online":false},
            {"id":"e","name":"Other","code":"EEEE-FFFF-2222-1111","host":null,"local":false,"pending":false,"online":true}
            ]}
            """
        guard case .state(let state) = try event(wire) else { return XCTFail("Missing state") }
        XCTAssertEqual(state.machines.map(\.id), ["b", "c"])
        XCTAssertEqual(state.devices.filter(state.canOpen).map(\.id), ["b"])
        let pending = state.devices[3]
        let review = DeviceReview(account: state.account, device: pending)
        var flow = ConnectFlow()
        flow.update(state)
        flow.account()
        XCTAssertNil(flow.decide(.approve, review: review))
        flow.review(state.devices[0])
        XCTAssertEqual(flow.page, .account)
        for changed in [
            wire.replacingOccurrences(of: "DDDD", with: "ABCD"),
            wire.replacingOccurrences(of: "github:42", with: "github:43"),
            wire.replacingOccurrences(of: #""phase":"online""#, with: #""phase":"offline""#),
        ] {
            flow.review(pending)
            XCTAssertEqual(flow.page, .review(review))
            guard case .state(let next) = try event(changed) else { return XCTFail("Missing update") }
            flow.update(next)
            XCTAssertNil(flow.decide(.approve, review: review))
            XCTAssertNil(flow.decide(.revoke, review: review))
            flow.update(state)
            flow.account()
        }
        flow.review(pending)
        XCTAssertEqual(flow.decide(.approve, review: review), .approve(id: pending.id, code: pending.code))
        XCTAssertNil(flow.decide(.approve, review: review))
        let member = state.devices[4]
        let memberReview = DeviceReview(account: state.account, device: member)
        var revoke = ConnectFlow()
        revoke.update(state)
        revoke.account()
        revoke.review(member)
        XCTAssertNil(revoke.decide(.approve, review: memberReview))
        XCTAssertEqual(revoke.decide(.revoke, review: memberReview), .revoke(id: member.id, code: member.code))
        revoke.update(state)
        XCTAssertNil(revoke.signOut())
        revoke.reviewSignOut()
        XCTAssertEqual(revoke.signOut(), .signOut)
    }

    func testMalformedStoreCannotEraseSecretsOrOpenAWorkspace() throws {
        for value in [
            #"{"type":"store","id":9}"#, #"{"type":"store","id":-1,"value":null}"#,
            #"{"type":"store","id":1,"value":"bad\u0000suffix"}"#,
            #"{"type":"state","phase":"online","devices":null}"#,
            #"{"type":"state","phase":"pending","code":"untrusted","devices":[]}"#,
            #"{"type":"workspace","id":"a","name":"Mac","port":0,"launch":"\#(String(repeating:"0",count:64))"}"#,
            #"{"type":"workspace","id":"a","name":"Mac","port":65536,"launch":"x"}"#,
            #"{"type":"workspace","id":"a","name":"Mac","port":8080,"launch":"\#(String(repeating:"A",count:64))"}"#,
            #"{"type":"unknown"}"#,
        ] {
            XCTAssertThrowsError(try event(value))
        }
        guard case .store(42, nil) = try event(#"{"type":"store","id":42,"value":null}"#) else {
            return XCTFail("Explicit deletion lost")
        }
    }

    func testCommandWireFormat() throws {
        let claim = ExportFixture.claim
        let commands: [(ConnectCommand, String)] = [
            (.signIn(.github, name: "iPad"), #"{"type":"sign-in","provider":"github","name":"iPad"}"#),
            (.confirm(code: deviceCode), #"{"type":"confirm","code":"\#(deviceCode)"}"#),
            (.approve(id: "a", code: deviceCode), #"{"type":"approve","id":"a","code":"\#(deviceCode)"}"#),
            (.revoke(id: "b", code: deviceCode), #"{"type":"revoke","id":"b","code":"\#(deviceCode)"}"#),
            (.open(id: "b"), #"{"type":"open","id":"b"}"#),
            (.open(id: "b", exports: true), #"{"type":"open","id":"b","exports":true}"#),
            (.exportClaim(claim), #"{"type":"export-claim","claimId":"\#(claim)"}"#),
            (.exportRead(claim, offset: 196608), #"{"type":"export-read","claimId":"\#(claim)","offset":196608}"#),
            (.exportCancel(claim), #"{"type":"export-cancel","claimId":"\#(claim)"}"#),
            (.exportFinish(claim, outcome: .saved), #"{"type":"export-finish","claimId":"\#(claim)","outcome":"saved"}"#),
            (.exportFinish(claim, outcome: .failed), #"{"type":"export-finish","claimId":"\#(claim)","outcome":"failed"}"#),
            (.exportFinish(claim, outcome: .unknown), #"{"type":"export-finish","claimId":"\#(claim)","outcome":"unknown"}"#),
            (.stored(id: 7, ok: false), #"{"type":"stored","id":7,"ok":false}"#),
            (.refresh, #"{"type":"refresh"}"#), (.disconnect, #"{"type":"disconnect"}"#),
            (.signOut, #"{"type":"sign-out"}"#),
        ]
        for (command, expected) in commands {
            let actual = try JSONSerialization.jsonObject(with: JSONEncoder().encode(command)) as? NSDictionary
            XCTAssertEqual(actual, try JSONSerialization.jsonObject(with: Data(expected.utf8)) as? NSDictionary)
        }
    }

    #if SWIFT_PACKAGE
        @MainActor
        func testRealBindingDrainsEventsPersistsBeforeAckAndFailsClosed() async throws {
            let client = MobileClient(profile: FileManager.default.temporaryDirectory, vault: FixtureVault())
            defer { client.close() }
            var receivedState = false
            var receivedChunk = false
            var failed = false
            client.start { event in
                switch event {
                case .state(let state):
                    receivedState = state.phase == .signedOut
                    XCTAssertTrue(client.send(.refresh))
                    XCTAssertFalse(client.send(.signOut))
                case .export(let event):
                    guard case .chunk(0, 196608, let bytes) = event.body else { return XCTFail("Unexpected event") }
                    receivedChunk = bytes == Data(repeating: 0, count: 196608)
                case nil:
                    failed = true
                default:
                    XCTFail("Store event leaked")
                }
            }
            for _ in 0..<200 where !failed || fixture_closes() == 0 {
                try await Task.sleep(for: .milliseconds(10))
            }
            XCTAssertTrue(receivedState)
            XCTAssertTrue(receivedChunk)
            XCTAssertTrue(failed)
            client.close()
            XCTAssertFalse(client.send(.refresh))
            XCTAssertEqual(fixture_stores(), 3)
            XCTAssertEqual(fixture_frees(), 5)
            XCTAssertEqual(fixture_closes(), 1)
            XCTAssertEqual(fixture_failures(), 0)
        }
    #endif
}

#if SWIFT_PACKAGE
    private struct FixtureVault: ConnectVault {
        func read() throws -> String? { "opaque-start" }
        func write(_ value: String?) throws {
            switch fixture_stores() {
            case 0 where value == "opaque-next", 1 where value == nil:
                return
            default:
                throw MobileError.unavailable
            }
        }
    }
#endif
