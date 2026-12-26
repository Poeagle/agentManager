import SwiftUI

@main
struct AgentsApp: App {
  @Environment(\.scenePhase) private var phase

  var body: some Scene {
    WindowGroup {
      RootView().overlay {
        if phase != .active { Color(uiColor: .systemBackground).ignoresSafeArea() }
      }
    }
  }
}

private struct RootView: View {
  @AppStorage("server") private var saved = ""
  @AppStorage("webServer") private var confirmed = ""
  @State private var editing = false

  var body: some View {
    if !editing, saved == confirmed, let endpoint = try? Endpoint(saved) {
      Workspace(endpoint: endpoint) { editing = true }
        .id(endpoint.url)
        .ignoresSafeArea()
    } else {
      ServerView(address: saved) { endpoint in
        saved = endpoint.url.absoluteString
        confirmed = saved
        editing = false
      }
    }
  }
}

private struct ServerView: View {
  @State var address: String
  let open: (Endpoint) -> Void
  @State private var consent = false
  @State private var busy = false
  @State private var problem: String?
  @FocusState private var focused: Bool

  var body: some View {
    NavigationStack {
      Form {
        Section {
          TextField("https://agents.example.com", text: $address)
            .accessibilityLabel("服务器地址")
            .keyboardType(.URL).textContentType(.URL)
            .textInputAutocapitalization(.never).autocorrectionDisabled()
            .focused($focused).disabled(busy)
            .onChange(of: address) {
              consent = false
              problem = nil
            }
            .submitLabel(.go).onSubmit(connect)
        } header: {
          Label("服务器地址", systemImage: "network")
        } footer: {
          Text("先连公司 VPN，再填写手机浏览器能打开的平台地址，包含协议和端口。")
        }
        if let endpoint = try? Endpoint(address), endpoint.insecure {
          Section {
            Toggle("确认使用内网 HTTP", isOn: $consent).disabled(busy)
          } footer: {
            Text("HTTP 不加密账号、密码和对话。建议使用 HTTPS，仅在可信公司网络中继续。")
          }
        }
        if let problem {
          Text(problem).foregroundStyle(.red)
        }
        Section {
          Button(action: connect) {
            HStack {
              Spacer()
              if busy { ProgressView() }
              Text(busy ? "正在测试…" : "测试连接并进入")
              Spacer()
            }
          }
          .disabled(
            busy || address.isEmpty || ((try? Endpoint(address))?.insecure == true && !consent))
        } footer: {
          Text("连接成功后在平台页面登录。App 会记住这个地址。")
        }
      }
      .navigationTitle("连接 Agents")
    }
  }

  private func connect() {
    guard !busy else { return }
    focused = false
    do {
      let server = try Endpoint(address)
      guard !server.insecure || consent else { return }
      busy = true
      problem = nil
      Task { @MainActor in
        defer { busy = false }
        do {
          try await server.probe()
          open(server)
        } catch {
          problem = "连接失败。请检查 VPN、地址和证书。\n" + error.localizedDescription
        }
      }
    } catch {
      problem = error.localizedDescription
    }
  }
}
