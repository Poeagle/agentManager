import SwiftUI

@main
@MainActor
struct AgentsApp: App {
    @State private var account: Account?
    @State private var notice = ""
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            Group {
                if let account {
                    ProjectsView(account: account) { warning in
                        self.account = nil
                        notice = warning
                    }
                    .onChange(of: account.expired) {
                        if account.expired {
                            self.account = nil
                            notice = "登录已过期，请重新登录。"
                        }
                    }
                } else {
                    LoginView(notice: $notice) { account = $0 }
                }
            }
            .overlay {
                if phase != .active { Color(uiColor: .systemBackground).ignoresSafeArea() }
            }
        }
    }
}

@MainActor
struct LoginView: View {
    @Binding var notice: String
    let signedIn: (Account) -> Void
    @AppStorage("server") private var lastServer = ""
    @State private var address = ""
    @State private var username = ""
    @State private var password = ""
    @State private var verified: Client?
    @State private var busy = false
    @State private var allowHTTP = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("https://agents.example.com", text: $address)
                        .accessibilityLabel("平台地址")
                        .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                        .disabled(busy || verified != nil)
                    if verified != nil {
                        Label("已连接到 Agents", systemImage: "checkmark.circle.fill").foregroundStyle(.green)
                        Button("更改地址") {
                            verified = nil
                            password = ""
                            username = ""
                            allowHTTP = false
                            notice = ""
                        }.disabled(busy)
                    } else {
                        Button(busy ? "正在测试…" : "测试连接") { Task { await probe() } }
                            .disabled(busy || address.isEmpty)
                    }
                } header: {
                    Text("平台地址")
                } footer: {
                    Text("先连接公司 VPN，填写浏览器访问平台时使用的协议、主机和端口。")
                }

                if let client = verified {
                    if client.endpoint.insecure {
                        Section {
                            Toggle("确认使用内网 HTTP", isOn: $allowHTTP)
                        } footer: {
                            Text("HTTP 明文传输密码和对话。请优先使用 HTTPS，仅在确认网络和地址可信时继续。")
                        }.disabled(busy)
                    }
                    Section("登录") {
                        TextField("账号", text: $username).textContentType(.username)
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                        SecureField("密码", text: $password).textContentType(.password)
                        Button(busy ? "正在登录…" : "登录") { Task { await login(client) } }
                            .disabled(
                                username.isEmpty || password.isEmpty || (client.endpoint.insecure && !allowHTTP))
                    }.disabled(busy)
                }
                if !notice.isEmpty {
                    Text(notice).foregroundStyle(.red).accessibilityLabel("提示，" + notice)
                }
            }
            .navigationTitle("Agents")
            .onAppear { if address.isEmpty { address = lastServer } }
        }
    }

    private func probe() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        notice = ""
        do {
            let client = Client(try Endpoint(address))
            try await client.probe()
            address = client.endpoint.url.absoluteString
            lastServer = address
            verified = client
        } catch {
            notice = error is URLError ? "无法连接，请检查 VPN、地址、证书和本地网络权限。" : error.localizedDescription
        }
    }

    private func login(_ client: Client) async {
        guard !busy, verified === client, !client.endpoint.insecure || allowHTTP else { return }
        busy = true
        defer { busy = false }
        notice = ""
        do {
            let user = try await client.login(username: username, password: password)
            password = ""
            signedIn(Account(client: client, user: user))
        } catch { notice = error.localizedDescription }
    }
}
