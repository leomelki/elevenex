import UIKit
import WebKit
import XCTest

@testable import Elevenex

/// Hosted by the iOS app. No gateway, credentials or network requests required.
final class PhoneIntegrationTests: XCTestCase {
    @MainActor
    func testNativeAssetsAndLocalFontsLoad() {
        for name in ["InstrumentSans-Regular", "InstrumentSans-SemiBold", "GeistMono-Regular"] {
            XCTAssertNotNil(UIFont(name: name, size: 16), name)
        }
        XCTAssertNotNil(UIColor(named: "Surface"))
        XCTAssertNotNil(UIImage(named: "Mark"))
    }

    @MainActor
    func testFirstLaunchAndUnavailableDirectoryNeverOpenAWebsite() throws {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = DirectoryFile(folder: folder)
        let model = PhoneModel(file: file)
        model.becameActive()
        XCTAssertTrue(model.showingMachines)
        XCTAssertNil(model.workspace)
        XCTAssertThrowsError(try model.save(address: "http://example.invalid", name: "", editing: nil))
        XCTAssertTrue(model.directory.machines.isEmpty)

        try file.save(MachineDirectory())
        let values = try folder.resourceValues(forKeys: [.isExcludedFromBackupKey])
        XCTAssertEqual(values.isExcludedFromBackup, true)
        try Data("broken".utf8).write(to: folder.appending(path: "machines.json"))
        let damaged = PhoneModel(file: file)
        damaged.becameActive()
        XCTAssertTrue(damaged.readFailed)
        XCTAssertNil(damaged.workspace)
        XCTAssertThrowsError(try damaged.save(address: "https://example.invalid", name: "", editing: nil))
    }

    @MainActor
    func testProtectedColdReturnDoesNotContactRememberedMachine() throws {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = DirectoryFile(folder: folder)
        var directory = MachineDirectory()
        let machine = try directory.add(origin: MachineOrigin("https://example.invalid"), name: "Mac")
        try directory.remember(machine.id)
        directory.requiresUnlock = true
        try file.save(directory)
        let model = PhoneModel(file: file)
        model.becameActive()
        XCTAssertTrue(model.protection.locked)
        XCTAssertNil(model.workspace)
        model.showMachines()
        XCTAssertTrue(model.protection.covered)
        model.background()
        model.becameActive()
        XCTAssertTrue(model.protection.covered)
        XCTAssertNil(model.workspace)
    }

    @MainActor
    func testHomeScreenShortcutCanClearOneMachineWithoutOpeningIt() async throws {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = DirectoryFile(folder: folder)
        var saved = MachineDirectory()
        let first = try saved.add(origin: MachineOrigin("https://example.invalid"), name: "One")
        let other = try saved.add(origin: MachineOrigin("https://example.invalid:8443"), name: "Two")
        try saved.remember(first.id)
        try file.save(saved)

        let model = PhoneModel(file: file, openMachines: true)
        model.becameActive()
        XCTAssertNil(model.workspace)
        XCTAssertNil(try file.read().resumeID)
        await model.clear(first, removing: false)
        XCTAssertEqual(try file.read().machines, [first, other])
        await model.clear(first, removing: true)
        XCTAssertEqual(try file.read().machines, [other])
        XCTAssertNil(model.workspace)
    }

    @MainActor
    func testPickerReturnKeepsOneWorkspaceAndRejectsLateCallbacks() throws {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = DirectoryFile(folder: folder)
        var saved = MachineDirectory()
        let first = try saved.add(origin: MachineOrigin("https://one.invalid"), name: "")
        let other = try saved.add(origin: MachineOrigin("https://two.invalid"), name: "")
        try file.save(saved)
        let model = PhoneModel(file: file)
        defer { model.disconnect() }
        var covered = true
        model.setCover = { covered = $0 }
        // Stay in a single main-actor turn so all preparations are cancelled
        // before any remote load. Exercise the real session ownership boundary.
        model.becameActive()
        XCTAssertFalse(covered)
        model.open(first)
        let original = try XCTUnwrap(model.workspace)
        let pendingLoad = original.didOpen
        let pendingSwitch = original.showMachines
        model.showMachines()
        model.open(first)
        XCTAssertTrue(model.workspace === original)
        model.showMachines()
        model.open(first, reload: true)
        XCTAssertFalse(model.workspace === original)
        XCTAssertEqual(model.workspace?.machineID, first.id)
        model.showMachines()
        model.open(other)
        pendingLoad?()
        pendingSwitch?()
        XCTAssertFalse(model.showingMachines)
        XCTAssertEqual(model.workspace?.machineID, other.id)
        XCTAssertNil(try file.read().resumeID)
        model.resign()
        XCTAssertTrue(covered)
        XCTAssertFalse(try XCTUnwrap(model.workspace).visible)
        model.becameActive()
        XCTAssertFalse(covered)
    }

    @MainActor
    func testWebKitCompilesRulesAndIsolatesEvenDifferentPortsOnOneHost() async throws {
        var directory = MachineDirectory()
        let first = try directory.add(origin: MachineOrigin("https://example.invalid"), name: "")
        let other = try directory.add(origin: MachineOrigin("https://example.invalid:8443"), name: "")
        let ipv6 = try directory.add(origin: MachineOrigin("https://[::1]:4443"), name: "")
        try await checkProfiles(first, other)
        try await checkConfiguration(ipv6)
        for machine in directory.machines {
            try await WebsiteProfile.erase(machine.id)
        }
        let ids: [UUID] = await withCheckedContinuation { result in
            WKWebsiteDataStore.fetchAllDataStoreIdentifiers { result.resume(returning: $0) }
        }
        for machine in directory.machines { XCTAssertFalse(ids.contains(machine.id)) }
    }

    @MainActor
    private func checkConfiguration(_ machine: Machine) async throws {
        let configuration = try await WebsiteProfile.configuration(for: machine)
        let view = WKWebView(frame: .zero, configuration: configuration)
        let suffix = try XCTUnwrap(configuration.applicationNameForUserAgent)
        XCTAssertTrue(suffix.hasSuffix("ElevenexPhone/1"))
        XCTAssertNil(view.customUserAgent)
        XCTAssertEqual(view.configuration.websiteDataStore.identifier, machine.id)
        XCTAssertFalse(configuration.preferences.javaScriptCanOpenWindowsAutomatically)
        XCTAssertTrue(configuration.userContentController.userScripts.isEmpty)
        XCTAssertFalse(configuration.allowsAirPlayForMediaPlayback)
    }

    @MainActor
    private func checkProfiles(_ first: Machine, _ other: Machine) async throws {
        let a = try await WebsiteProfile.configuration(for: first)
        let b = try await WebsiteProfile.configuration(for: other)
        XCTAssertNotEqual(a.websiteDataStore.identifier, b.websiteDataStore.identifier)
        let cookie = try XCTUnwrap(
            HTTPCookie(properties: [
                .name: "test-session", .value: "test", .domain: first.origin.host, .path: "/", .secure: "TRUE",
            ]))
        await a.websiteDataStore.httpCookieStore.setCookie(cookie)
        let firstCookies = await a.websiteDataStore.httpCookieStore.allCookies()
        let otherCookies = await b.websiteDataStore.httpCookieStore.allCookies()
        XCTAssertEqual(firstCookies.map(\.name), ["test-session"])
        XCTAssertTrue(otherCookies.isEmpty)
    }
}
