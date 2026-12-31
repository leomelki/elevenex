// swift-tools-version: 6.0
import PackageDescription

// The app is built by Elevenex.xcodeproj. This target runs its platform-neutral
// policy and state tests without an Apple SDK or any package dependencies.
let package = Package(
    name: "ElevenexPhoneChecks",
    platforms: [.macOS(.v14)],
    targets: [
        .target(name: "Elevenex", path: "Elevenex/Core"),
        .testTarget(name: "ElevenexTests", dependencies: ["Elevenex"], path: "Tests/Core"),
    ]
)
