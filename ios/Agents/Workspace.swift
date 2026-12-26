import SwiftUI

@MainActor
struct ProjectsView: View {
    let account: Account
    let signedOut: (String) -> Void
    @State private var exiting = false

    var body: some View {
        NavigationStack {
            Directory(
                title: "项目", searchHint: "搜索项目", account: account,
                load: { try await account.client.projects() }, name: { $0.name }
            ) { project in
                NavigationLink {
                    AgentsView(account: account, project: project)
                } label: {
                    Label {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(project.name).font(.headline)
                            if let about = project.description, !about.isEmpty {
                                Text(about).lineLimit(2).font(.subheadline).foregroundStyle(.secondary)
                            }
                        }
                    } icon: {
                        Image(systemName: "folder").foregroundStyle(.red)
                    }
                    .frame(minHeight: 40)
                }
            }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Text(account.user.username)
                        Text(account.client.endpoint.url.absoluteString)
                        Button("退出登录", role: .destructive) {
                            exiting = true
                            Task {
                                do {
                                    try await account.client.logout()
                                    signedOut("")
                                } catch {
                                    signedOut("已清除本机登录状态，服务器未确认退出。")
                                }
                            }
                        }
                    } label: {
                        Image(systemName: "person.crop.circle").accessibilityLabel("当前账号")
                    }
                }
            }
        }
        .disabled(exiting)
    }
}

@MainActor
struct AgentsView: View {
    let account: Account
    let project: Project

    var body: some View {
        Directory(
            title: project.name, searchHint: "搜索 agent", account: account,
            load: { try await account.client.agents(project.id) }, name: { $0.title },
            row: { agent in
                NavigationLink {
                    ChatView(account: account, agent: agent).id(agent.id)
                } label: {
                    VStack(alignment: .leading, spacing: 5) {
                        Text(agent.title).font(.headline).lineLimit(2)
                        HStack {
                            Text(agent.agent.label)
                            if agent.myAccessLevel == "read" || agent.parentSessionId != nil {
                                Label("只读", systemImage: "lock")
                            }
                            Spacer()
                            switch agent.status {
                            case "running": Text("运行中").foregroundStyle(.green)
                            case "completed": Text("已结束")
                            case "failed": Text("失败").foregroundStyle(.red)
                            case "detached", "released": Text("已断开")
                            case "cancelled": Text("已取消")
                            case "pending", "launching": Text("启动中")
                            default: Text("状态未知")
                            }
                        }.font(.caption).foregroundStyle(.secondary)
                    }.padding(.vertical, 4)
                }
            })
    }
}

@MainActor
private struct Directory<Item: Identifiable, Row: View>: View {
    let title, searchHint: String
    let account: Account
    let load: () async throws -> [Item]
    let name: (Item) -> String
    @ViewBuilder let row: (Item) -> Row
    @State private var items: [Item] = []
    @State private var search = ""
    @State private var errorText = ""
    @State private var loading = true
    @State private var token = UUID()

    var body: some View {
        let filtered = items.filter { search.isEmpty || name($0).localizedCaseInsensitiveContains(search) }
        List {
            if !errorText.isEmpty {
                Text(errorText).foregroundStyle(.red)
                Button("重试") { Task { await refresh() } }
            }
            ForEach(filtered) { item in row(item) }
        }
        .listStyle(.plain)
        .navigationTitle(title)
        .searchable(text: $search, prompt: searchHint)
        .overlay {
            if loading && items.isEmpty {
                ProgressView()
            } else if filtered.isEmpty && errorText.isEmpty {
                ContentUnavailableView(
                    search.isEmpty ? "暂无可访问的内容" : "没有匹配结果",
                    systemImage: search.isEmpty ? "tray" : "magnifyingglass")
            }
        }
        .refreshable { await refresh() }
        .task { await refresh() }
    }

    private func refresh() async {
        let current = UUID()
        token = current
        loading = true
        defer { if current == token { loading = false } }
        do {
            let result = try await load()
            guard current == token, !Task.isCancelled else { return }
            items = result
            errorText = ""
        } catch {
            guard current == token, !Task.isCancelled else { return }
            items = []
            errorText = account.describe(error)
        }
    }
}
