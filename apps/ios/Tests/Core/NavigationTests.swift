import Foundation
import XCTest

@testable import Elevenex

final class NavigationTests: XCTestCase {
    private func decision(
        _ address: String,
        target: NavigationPolicy.Target = .main,
        trusted: Bool = true,
        link: Bool = false,
        method: String = "GET",
        download: Bool = false
    ) throws -> NavigationPolicy.Decision {
        let policy = NavigationPolicy(origin: try MachineOrigin("https://studio.local"))
        return policy.decide(
            URL(string: address), target: target, fromTrustedMainFrame: trusted,
            activatedLink: link, method: method, download: download
        )
    }

    func testOnlyExactTopLevelMachineRouteLeavesWorkspace() throws {
        let route = "https://studio.local/phone/machines"
        XCTAssertEqual(try decision(route), .machines)
        XCTAssertEqual(try decision("https://STUDIO.local:443/phone/machines", link: true), .machines)
        XCTAssertEqual(try decision(route, target: .child), .block)
        XCTAssertEqual(try decision(route, target: .newWindow, link: true), .block)
        XCTAssertEqual(try decision(route, trusted: false), .block)
        XCTAssertEqual(try decision(route, method: "POST"), .block)
        XCTAssertEqual(try decision(route, download: true), .block)
        for path in [
            "/", "/#/desk", "/phone/machines/", "/phone/%6Dachines",
            "/phone/machines?x", "/phone/machines#", "/Phone/machines",
        ] {
            XCTAssertEqual(try decision("https://studio.local" + path), .allow)
        }
    }

    func testPopupAndExternalActionsNeedAffirmativeMainFrameTap() throws {
        let outside = "https://docs.example.com/a?x=1#heading"
        XCTAssertEqual(try decision(outside), .block)
        XCTAssertEqual(try decision(outside, target: .newWindow), .block)
        XCTAssertEqual(try decision(outside, target: .newWindow, link: true), .confirmExternal)
        XCTAssertEqual(try decision(outside, link: true), .confirmExternal)
        XCTAssertEqual(try decision(outside, trusted: false, link: true), .block)
        XCTAssertEqual(try decision(outside, target: .child, link: true), .block)
        XCTAssertEqual(try decision(outside, link: true, download: true), .block)
        XCTAssertEqual(try decision(outside, link: true, method: "POST"), .block)
        XCTAssertEqual(try decision("https://studio.local/", target: .newWindow, link: true), .block)
    }

    func testBlocksInsecureNavigationAndRedirectEscapes() throws {
        let policy = NavigationPolicy(origin: try MachineOrigin("https://studio.local"))
        for raw in [
            "http://studio.local/phone/machines", "javascript:alert(1)", "file:///tmp/message",
            "about:blank", "data:text/html,test", "tel:1234", "https://@studio.local",
            "https://user:password@studio.local/", "https://studio.local@attacker.example",
            "https://studio%2Elocal/", "https://studio.local:0", "ws://studio.local",
        ] {
            XCTAssertEqual(try decision(raw, link: true), .block, raw)
            XCTAssertFalse(policy.permitsResponse(URL(string: raw)), raw)
        }
        for destination in [
            "https://studio.local.evil/phone/machines", "https://other.local",
            "https://studio.local:8443", "https://notstudio.local/",
        ] {
            XCTAssertEqual(try decision(destination), .block)
            XCTAssertFalse(policy.permitsResponse(URL(string: destination)))
        }
        XCTAssertFalse(policy.permitsResponse(URL(string: "https://studio.local/phone/machines")))
        XCTAssertFalse(policy.permitsResponse(nil))
        XCTAssertTrue(policy.permitsResponse(URL(string: "https://studio.local:443/desk")))
    }

    func testErrorPagesAndDownloadsNeverReplaceTheWorkspace() throws {
        let policy = NavigationPolicy(origin: try MachineOrigin("https://studio.local"))
        func check(
            _ address: String = "https://studio.local/", status: Int? = 200, main: Bool = true,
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
        XCTAssertEqual(check("https://other.local/", main: false), .blocked)
        XCTAssertEqual(check("https://studio.local/phone/machines"), .blocked)
        XCTAssertEqual(check(status: nil), .blocked)
        XCTAssertEqual(check(displayable: false), .blocked)
        XCTAssertEqual(check(mime: "application/pdf"), .blocked)
        XCTAssertEqual(check(disposition: " Attachment ; filename=index.html"), .blocked)
        for status in [204, 205, 302, 401, 403, 404, 502] {
            XCTAssertEqual(check(status: status, displayable: false), .server(status))
        }
    }

    func testSubresourceRulesAreBoundToOneAuthority() throws {
        for machine in ["studio.local", "studio.local:8443", "[::1]:3443"] {
            let origin = try MachineOrigin("https://\(machine)")
            let json = try NavigationPolicy(origin: origin).contentRules()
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
            XCTAssertTrue(try allowed("https://\(machine)/assets/app.js"))
            XCTAssertTrue(try allowed("wss://\(machine)/live"))
            XCTAssertTrue(try allowed("blob:https://\(machine)/bytes"))
            for raw in [
                "https://studioXlocal/", "https://\(machine).evil/", "https://\(machine)@evil/",
                "https://other/", "http://\(machine)/", "ws://\(machine)/",
                "https://\(machine):4444/", "file:///tmp/other", "data:text/html,test",
            ] {
                XCTAssertFalse(try allowed(raw), raw)
            }
        }
    }
}
