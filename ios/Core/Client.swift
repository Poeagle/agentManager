import Foundation

#if canImport(FoundationNetworking)
    import FoundationNetworking
#endif

struct Endpoint {
    let url: URL
    var insecure: Bool { url.scheme == "http" }

    init(_ address: String) throws {
        guard var parts = URLComponents(string: address.trimmingCharacters(in: .whitespacesAndNewlines)),
            let scheme = parts.scheme?.lowercased(), ["https", "http"].contains(scheme),
            let host = parts.host, !host.isEmpty, parts.user == nil, parts.password == nil,
            parts.query == nil, parts.fragment == nil, ["", "/"].contains(parts.path),
            (1...65535).contains(parts.port ?? 443)
        else {
            throw ClientError("请输入完整服务器地址，例如 https://agents.example.com，不含路径、账号或参数。")
        }
        parts.scheme = scheme
        parts.path = ""
        guard let url = parts.url else { throw ClientError("服务器地址无效。") }
        if scheme == "http" {
            let octets = host.components(separatedBy: ".").compactMap { UInt8($0) }
            guard octets.count == 4, octets.map({ String($0) }).joined(separator: ".") == host,
                octets[0] == 10 || octets[0] == 127 || (octets[0] == 172 && (16...31).contains(octets[1]))
                    || (octets[0] == 192 && octets[1] == 168)
            else {
                throw ClientError("HTTP 仅限私有 IPv4 地址和本机回环地址。域名请使用 HTTPS。")
            }
        }
        self.url = url
    }

    func loginCookie(_ header: String?) throws -> HTTPCookie {
        let cookies = HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": header ?? ""], for: url)
        guard
            let value = cookies.first(where: {
                ($0.name == "agentmanager_session" || $0.name.hasPrefix("agentmanager_session_"))
                    && !$0.value.isEmpty && (!$0.isSecure || !insecure)
                    && ($0.expiresDate ?? .distantFuture) > Date()
            })
        else { throw ClientError("未收到有效的登录凭证，请核对 HTTPS 地址和代理设置。") }
        return value
    }

    func route(_ path: String, query: [String: String] = [:], socket: Bool = false) throws -> URL {
        guard var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { throw URLError(.badURL) }
        if socket { parts.scheme = insecure ? "ws" : "wss" }
        parts.path = "/api/" + path
        if !query.isEmpty {
            parts.queryItems = query.map { URLQueryItem(name: $0.key, value: $0.value) }
            parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        }
        guard let result = parts.url else { throw URLError(.badURL) }
        return result
    }
}

struct Reminder: Decodable {
    let token, requiredAction: String?
    let contextPercent: Double?
    let needsConfirmation: Bool
}

struct ClientError: LocalizedError {
    let status: Int
    let errorDescription: String?
    let reminder: Reminder?
    let rejected: Bool

    init(_ reason: String, status: Int = 0, submission: String? = nil, reminder: Reminder? = nil) {
        self.status = status
        self.errorDescription = reason
        self.reminder = reminder
        rejected =
            submission == "rejected"
            || (submission != "unknown" && [400, 401, 403, 404, 409, 413, 422].contains(status))
    }
}

private final class SameServer: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

@MainActor
final class Client {
    let endpoint: Endpoint
    private let session: URLSession
    private var cookie: HTTPCookie?

    init(_ endpoint: Endpoint) {
        self.endpoint = endpoint
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.urlCredentialStorage = nil
        config.timeoutIntervalForRequest = 30
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        session = URLSession(configuration: config, delegate: SameServer(), delegateQueue: nil)
    }

    deinit { session.invalidateAndCancel() }

    private struct Failure: Decodable {
        let error, submission: String?
        let sendGuard: Reminder?
    }

    private func request<T: Decodable>(_ path: String, query: [String: String] = [:], body: Data? = nil)
        async throws -> T
    {
        var request = URLRequest(url: try endpoint.route(path, query: query))
        if let cookie {
            request.setValue(
                HTTPCookie.requestHeaderFields(with: [cookie])["Cookie"], forHTTPHeaderField: "Cookie")
        }
        if let body {
            request.httpMethod = "POST"
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        guard (200..<300).contains(http.statusCode) else {
            let result = try? JSONDecoder.platform.decode(Failure.self, from: data)
            let reason: String
            switch http.statusCode {
            case 401: reason = path == "auth/login" ? "账号或密码错误。" : "登录已过期，请重新登录。"
            case 403: reason = "没有权限执行此操作。"
            case 404: reason = "资源不存在或已失去访问权限。"
            case 429: reason = "操作过于频繁，请稍后重试。"
            case 300..<400: reason = "请填写服务器最终地址，客户端不跟随重定向。"
            default: reason = result?.error ?? "请求失败（HTTP \(http.statusCode)）。"
            }
            throw ClientError(
                reason, status: http.statusCode, submission: result?.submission, reminder: result?.sendGuard)
        }
        if path == "auth/login" {
            cookie = try endpoint.loginCookie(http.value(forHTTPHeaderField: "Set-Cookie"))
        }
        do { return try JSONDecoder.platform.decode(T.self, from: data) } catch {
            throw ClientError("响应格式无法识别，请核对 Agents 地址和服务版本。")
        }
    }

    func probe() async throws {
        struct Status: Decodable { let needsSetup, authenticated: Bool }
        let result: Status = try await request("auth/status")
        if result.needsSetup { throw ClientError("服务器尚未初始化，请先在网页端创建管理员。") }
    }

    func login(username: String, password: String) async throws -> User {
        struct Login: Decodable { let user: User }
        let result: Login = try await request(
            "auth/login", body: JSONEncoder.platform.encode(["username": username, "password": password]))
        return result.user
    }

    func logout() async throws {
        struct Logout: Decodable { let ok: Bool }
        defer {
            cookie = nil
            session.invalidateAndCancel()
        }
        let _: Logout = try await request("auth/logout", body: Data("{}".utf8))
    }

    func projects() async throws -> [Project] {
        struct Projects: Decodable { let projects: [Project] }
        let response: Projects = try await request("projects")
        return response.projects
    }

    func permission() async throws -> String? {
        struct Grants: Decodable { let permissions: [String: String] }
        let response: Grants = try await request("rbac/me")
        return response.permissions["agent_api"]
    }

    func agents(_ project: String) async throws -> [Agent] {
        struct Agents: Decodable { let sessions: [Agent] }
        let response: Agents = try await request("sessions", query: ["project_id": project, "view": "summary"])
        return response.sessions.filter { $0.projectId == project && $0.readable }
    }

    func history(_ id: String, before: String? = nil) async throws -> HistoryPage {
        var query = ["limit": "40", "include_runtime": "false"]
        query["before"] = before
        let page: HistoryPage = try await request("sessions/\(id)/conversation", query: query)
        guard page.sessionId == id else { throw SyncError.refresh }
        return page
    }

    func archive(_ id: String, native: String, before: String?) async throws -> ArchivePage {
        var query = ["expected_native_id": native]
        query["before"] = before
        return try await request("sessions/\(id)/conversation/archive", query: query)
    }

    func send(_ input: Input, to id: String) async throws -> Receipt {
        try await request("sessions/\(id)/input", body: JSONEncoder.platform.encode(input))
    }

    func stream(_ id: String) throws -> URLSessionWebSocketTask {
        let path = "sessions/\(id)/conversation/stream"
        var request = URLRequest(url: try endpoint.route(path, query: ["protocol": "2"], socket: true))
        if let cookie {
            request.setValue(
                HTTPCookie.requestHeaderFields(with: [cookie])["Cookie"], forHTTPHeaderField: "Cookie")
            request.httpShouldHandleCookies = false
        }
        #if canImport(FoundationNetworking)
            // libcurl otherwise sends Connection: keep-alive on the upgrade request.
            request.setValue("Upgrade", forHTTPHeaderField: "Connection")
        #endif
        let task = session.webSocketTask(with: request)
        task.maximumMessageSize = 8 * 1024 * 1024
        return task
    }
}
