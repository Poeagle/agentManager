// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "AgentsCore",
    platforms: [.iOS(.v17), .macOS(.v14)],
    targets: [
        .target(name: "AgentsCore", path: "Core"),
        .testTarget(name: "AgentsCoreTests", dependencies: ["AgentsCore"], path: "Tests")
    ]
)
