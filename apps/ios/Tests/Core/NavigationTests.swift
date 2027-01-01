import Foundation
import XCTest
#if canImport(FoundationNetworking)
    import FoundationNetworking
#endif

@testable import Elevenex

final class NavigationTests: XCTestCase {
    let policy = NavigationPolicy(port: 41007)
    let origin = "http://127.0.0.1:41007"

    private func decision(
        _ address: String, target: NavigationPolicy.Target = .main, trusted: Bool = true, initial: Bool = false,
        reload: Bool = false, header: Bool = false, method: String = "GET", download: Bool = false
    ) -> NavigationPolicy.Decision {
        policy.decide(
            URL(string: address), target: target, fromTrustedMainFrame: trusted, initial: initial,
            reload: reload, carriesLaunch: header, method: method, download: download
        )
    }

    func testNativeLaunchIsOneSingleUseGETWithNoCapabilityInTheURL() throws {
        let token = String(repeating: "1f", count: 32)
        let json = #"{"type":"workspace","id":"a","name":"Mac","port":41007,"launch":"\#(token)"}"#
        guard case .workspace(let launch) = try JSONDecoder().decode(ConnectEvent.self, from: Data(json.utf8)) else {
            return XCTFail("No workspace")
        }
        var initial = WorkspaceRequest(launch)
        let request = try XCTUnwrap(initial.take())
        XCTAssertNil(initial.take())
        XCTAssertEqual(request.httpMethod, "GET")
        XCTAssertEqual(request.url?.absoluteString, origin + "/phone/")
        XCTAssertEqual(request.value(forHTTPHeaderField: "X-Elevenex-Launch"), token)
        XCTAssertEqual(decision(policy.entry, trusted: false, initial: true, header: true), .allow)
        XCTAssertEqual(decision(policy.entry, initial: true), .block)
        XCTAssertEqual(decision(policy.entry + "?a", initial: true, header: true), .block)
        XCTAssertEqual(decision(policy.entry, header: true), .block)
        XCTAssertEqual(decision(policy.entry, reload: true, header: true), .reload)
        XCTAssertEqual(decision(policy.entry, trusted: false, reload: true), .block)
        XCTAssertEqual(decision(policy.entry, target: .child, reload: true), .block)
    }

    func testOnlyExactTopLevelMachineRouteLeavesWorkspace() {
        let route = origin + "/phone/machines"
        XCTAssertEqual(decision(route), .machines)
        XCTAssertEqual(decision(route, target: .child), .block)
        XCTAssertEqual(decision(route, target: .newWindow), .block)
        XCTAssertEqual(decision(route, trusted: false), .block)
        XCTAssertEqual(decision(route, method: "POST"), .block)
        XCTAssertEqual(decision(route, download: true), .block)
        XCTAssertEqual(decision(route, initial: true), .block)
        XCTAssertFalse(policy.permitsResponse(URL(string: route)))
        for path in [
            "/", "/phone/desk", "/phone/machines/", "/phone/%6Dachines",
            "/phone/machines?x", "/phone/machines#", "/Phone/machines",
        ] {
            XCTAssertEqual(decision(origin + path), .allow)
        }
    }

    func testEveryNavigationAndResponseRequiresTheLiteralLoopbackOrigin() {
        for raw in [
            "http://localhost:41007/", "https://127.0.0.1:41007/", "http://127.0.0.1:41008/",
            "http://127.0.0.1:410070/", "http://127.0.0.1:041007/", "http://127.0.0.1/",
            "http://127.1:41007/", "http://[::1]:41007/", "http://2130706433:41007/",
            "http://127.0.0.1:41007@other/", "http://user:pass@127.0.0.1:41007/",
            "http://127.0.0.1.other:41007/", "http://127.0.0.2:41007/",
            "https://connect.elevenex.app/", "javascript:alert(1)", "file:///tmp/message", "about:blank",
            "data:text/html,test", "tel:1234", "ws://127.0.0.1:41007/",
        ] {
            XCTAssertEqual(decision(raw), .block, raw)
            XCTAssertEqual(decision(raw, target: .child), .block, raw)
            XCTAssertFalse(policy.permitsResponse(URL(string: raw)), raw)
        }
        XCTAssertFalse(policy.permitsResponse(nil))
        XCTAssertEqual(decision(policy.entry, target: .newWindow), .block)
        XCTAssertEqual(decision(policy.entry, method: "POST"), .block)
        XCTAssertTrue(policy.permitsResponse(URL(string: policy.entry)))
    }

    func testErrorPagesAndDownloadsNeverReplaceTheWorkspace() {
        func check(
            _ address: String = "http://127.0.0.1:41007/phone/", status: Int? = 200, main: Bool = true,
            displayable: Bool = true, mime: String? = "text/html", disposition: String? = nil
        ) -> ConnectionIssue? {
            policy.responseIssue(
                url: URL(string: address), status: status, mainFrame: main, canShow: displayable,
                mimeType: mime, disposition: disposition
            )
        }
        XCTAssertNil(check())
        XCTAssertNil(check(mime: "TEXT/HTML", disposition: "inline; filename=attachment.html"))
        XCTAssertNil(check(main: false, mime: "image/png"))
        XCTAssertEqual(check("https://other.invalid/", main: false), .blocked)
        XCTAssertEqual(check(origin + "/phone/machines"), .blocked)
        XCTAssertEqual(check(status: nil), .blocked)
        XCTAssertEqual(check(displayable: false), .blocked)
        XCTAssertEqual(check(mime: "application/pdf"), .blocked)
        XCTAssertEqual(check(disposition: " Attachment ; filename=index.html"), .blocked)
        for status in [204, 205, 302, 401, 403, 404, 502] {
            XCTAssertEqual(check(status: status, displayable: false), .server(status))
        }
    }

    func testSubresourceRulesAreBoundToOneAuthority() throws {
        let json = try policy.contentRules()
        let rules = try JSONDecoder().decode([[String: [String: String]]].self, from: Data(json.utf8))
        func allowed(_ address: String) throws -> Bool {
            var permitted = true
            for rule in rules {
                let expression = try XCTUnwrap(rule["trigger"]?["url-filter"])
                if address.range(of: expression, options: [.regularExpression, .caseInsensitive]) != nil {
                    permitted = rule["action"]?["type"] == "ignore-previous-rules"
                }
            }
            return permitted
        }
        XCTAssertTrue(try allowed(origin + "/assets/app.js"))
        XCTAssertTrue(try allowed("ws://127.0.0.1:41007/live"))
        XCTAssertTrue(try allowed("blob:" + origin + "/bytes"))
        for raw in [
            "http://127x0x0x1:41007/", origin + ".evil/", origin + "@evil/",
            "https://other/", "http://127.0.0.1:41008/", "ws://localhost:41007/",
            origin + ":4444/", "file:///tmp/other", "data:text/html,test",
        ] {
            XCTAssertFalse(try allowed(raw), raw)
        }
    }
}
