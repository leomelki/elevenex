import Foundation
import XCTest

@testable import Elevenex

final class MachineTests: XCTestCase {
    func testDirectoryFileIsBoundedAndPreservesProtectionAcrossRestart() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = DirectoryFile(folder: folder)
        var saved = try file.read()
        XCTAssertTrue(saved.machines.isEmpty)
        for index in 1...64 {
            let machine = try saved.add(
                origin: MachineOrigin("https://computer.local:\(index)"),
                name: String(repeating: "遠", count: 48)
            )
            try saved.remember(machine.id)
        }
        XCTAssertThrowsError(try saved.add(origin: MachineOrigin("https://another"), name: ""))
        saved.requiresUnlock = true
        try file.save(saved)
        XCTAssertEqual(try DirectoryFile(folder: folder).read(), saved)

        try saved.remember(nil)
        try file.save(saved)
        XCTAssertNil(try file.read().resumable)
        XCTAssertTrue(try file.read().requiresUnlock)
        let path = folder.appendingPathComponent("machines.json")
        var oversized = try Data(contentsOf: path)
        oversized.append(Data(repeating: 32, count: 65_537))
        try oversized.write(to: path)
        XCTAssertThrowsError(try file.read())
        try Data().write(to: path)
        XCTAssertThrowsError(try file.read())
    }

    func testCanonicalRootAndPort() throws {
        for (input, expected) in [
            (" \nHTTPS://Studio.Local:443/\t", "https://studio.local/"),
            ("https://Studio:8443", "https://studio:8443/"),
            ("https://192.168.10.8:1", "https://192.168.10.8:1/"),
            ("https://[2001:DB8:0:0000:0:0:0:1]:65535", "https://[2001:db8::1]:65535/"),
            ("https://[::1]:443", "https://[::1]/"),
            ("https://[::]", "https://[::]/"),
            ("https://[1:0:0:3:0:0:4:5]", "https://[1::3:0:0:4:5]/"),
        ] {
            let origin = try MachineOrigin(input)
            XCTAssertEqual(origin.root.absoluteString, expected)
            XCTAssertEqual(MachineOrigin.of(origin.root), origin)
            XCTAssertEqual(try MachineOrigin(expected), origin)
        }
    }

    func testRejectsSecretsURLRepairsAndConfusingAddresses() {
        for invalid in [
            "", "machine", "https:", "//studio", "http://studio", "https://", "https:///studio",
            "https://user@host", "https://:@studio", "https://u:pass@studio", "https://studio/path",
            "https://studio/.", "https://studio//", "https://studio?", "https://studio/#",
            "https://studio/?code=00000000", "https://studio\\@attacker", "https://host%2fevil",
            "https://%73tudio", "https://foo bar", "https://foo\nbar", "https://user%40host",
            "https://foo..local", "https://host.", "https://-host", "https://foo-.local",
            "https://☃.local", "https://host:00", "https://host:", "https://host:443:5",
            "https://host:0", "https://host:+80", "https://host:0443", "https://host:65536",
            "https://0x7f000001", "https://127.1", "https://0177.0.0.1", "https://10.2.3.400",
            "https://[::1]extra", "https://::1", "https://[:::1]", "https://[2001::1::2]",
            "https://[fe80::a%25en0]", "https://[0:0:0:0:0:0:0:0:0]", "https://[xyz]",
            "https://\(String(repeating: "a", count: 64)).example",
        ] {
            XCTAssertThrowsError(try MachineOrigin(invalid), invalid)
        }
    }

    func testDirectoryPreservesIdentityAndOnlyResumesExplicitly() throws {
        var directory = MachineDirectory()
        let studio = try directory.add(origin: MachineOrigin("https://studio"), name: " Studio Mac ")
        let laptop = try directory.add(origin: MachineOrigin("https://studio:4400"), name: "")
        XCTAssertThrowsError(try directory.add(origin: MachineOrigin("https://STUDIO:443/"), name: "copy"))
        XCTAssertNil(directory.resumable)
        XCTAssertEqual(laptop.title, "studio:4400")
        try directory.remember(studio.id)
        try directory.rename(studio.id, to: " Work ")
        directory.requiresUnlock = true
        let saved = try JSONEncoder().encode(directory)
        var reopened = try JSONDecoder().decode(MachineDirectory.self, from: saved)
        XCTAssertEqual(reopened, directory)
        XCTAssertEqual(reopened.resumable?.title, "Work")
        XCTAssertEqual(reopened.resumable?.origin, studio.origin)
        XCTAssertTrue(reopened.requiresUnlock)
        reopened.remove(laptop.id)
        XCTAssertEqual(reopened.resumable?.id, studio.id)
        reopened.remove(studio.id)
        XCTAssertNil(reopened.resumable)
        XCTAssertThrowsError(try reopened.remember(studio.id))
        let replacement = try reopened.add(origin: studio.origin, name: "")
        XCTAssertNotEqual(replacement.id, studio.id)
    }

    func testUntrustedCatalogFailsClosed() throws {
        let id = UUID()
        let origin = try MachineOrigin("https://office")
        var directory = MachineDirectory()
        let empty = try XCTUnwrap(UUID(uuidString: "00000000-0000-0000-0000-000000000000"))
        XCTAssertThrowsError(try directory.add(origin: origin, name: "", id: empty))
        _ = try directory.add(origin: origin, name: "", id: id)
        XCTAssertThrowsError(try directory.add(origin: MachineOrigin("https://other"), name: "", id: id))
        XCTAssertThrowsError(try directory.rename(id, to: "bad\nname"))
        XCTAssertThrowsError(try directory.rename(id, to: "\u{202e}spoof"))
        XCTAssertThrowsError(try directory.rename(id, to: String(repeating: "x", count: 49)))
        for json in [
            #"{"machines":[]}"#,
            #"{"machines":[],"requiresUnlock":false,"resumeID":"\#(id)"}"#,
            #"{"machines":[{"name":"Office","id":"\#(id)","origin":"http://office"}],"requiresUnlock":true}"#,
        ] {
            XCTAssertThrowsError(try JSONDecoder().decode(MachineDirectory.self, from: Data(json.utf8)))
        }
    }
}
