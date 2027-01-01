import Foundation
import XCTest

@testable import Elevenex

final class LifecycleTests: XCTestCase {
    func testInterruptedUnlockNeverRevealsContent() throws {
        var state = ProtectionState(requiresUnlock: true)
        state.becameActive()
        XCTAssertTrue(state.covered)
        let old = try XCTUnwrap(state.beginAuthentication())
        XCTAssertNil(state.beginAuthentication())
        state.resigned()
        state.enteredBackground(requiresUnlock: true)
        state.becameActive()
        let retry = try XCTUnwrap(state.beginAuthentication())
        XCTAssertFalse(state.finish(old, authenticated: true))
        XCTAssertTrue(state.covered)
        XCTAssertFalse(state.finish(retry, authenticated: false))
        XCTAssertTrue(state.covered)
        let final = try XCTUnwrap(state.beginAuthentication())
        state.resigned()
        XCTAssertTrue(state.finish(final, authenticated: true))
        XCTAssertTrue(state.covered)
        state.becameActive()
        XCTAssertFalse(state.covered)
        state.enteredBackground(requiresUnlock: true)
        XCTAssertTrue(state.locked)
    }

    func testPrivacyCurtainEvenWithoutLock() {
        var state = ProtectionState(requiresUnlock: false)
        XCTAssertTrue(state.covered)
        state.becameActive()
        XCTAssertFalse(state.covered)
        state.resigned()
        XCTAssertTrue(state.covered)
        XCTAssertNil(state.beginAuthentication())
        state.enteredBackground(requiresUnlock: false)
        state.becameActive()
        XCTAssertFalse(state.covered)
    }

    func testRestorationRetriesOnlyAnUnopenedVisibleMachineOnce() {
        var connection = ConnectionState()
        connection.loading()
        connection.failed(.offline)
        connection.networkChanged(online: true)
        XCTAssertFalse(connection.shouldReconnect(visible: true))
        connection.networkChanged(online: false)
        connection.networkChanged(online: true)
        XCTAssertFalse(connection.shouldReconnect(visible: false))
        XCTAssertTrue(connection.shouldReconnect(visible: true))
        XCTAssertFalse(connection.shouldReconnect(visible: true))
        connection.completed()
        connection.networkChanged(online: false)
        connection.networkChanged(online: true)
        XCTAssertFalse(connection.shouldReconnect(visible: true))
        XCTAssertTrue(connection.hasPage)
    }

    func testPreviouslyOpenedDocumentLivesUntilReplacementCommits() {
        var connection = ConnectionState()
        connection.completed()
        connection.loading()
        XCTAssertTrue(connection.hasPage)
        connection.completed()
        XCTAssertEqual(connection.phase, .ready)
        connection.loading()
        connection.committed()
        XCTAssertFalse(connection.hasPage)
        connection.failed(.certificate)
        XCTAssertFalse(connection.hasPage)
    }

    func testNoAutomaticRetryForServerSecurityOrProcessFailures() {
        for failure in [ConnectionIssue.certificate, .blocked, .server(403), .ended, .configuration] {
            var connection = ConnectionState()
            connection.loading()
            connection.failed(failure)
            connection.networkChanged(online: false)
            connection.networkChanged(online: true)
            XCTAssertFalse(connection.shouldReconnect(visible: true))
        }
        XCTAssertEqual(ConnectionIssue(URLError(.serverCertificateUntrusted)), .certificate)
        XCTAssertEqual(ConnectionIssue(URLError(.serverCertificateHasBadDate)), .certificate)
        XCTAssertEqual(ConnectionIssue(URLError(.notConnectedToInternet)), .offline)
        XCTAssertEqual(ConnectionIssue(URLError(.timedOut)), .unreachable)
    }
}
