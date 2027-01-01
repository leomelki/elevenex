import SwiftUI
import UIKit
import WebKit
import XCTest

@testable import Elevenex

/// Hosted by the iOS app. The injected command recorder has no transport.
@MainActor
private final class RecordedClient: ConnectClient {
    var receive: (@MainActor @Sendable (ConnectEvent?) -> Void)?
    var commands: [ConnectCommand] = []
    var accepting = true
    var started = 0

    func start(_ receive: @escaping @MainActor @Sendable (ConnectEvent?) -> Void) {
        started += 1
        self.receive = receive
    }

    func send(_ command: ConnectCommand) -> Bool {
        commands.append(command)
        return accepting
    }

    func close() { receive = nil }

    func deliver(_ json: String) throws {
        receive?(try ConnectEvent.decode(Data(json.utf8)))
    }
}

final class PhoneIntegrationTests: XCTestCase {
    private let folder = URL.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
    private let directory = """
        {"type":"state","phase":"online","account":"google:42","devices":[
        {"id":"a","name":"Mac","code":"ABCD-1234-EF12-4321","host":"desktop","local":false,"pending":false,"online":true},
        {"id":"b","name":"Lab","code":"ABCD-1234-EF12-4322","host":"server","local":false,"pending":false,"online":true},
        {"id":"c","name":"New","code":"ABCD-1234-EF12-4323","host":null,"local":false,"pending":true,"online":false}
        ]}
        """

    override func tearDown() {
        try? FileManager.default.removeItem(at: folder)
        super.tearDown()
    }

    @MainActor
    private func phone(_ client: RecordedClient) -> PhoneModel {
        PhoneModel(file: DirectoryFile(folder: folder), client: client) { _ in
            XCTFail("Unexpected browser open")
            return false
        }
    }

    @MainActor
    func testNativeAssetsAndLocalFontsLoad() {
        for name in ["InstrumentSans-Regular", "InstrumentSans-SemiBold", "GeistMono-Regular"] {
            XCTAssertNotNil(UIFont(name: name, size: 16), name)
        }
        XCTAssertNotNil(UIColor(named: "Surface"))
        XCTAssertNotNil(UIImage(named: "Mark"))
        for style in [UIUserInterfaceStyle.light, .dark] {
            let traits = UITraitCollection(userInterfaceStyle: style)
            for name in ["Google", "GitHub"] {
                let image = UIImage(named: name, in: .main, compatibleWith: traits)
                XCTAssertNotNil(image, name)
                XCTAssertEqual(image?.renderingMode, .alwaysOriginal, name)
            }
        }
    }

    @MainActor
    func testLockedAndDamagedStartupNeverStartTheRuntime() throws {
        let file = DirectoryFile(folder: folder)
        try file.save(requiresUnlock: true)
        for directory in [folder, file.profile] {
            let values = try directory.resourceValues(forKeys: [.isExcludedFromBackupKey])
            XCTAssertEqual(values.isExcludedFromBackup, true)
            let attributes = try FileManager.default.attributesOfItem(atPath: directory.path)
            XCTAssertEqual(attributes[.protectionKey] as? FileProtectionType, .complete)
        }
        let client = RecordedClient()
        let locked = phone(client)
        locked.becameActive()
        XCTAssertTrue(locked.protection.covered)
        locked.signIn(.google, name: "iPhone")
        locked.disconnect()
        try Data("broken".utf8).write(to: folder.appending(path: "machines.json"))
        let damaged = phone(client)
        damaged.becameActive()
        XCTAssertTrue(damaged.readFailed)
        damaged.signIn(.google, name: "iPhone")
        XCTAssertEqual(client.started, 0)
        XCTAssertTrue(client.commands.isEmpty)
        damaged.disconnect()
    }

    @MainActor
    func testBrowserNeedsAnExplicitTapAndApprovalCannotCrossBackground() async throws {
        let client = RecordedClient()
        var visits = 0
        let model = PhoneModel(file: DirectoryFile(folder: folder), client: client) { _ in
            visits += 1
            return true
        }
        defer { model.disconnect() }
        model.becameActive()
        try client.deliver(#"{"type":"state","phase":"signed-out","devices":[]}"#)
        model.signIn(.github, name: "iPad")
        let path = "https://connect.elevenex.app/auth/start/" + String(repeating: "A", count: 43)
        try client.deliver(#"{"type":"browser","url":"\#(path)"}"#)
        model.browse(code: "CAFE-0123-4567-89AB")
        try client.deliver(#"{"type":"state","phase":"signing-in","code":"CAFE-0123-4567-89AB","devices":[]}"#)
        await Task.yield()
        XCTAssertEqual(visits, 0)
        model.browse(code: "CAFE-0123-4567-89AB")
        model.browse(code: "CAFE-0123-4567-89AB")
        for _ in 0..<20 where visits == 0 { await Task.yield() }
        XCTAssertEqual(visits, 1)
        try client.deliver(directory)
        let device = try XCTUnwrap(model.flow.state?.devices.last)
        model.account()
        model.review(device)
        guard case .review(let review) = model.flow.page else { return XCTFail("Review missing") }
        model.background()
        model.decide(.approve, review: review)
        model.becameActive()
        model.decide(.approve, review: review)
        XCTAssertEqual(client.commands, [.signIn(.github, name: "iPad"), .refresh])
        model.review(device)
        model.decide(.approve, review: review)
        XCTAssertEqual(client.commands.last, .approve(id: device.id, code: device.code))
    }

    @MainActor
    func testSwitchReloadAndStaleCallbacksNeverReuseALaunch() throws {
        // Stay in a single main-actor turn. All preparation tasks are cancelled
        // before any WebKit request and no listener or device is needed.
        let client = RecordedClient()
        let model = phone(client)
        defer { model.disconnect() }
        var covered = true
        model.setCover = { covered = $0 }
        model.becameActive()
        XCTAssertFalse(covered)
        try client.deliver(directory)
        let first = try XCTUnwrap(model.flow.state?.machines.first)
        let second = try XCTUnwrap(model.flow.state?.machines.last)
        model.open(first)
        model.open(first)
        let a = WorkspaceLaunch(id: first.id, name: first.name, port: 41007, launch: String(repeating: "a", count: 64))
        let b = WorkspaceLaunch(id: second.id, name: second.name, port: 41008, launch: String(repeating: "b", count: 64))
        client.receive?(.workspace(a))
        let original = try XCTUnwrap(model.workspace)
        let stale = original.showMachines
        original.reopen?()
        XCTAssertNil(model.workspace)
        XCTAssertFalse(original.visible)
        XCTAssertEqual(client.commands, [.open(id: first.id, exports: true), .disconnect, .open(id: first.id, exports: true)])
        client.receive?(.closed(id: first.id, failed: false))
        XCTAssertEqual(model.opening, first)
        let cancelled = try XCTUnwrap(client.receive)
        model.showMachines()
        try client.deliver(directory)
        model.open(first)
        cancelled(.workspace(a))
        XCTAssertNil(model.workspace)
        model.showMachines()
        try client.deliver(directory)
        model.open(second)
        client.receive?(.workspace(a))
        XCTAssertNil(model.workspace)
        client.receive?(.workspace(b))
        client.receive?(.closed(id: first.id, failed: true))
        stale?()
        XCTAssertEqual(model.workspace?.machineID, second.id)
        model.resign()
        XCTAssertTrue(covered)
        XCTAssertFalse(try XCTUnwrap(model.workspace).visible)
        model.becameActive()
        XCTAssertFalse(covered)
        model.workspace?.showMachines?()
        XCTAssertNil(model.workspace)
        XCTAssertEqual(client.commands.last, .disconnect)
        client.receive?(.workspace(b))
        XCTAssertNil(model.workspace)
    }

    @MainActor
    func testRefusalAndLateEventsCannotReviveOldGeneration() throws {
        let client = RecordedClient()
        let model = phone(client)
        defer { model.disconnect() }
        model.becameActive()
        let previous = try XCTUnwrap(client.receive)
        try client.deliver(directory)
        client.accepting = false
        model.open(try XCTUnwrap(model.flow.state?.machines.first))
        XCTAssertTrue(model.readFailed)
        XCTAssertNil(model.workspace)
        model.readDirectory()
        previous(.workspace(WorkspaceLaunch(id: "a", name: "Mac", port: 41007, launch: String(repeating: "a", count: 64))))
        previous(nil)
        XCTAssertFalse(model.readFailed)
        XCTAssertNil(model.workspace)
        XCTAssertNil(model.flow.state)
        XCTAssertEqual(client.commands, [.open(id: "a", exports: true)])
    }

    @MainActor
    func testNativeFilesRequiresALiveVisibleDocumentAndTheOriginalClient() throws {
        let client = RecordedClient()
        let model = phone(client)
        defer { model.disconnect() }
        model.becameActive()
        let wire = directory.replacingOccurrences(of: #""id":"a""#, with: #""id":"\#(ExportFixture.machine)""#)
        try client.deliver(wire)
        model.open(try XCTUnwrap(model.flow.state?.machines.first))
        let launch = WorkspaceLaunch(
            id: ExportFixture.machine, name: "Mac", port: 41007, launch: String(repeating: "a", count: 64))
        client.receive?(.workspace(launch))
        let workspace = try XCTUnwrap(model.workspace)
        let stale = try XCTUnwrap(workspace.sendExport)
        // No WebKit page has committed in this main-actor turn.
        try client.deliver(ExportFixture.report)
        XCTAssertEqual(client.commands.last, .exportCancel(ExportFixture.claim))
        XCTAssertFalse(workspace.exports.busy)
        try client.deliver(wire.replacingOccurrences(of: #""name":"Mac""#, with: #""name":"Changed""#))
        XCTAssertNil(model.workspace)
        XCTAssertFalse(stale(.exportClaim(ExportFixture.claim)))
        XCTAssertEqual(client.commands.last, .disconnect)
    }

    @MainActor
    func testExportReviewAtNarrowWidthsAndAccessibilitySizes() throws {
        for wire in [ExportFixture.report, ExportFixture.download] {
            let proposal = try ExportFixture.proposal(wire)
            for theme in [ColorScheme.light, .dark] {
                for size in [DynamicTypeSize.large, .accessibility5] {
                    let view = ExportReview(machine: "Mac", proposal: proposal) { _ in
                        XCTFail("Layout must never start a claim")
                    }
                    .environment(\.colorScheme, theme)
                    .dynamicTypeSize(size)
                    let host = UIHostingController(rootView: view)
                    let bounds = host.sizeThatFits(in: CGSize(width: 320, height: 568))
                    XCTAssertGreaterThan(bounds.height, 0)
                    XCTAssertLessThanOrEqual(bounds.width, 320)
                }
            }
        }
    }

    @MainActor
    func testNativeScreensLayOutAtNarrowWidthsInBothThemes() throws {
        let client = RecordedClient()
        let model = phone(client)
        defer { model.disconnect() }
        model.becameActive()
        @MainActor func layout() {
            for theme in [ColorScheme.light, .dark] {
                for type in [DynamicTypeSize.small, .large, .accessibility2, .accessibility5] {
                    let root = PhoneRoot(model: model)
                        .environment(\.colorScheme, theme)
                        .dynamicTypeSize(type)
                    let controller = UIHostingController(rootView: root)
                    let size = controller.sizeThatFits(in: CGSize(width: 320, height: 568))
                    XCTAssertGreaterThan(size.height, 0)
                    XCTAssertLessThanOrEqual(size.width, 320)
                }
            }
        }
        try client.deliver(#"{"type":"state","phase":"signed-out","devices":[]}"#)
        layout()
        try client.deliver(#"{"type":"state","phase":"signing-in","code":"4CE2-178B-6540-AEF2","devices":[]}"#)
        layout()
        try client.deliver(#"{"type":"state","phase":"pending","code":"9B73-42CD-805E-F61A","devices":[]}"#)
        layout()
        try client.deliver(directory)
        layout()
        model.account()
        layout()
        model.review(try XCTUnwrap(model.flow.state?.devices.last))
        layout()
        XCTAssertTrue(client.commands.isEmpty)
    }

    @MainActor
    func testWebKitCompilesRulesAppendsUAAndNeverSharesCookies() async throws {
        let a = try await WebsiteProfile.configuration(for: NavigationPolicy(port: 41007))
        let b = try await WebsiteProfile.configuration(for: NavigationPolicy(port: 41008))
        let view = WKWebView(frame: .zero, configuration: a)
        let suffix = try XCTUnwrap(a.applicationNameForUserAgent)
        XCTAssertTrue(suffix.hasSuffix("ElevenexPhone/1 ElevenexConnect/1"))
        XCTAssertNil(view.customUserAgent)
        XCTAssertFalse(a.websiteDataStore.isPersistent)
        XCTAssertFalse(a.preferences.javaScriptCanOpenWindowsAutomatically)
        XCTAssertTrue(a.userContentController.userScripts.isEmpty)
        XCTAssertFalse(a.allowsAirPlayForMediaPlayback)
        let cookie = try XCTUnwrap(
            HTTPCookie(properties: [.name: "session", .value: "test", .domain: "127.0.0.1", .path: "/"]))
        await a.websiteDataStore.httpCookieStore.setCookie(cookie)
        let firstCookies = await a.websiteDataStore.httpCookieStore.allCookies()
        let otherCookies = await b.websiteDataStore.httpCookieStore.allCookies()
        XCTAssertEqual(firstCookies.map(\.name), ["session"])
        XCTAssertTrue(otherCookies.isEmpty)
    }

    #if targetEnvironment(simulator)
        func testDisposableKeychainRoundTrip() throws {
            let vault = KeychainVault(service: "app.elevenex.phone.tests." + UUID().uuidString)
            defer { try? vault.write(nil) }
            XCTAssertNil(try vault.read())
            try vault.write("fixture-1")
            try vault.write("fixture-2")
            XCTAssertEqual(try vault.read(), "fixture-2")
            try vault.write(nil)
            XCTAssertNil(try vault.read())
        }
    #endif
}
