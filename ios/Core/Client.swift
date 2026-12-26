import Foundation

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

struct Endpoint: Equatable {
  let url: URL
  var insecure: Bool { url.scheme == "http" }

  init(_ address: String) throws {
    guard
      var parts = URLComponents(string: address.trimmingCharacters(in: .whitespacesAndNewlines)),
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

  var statusURL: URL { url.appendingPathComponent("api/auth/status") }

  // Restrict top-level navigation, including redirects, to this exact origin.
  func contains(_ target: URL) -> Bool {
    var candidate = target
    if candidate.scheme?.lowercased() == "blob" {
      guard let inner = URL(string: String(candidate.absoluteString.dropFirst(5))) else {
        return false
      }
      candidate = inner
    }
    let defaultPort = insecure ? 80 : 443
    return candidate.user == nil && candidate.password == nil
      && candidate.scheme?.lowercased() == url.scheme
      && candidate.host?.lowercased() == url.host?.lowercased()
      && (candidate.port ?? defaultPort) == (url.port ?? defaultPort)
  }

  static func downloadName(_ name: String) -> String {
    let file = (name as NSString).lastPathComponent
    return file.isEmpty || file == "." || file == ".." || file == "/" ? "download" : file
  }

  static func validate(_ data: Data, status: Int) throws {
    struct Status: Decodable { let needsSetup, authenticated: Bool }
    guard status == 200, let result = try? JSONDecoder().decode(Status.self, from: data)
    else { throw ClientError("没有收到 Agents 登录信息，请核对服务器地址和端口。") }
    if result.needsSetup { throw ClientError("服务器尚未初始化，请联系管理员。") }
  }

  func probe() async throws {
    let config = URLSessionConfiguration.ephemeral
    config.urlCredentialStorage = nil
    config.httpCookieStorage = nil
    config.urlCache = nil
    config.timeoutIntervalForRequest = 12
    config.timeoutIntervalForResource = 20
    let session = URLSession(configuration: config, delegate: SameServer(), delegateQueue: nil)
    defer { session.invalidateAndCancel() }
    let (data, response) = try await session.data(from: statusURL)
    try Self.validate(data, status: (response as? HTTPURLResponse)?.statusCode ?? 0)
  }
}

struct ClientError: LocalizedError {
  let errorDescription: String?
  init(_ message: String) { errorDescription = message }
}

private final class SameServer: NSObject, URLSessionTaskDelegate {
  func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }
}
