// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "MacAudioShare",
    platforms: [.macOS("14.2")],
    dependencies: [
        .package(url: "https://github.com/apple/swift-nio.git", from: "2.65.0"),
        .package(url: "https://github.com/apple/swift-atomics.git", from: "1.2.0"),
    ],
    targets: [
        // Everything that isn't Apple-specific, so it can be tested on Linux too.
        .target(
            name: "AudioShareCore",
            dependencies: [
                .product(name: "NIOCore", package: "swift-nio"),
                .product(name: "NIOPosix", package: "swift-nio"),
                .product(name: "NIOHTTP1", package: "swift-nio"),
                .product(name: "NIOWebSocket", package: "swift-nio"),
                .product(name: "Atomics", package: "swift-atomics"),
            ],
            resources: [
                .embedInCode("Web/index.html"),
                .embedInCode("Web/i18n.js"),
                .embedInCode("Web/receiver.js"),
                .embedInCode("Web/keepawake.mp4"),
            ]
        ),
        // The Mac app.
        .executableTarget(
            name: "MacAudioShare",
            dependencies: ["AudioShareCore", .product(name: "Atomics", package: "swift-atomics")]
        ),
        // Command-line server that streams a click track; used by the end-to-end test.
        .executableTarget(name: "audioshare-dev", dependencies: ["AudioShareCore"]),
        .testTarget(name: "AudioShareCoreTests", dependencies: ["AudioShareCore"]),
    ]
)
