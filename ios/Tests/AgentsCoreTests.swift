import XCTest

@testable import AgentsCore

#if canImport(FoundationNetworking)
    import FoundationNetworking
#endif

final class AgentsCoreTests: XCTestCase {
    func frame(_ json: String) throws -> Frame {
        try JSONDecoder.platform.decode(Frame.self, from: Data(json.utf8))
    }

    func testServerAddresses() throws {
        let site = try Endpoint(" https://agents.example.org:8443/ ")
        XCTAssertEqual(
            try site.route("auth/status").absoluteString, "https://agents.example.org:8443/api/auth/status")
        XCTAssertEqual(
            try site.route("sessions/s/conversation/stream", query: ["protocol": "2"], socket: true)
                .absoluteString,
            "wss://agents.example.org:8443/api/sessions/s/conversation/stream?protocol=2")
        XCTAssertEqual(try site.route("archive", query: ["before": "a+b"]).query, "before=a%2Bb")
        XCTAssertTrue(try Endpoint("http://192.168.1.2:42011").insecure)
        XCTAssertTrue(try Endpoint("http://172.31.255.255").insecure)
        XCTAssertTrue(try Endpoint("http://10.1.1.1").insecure)
    }

    func testRejectsUnsafeOrAmbiguousAddresses() {
        for address in [
            "", "example.org", "file:///tmp", "http://example.org", "http://172.32.1.2",
            "https://host/api", "https://host:99999", "https://user@host", "https://host/?x=1",
            "https://host/#foo", "http://10.1.2.3.example.org",
        ] {
            XCTAssertThrowsError(try Endpoint(address), address)
        }
    }

    func testSessionCookieForHTTPAndWebSocket() throws {
        let host = try Endpoint("https://agents.example.org")
        let local = try Endpoint("http://192.168.1.2:42011")
        let header = "agentmanager_session_test=fixture; Path=/; HttpOnly; SameSite=Lax; Max-Age=300"
        let cookie = try host.loginCookie(header + "; Secure")
        XCTAssertEqual(
            HTTPCookie.requestHeaderFields(with: [cookie])["Cookie"], "agentmanager_session_test=fixture")
        XCTAssertThrowsError(try local.loginCookie(header + "; Secure"))
        XCTAssertNoThrow(try local.loginCookie(header))
        XCTAssertThrowsError(try host.loginCookie("other=fixture; Path=/"))
        XCTAssertThrowsError(try host.loginCookie(nil))
    }

    func testSessionPermissionsAndCapabilities() {
        func agent(access: String, child: Bool = false, supportsInput: Bool = true) -> Agent {
            Agent(
                id: "s", status: "running", projectId: "p", createdByUserId: nil, myAccessLevel: access,
                parentSessionId: child ? "parent" : nil, tabName: "测试", nativeTitle: nil, contentSummary: nil,
                task: nil, mode: "session", tabClosed: nil,
                agent: .init(label: "Test", capabilities: ["history": true, "input": supportsInput]))
        }
        XCTAssertTrue(agent(access: "write").writable(grant: "delete"))
        XCTAssertFalse(agent(access: "read").writable(grant: "write"))
        XCTAssertFalse(agent(access: "write").writable(grant: "read"))
        XCTAssertFalse(agent(access: "delete", child: true).writable(grant: "delete"))
        XCTAssertFalse(agent(access: "write", supportsInput: false).writable(grant: "write"))
    }

    func testInputIdentityAndBinding() throws {
        var input = Input(input: "你好", expectedNativeId: "opaque+/=")
        input.guardToken = "confirmation"
        let json = try JSONDecoder.platform.decode([String: String].self, from: JSONEncoder.platform.encode(input))
        XCTAssertEqual(json["expected_native_id"], "opaque+/=")
        XCTAssertEqual(json["source"], "conversation")
        XCTAssertEqual(json["client_id"], input.clientId)
        XCTAssertEqual(json["guard_token"], input.guardToken)
        XCTAssertNotEqual(Input(input: "你好", expectedNativeId: "opaque+/=").clientId, input.clientId)
    }

    func testAmbiguousReceiptNeverMeansRejected() {
        XCTAssertTrue(ClientError("", status: 409, submission: "rejected").rejected)
        XCTAssertFalse(ClientError("", status: 409, submission: "unknown").rejected)
        XCTAssertFalse(ClientError("", status: 503).rejected)
        XCTAssertFalse(ClientError("").rejected)
    }

    func testRealtimeReplayAndUnicode() throws {
        var t = Timeline()
        try t.apply(
            frame(
                #"{"type":"snapshot","stream_id":"1","stream_seq":1,"messages":[{"role":"assistant","id":"a","text":"你🚀"}]}"#
            ), native: "n")
        let patch = try frame(
            #"{"type":"patch","stream_id":"1","stream_seq":2,"state":{"busy":true},"deltas":[{"id":"a","offset":3,"text":"好"}]}"#
        )
        try t.apply(patch, native: "n")
        try t.apply(patch, native: "n")
        try t.apply(frame(#"{"type":"patch","deltas":[{"id":"a","offset":3,"text":"好"}]}"#), native: "n")
        XCTAssertEqual(t.rows.first?.text, "你🚀好")
        XCTAssertTrue(t.busy)
        XCTAssertThrowsError(try t.apply(frame(#"{"type":"patch","stream_id":"1","stream_seq":4}"#), native: "n"))
    }

    func testRefreshOnMissingOrStaleMessage() throws {
        var t = Timeline()
        for json in [
            #"{"type":"history","reset":true}"#, #"{"type":"snapshot","native_id":"old"}"#,
            #"{"type":"patch","deltas":[{"id":"a","offset":3,"text":"错"}]}"#,
        ] {
            XCTAssertThrowsError(try t.apply(frame(json), native: "new"))
        }
    }

    func testHistoryOverlapAndEcho() {
        var t = Timeline()
        let first = ChatMessage(id: "1", role: "user", text: "继续", clientId: "c1")
        let second = ChatMessage(id: "2", role: "user", text: "继续", clientId: "c2")
        t.merge([second])
        t.merge([first, second], earlier: true)
        t.merge([ChatMessage(id: "3", role: "user", text: "继续", clientId: "c2")])
        XCTAssertEqual(t.rows.map(\.id), ["1", "3"])
    }

    func testArchive() throws {
        let data = Data(
            #"{"state":"ready","before":"end-10","rows":[{"id":"1","kind":"progress","text":"开始"},{"id":"2","kind":"new"}]}"#
                .utf8)
        let page = try JSONDecoder.platform.decode(ArchivePage.self, from: data)
        XCTAssertEqual(page.rows.first?.message.phase, "commentary")
        XCTAssertEqual(page.rows.last?.message.role, "boundary")
        XCTAssertEqual(page.before, "end-10")
    }
}

extension AgentsCoreTests {
    func testComposerAdaptsToKeyboardRotationAndDynamicType() {
        XCTAssertEqual(ComposerSizing(height: 750, lineHeight: 22).lines, 5)
        XCTAssertEqual(ComposerSizing(height: 380, lineHeight: 22).lines, 4)
        XCTAssertEqual(ComposerSizing(height: 380, lineHeight: 44).lines, 2)
        XCTAssertEqual(ComposerSizing(height: 310, lineHeight: 44).lines, 1)
        for height in [0.0, 100, 180, 220] {
            let metrics = ComposerSizing(height: height, lineHeight: 22)
            XCTAssertTrue(metrics.compact)
            XCTAssertEqual(metrics.lines, 1)
        }
    }
}

extension AgentsCoreTests {
    func testDrawerMatchesCollapsedAgentsAndGroupsProjectNames() throws {
        let projects = [
            Project(id: "a", name: "研发", description: nil), Project(id: "b", name: "运维", description: nil),
        ]
        let json =
            #"{"id":"s","project_id":"b","tab_name":"VPN 排查","status":"running","agent":{"label":"Test","capabilities":{"history":true}}}"#
        let agent = try JSONDecoder.platform.decode(Agent.self, from: Data(json.utf8))
        let rows = ["a": [agent], "b": [agent]]
        let groups = ProjectGroup.matching(" vpn ", projects: projects, rows: rows)
        XCTAssertEqual(groups.map(\.id), ["b"])
        XCTAssertEqual(ProjectGroup.matching("运维", projects: projects, rows: rows).first?.agents.first?.id, "s")
        XCTAssertTrue(ProjectGroup.matching("其他", projects: projects, rows: rows).isEmpty)
        XCTAssertEqual(ProjectGroup.matching("", projects: projects, rows: rows).count, 2)
    }
}
