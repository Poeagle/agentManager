import SwiftUI

@MainActor
struct ProjectsView: View {
    let account: Account
    let signedOut: (String) -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var open = true
    @State private var selection: Agent?
    @State private var exiting = false
    @State private var projects: [Project] = []
    @State private var rows: [String: [Agent]] = [:]
    @State private var expanded: Set<String> = []
    @State private var failed: Set<String> = []
    @State private var errorText = ""
    @State private var loading = true
    @State private var search = ""
    @State private var refreshID = UUID()
    @FocusState private var searching: Bool

    var body: some View {
        GeometryReader { area in
            let width = max(0, min(420, area.size.width - 56))
            ZStack(alignment: .leading) {
                if open {
                    drawer.frame(width: width)
                        .transition(.move(edge: .leading))
                }
                NavigationStack {
                    Group {
                        if let selection {
                            ChatView(account: account, agent: selection, drawerOpen: open).id(selection.id)
                        } else {
                            Button {
                                open = true
                            } label: {
                                VStack(spacing: 18) {
                                    Image(systemName: "bubble.left.and.text.bubble.right.fill")
                                        .font(.system(size: 38)).foregroundStyle(.red)
                                    Text("选择 agent，开始对话").font(.headline).foregroundStyle(.primary)
                                }.padding()
                            }.buttonStyle(.plain)
                        }
                    }
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .topBarLeading) {
                            Button("项目和 agent", systemImage: "line.3.horizontal") { open.toggle() }
                        }
                    }
                }
                .accessibilityHidden(open)
                .overlay {
                    if open {
                        Color.black.opacity(0.12).ignoresSafeArea().contentShape(Rectangle())
                            .onTapGesture { open = false }
                            .gesture(DragGesture().onEnded { if $0.translation.width < -30 { open = false } })
                    }
                }
                .clipShape(RoundedRectangle(cornerRadius: open ? 28 : 0))
                .offset(x: open ? width : 0)
                if !open {
                    Color.clear.frame(width: 16).contentShape(Rectangle())
                        .gesture(
                            DragGesture(minimumDistance: 20).onEnded { value in
                                if value.translation.width > 44
                                    && abs(value.translation.height) < value.translation.width
                                {
                                    open = true
                                }
                            })
                }
            }
            .clipped()
            .animation(reduceMotion ? nil : .easeOut(duration: 0.22), value: open)
        }
        .disabled(exiting)
        .task(id: refreshID) { await refresh() }
        .onChange(of: open) { if !open { searching = false } }
    }

    private var drawer: some View {
        let filtering = !search.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let groups = ProjectGroup.matching(search, projects: projects, rows: rows)
        return VStack(spacing: 4) {
            HStack {
                HStack {
                    Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                    TextField("搜索项目和 agent", text: $search)
                        .focused($searching).textInputAutocapitalization(.never).autocorrectionDisabled()
                    if !search.isEmpty {
                        Button("清除搜索", systemImage: "xmark.circle.fill") { search = "" }
                            .labelStyle(.iconOnly).foregroundStyle(.secondary)
                    }
                }
                .padding(.horizontal, 14).frame(minHeight: 46)
                .background(Color(uiColor: .secondarySystemBackground), in: Capsule())
                Button("关闭侧栏", systemImage: "chevron.left") { open = false }
                    .labelStyle(.iconOnly).frame(width: 44, height: 44)
            }.padding(.leading, 14).padding(.vertical, 8)
            List {
                if loading { ProgressView() }
                if !errorText.isEmpty {
                    Text(errorText).foregroundStyle(.red)
                    Button("重试") { refreshID = UUID() }
                }
                if !failed.isEmpty {
                    Button("部分项目加载失败，重新加载") { refreshID = UUID() }
                }
                if !loading && groups.isEmpty && errorText.isEmpty {
                    Text(filtering ? "没有匹配结果" : "暂无可访问的项目").foregroundStyle(.secondary)
                }
                ForEach(groups) { group in
                    let show = filtering || expanded.contains(group.id)
                    Button {
                        if show { expanded.remove(group.id) } else { expanded.insert(group.id) }
                    } label: {
                        HStack {
                            Text(group.project.name).font(.subheadline.bold()).multilineTextAlignment(.leading)
                            Spacer()
                            if !filtering {
                                Image(systemName: show ? "chevron.down" : "chevron.right").font(.caption)
                            }
                        }
                        .foregroundStyle(.secondary).frame(minHeight: 36).contentShape(Rectangle())
                    }.disabled(filtering).listRowSeparator(.hidden)
                    if show {
                        if group.agents.isEmpty && rows[group.id] != nil {
                            Text("暂无对话").font(.footnote).foregroundStyle(.secondary).listRowSeparator(.hidden)
                        }
                        ForEach(group.agents) { agent in
                            Button {
                                selection = agent
                                open = false
                            } label: {
                                HStack {
                                    Text(agent.title).multilineTextAlignment(.leading)
                                    Spacer(minLength: 4)
                                    if agent.myAccessLevel == "read" || agent.parentSessionId != nil {
                                        Image(systemName: "lock").accessibilityLabel("只读")
                                    }
                                    if agent.id == selection?.id {
                                        Image(systemName: "checkmark").foregroundStyle(Color.accentColor)
                                    }
                                }.foregroundStyle(.primary).frame(minHeight: 40).contentShape(Rectangle())
                            }.listRowSeparator(.hidden)
                        }
                    }
                }
            }
            .listStyle(.plain).scrollDismissesKeyboard(.interactively)
            .refreshable { refreshID = UUID() }
            if !searching {
                Menu {
                    Text(account.client.endpoint.url.absoluteString)
                    Button("刷新项目", systemImage: "arrow.clockwise") { refreshID = UUID() }
                    Button("退出登录", role: .destructive) {
                        exiting = true
                        Task {
                            do {
                                try await account.client.logout()
                                signedOut("")
                            } catch { signedOut("已清除本机登录状态，服务器未确认退出。") }
                        }
                    }
                } label: {
                    HStack {
                        Image(systemName: "person.crop.circle.fill").font(.title)
                        Text(account.user.username).font(.headline)
                        Spacer()
                        Image(systemName: "ellipsis")
                    }.foregroundStyle(.primary).padding(.horizontal).frame(minHeight: 52).contentShape(Rectangle())
                }
            }
        }.background(Color(uiColor: .systemBackground))
    }

    private func refresh() async {
        loading = true
        errorText = ""
        failed = []
        rows = [:]
        do {
            let list = try await account.client.projects()
            try Task.checkCancellation()
            projects = list
            if expanded.isEmpty, let first = list.first { expanded.insert(first.id) }
            // Ask for each project's summary because the unscoped endpoint caps ended sessions.
            for start in stride(from: 0, to: list.count, by: 3) {
                try Task.checkCancellation()
                let client = account.client
                await withTaskGroup(of: (String, Result<[Agent], Error>).self) { tasks in
                    for project in list[start..<min(start + 3, list.count)] {
                        tasks.addTask {
                            do { return (project.id, .success(try await client.agents(project.id))) } catch {
                                return (project.id, .failure(error))
                            }
                        }
                    }
                    for await (id, result) in tasks {
                        guard !Task.isCancelled else { return }
                        switch result {
                        case .success(let agents): rows[id] = agents
                        case .failure(let failure):
                            _ = account.describe(failure)
                            failed.insert(id)
                        }
                    }
                }
            }
        } catch {
            guard !Task.isCancelled else { return }
            projects = []
            errorText = account.describe(error)
        }
        if !Task.isCancelled { loading = false }
    }
}
