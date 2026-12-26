import Foundation
import XCTest

@testable import AgentsCore

final class WebWorkspaceTests: XCTestCase {
  func testServerAddresses() throws {
    let server = try Endpoint(" https://agents.example.org:8443/ ")
    XCTAssertEqual(
      server.statusURL.absoluteString, "https://agents.example.org:8443/api/auth/status")
    for address in [
      "http://192.168.1.2:42011", "http://172.31.255.255", "http://10.1.1.1",
      "http://127.0.0.1:8080",
    ] {
      XCTAssertTrue(try Endpoint(address).insecure)
    }
  }

  func testRejectsUnsafeOrAmbiguousAddresses() {
    for address in [
      "", "example.org", "file:///tmp", "http://example.org", "http://172.32.1.2",
      "https://host/api", "https://host:99999", "https://user@host", "https://host/?x=1",
      "https://host/#foo", "http://10.1.2.3.example.org", "http://192.168.00.2", "https://host:0",
    ] {
      XCTAssertThrowsError(try Endpoint(address), address)
    }
  }

  func testTopLevelNavigationStaysOnServer() throws {
    let server = try Endpoint("https://agents.example.org")
    XCTAssertTrue(server.contains(URL(string: "https://AGENTS.example.org:443/a?b=1")!))
    XCTAssertTrue(server.contains(URL(string: "blob:https://agents.example.org/file")!))
    for address in [
      "http://agents.example.org", "https://agents.example.org:8443",
      "https://agents.example.org.attacker.example",
      "blob:https://third.example/id", "file:///tmp/file", "https://a@agents.example.org",
      "data:text/html,x",
    ] {
      XCTAssertFalse(server.contains(URL(string: address)!), address)
    }
  }

  func testProbeRecognizesOnlyInitializedAgents() throws {
    try Endpoint.validate(Data(#"{"authenticated":false,"needsSetup":false}"#.utf8), status: 200)
    for (text, status) in [
      ("<html>", 200), ("{}", 200), (#"{"needsSetup":true,"authenticated":false}"#, 200),
      (#"{"authenticated":false,"needsSetup":false}"#, 302),
    ] {
      XCTAssertThrowsError(try Endpoint.validate(Data(text.utf8), status: status))
    }
  }

  func testDownloadNameStaysInsideTemporaryFolder() {
    XCTAssertEqual(Endpoint.downloadName("../../image.png"), "image.png")
    XCTAssertEqual(Endpoint.downloadName(".."), "download")
    XCTAssertEqual(Endpoint.downloadName(""), "download")
  }
}
