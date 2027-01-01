// swift-tools-version: 6.0
import PackageDescription

// The fixture supplies the five C symbols only to the portable test executable.
// Xcode independently links the application to the Rust static library.
let package = Package(
    name: "ElevenexPhoneChecks",
    platforms: [.macOS(.v14)],
    targets: [
        .systemLibrary(name: "CMobile", path: "Elevenex/CMobile"),
        .target(name: "Elevenex", dependencies: ["CMobile"], path: "Elevenex/Core"),
        .target(name: "MobileFixture", path: "Tests/Fixture"),
        .testTarget(
            name: "ElevenexTests", dependencies: ["Elevenex", "MobileFixture"], path: "Tests/Core"
        ),
    ]
)
