import SwiftUI

@MainActor
struct ChatView: View {
    @State private var chat: Conversation
    @Environment(\.scenePhase) private var phase
    @State private var following = true
    @State private var confirmDiscard = false
    @FocusState private var editing: Bool
    @ScaledMetric(relativeTo: .body) private var lineHeight: CGFloat = 22
    @State private var showingNote = false

    let drawerOpen: Bool

    init(account: Account, agent: Agent, drawerOpen: Bool) {
        self.drawerOpen = drawerOpen
        _chat = State(initialValue: Conversation(account: account, agent: agent))
    }

    var body: some View {
        GeometryReader { area in
            let sizing = ComposerSizing(height: Double(area.size.height), lineHeight: Double(lineHeight))
            messages
                .safeAreaInset(edge: .bottom, spacing: 0) { composer(sizing) }
        }
        .onChange(of: drawerOpen) { if drawerOpen { editing = false } }
        .navigationTitle(chat.agent.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button("刷新对话", systemImage: "arrow.clockwise") { chat.revision += 1 }
            }
        }
        .alert("发送与连接状态", isPresented: $showingNote) {
            Button("好", role: .cancel) {}
        } message: {
            Text([chat.status, chat.note].filter { !$0.isEmpty }.joined(separator: "\n"))
        }
        .task(id: phase == .active ? chat.revision : nil) {
            if phase == .active { await chat.observe() }
        }
        .alert(
            "确认发送",
            isPresented: Binding(
                get: { chat.confirmation != nil },
                set: { if !$0 { chat.confirmation = nil } }),
            presenting: chat.confirmation
        ) { input in
            Button("取消", role: .cancel) {}
            Button("继续发送") { Task { await chat.send(confirmed: input) } }
        } message: { _ in
            Text(chat.reminder)
        }
        .alert("已在历史中核对这条消息？", isPresented: $confirmDiscard) {
            Button("取消", role: .cancel) {}
            Button("解除发送锁定") { chat.discardPending() }
        } message: {
            Text("解除后保留草稿。若消息已经送达，请勿重复发送。")
        }
    }

    private var messages: some View {
        ScrollViewReader { reader in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 16) {
                    if chat.earlier {
                        Button(chat.paging ? "正在加载…" : "加载更早的消息") {
                            let anchor = chat.archive.first?.id ?? chat.timeline.rows.first?.id
                            following = false
                            Task {
                                await chat.loadEarlier()
                                if let anchor { reader.scrollTo(anchor, anchor: .top) }
                            }
                        }
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .disabled(chat.paging)
                    }
                    ForEach(chat.archive) { MessageRow(item: $0) }
                    ForEach(chat.timeline.rows) { MessageRow(item: $0) }
                    Color.clear.frame(height: 1).id("bottom")
                        .onAppear { following = true }
                        .onDisappear { following = false }
                }
                .padding(.horizontal).padding(.top, 10)
            }
            .background {
                GeometryReader { area in
                    Color.clear.onChange(of: area.size) {
                        if following { reader.scrollTo("bottom", anchor: .bottom) }
                    }
                }
            }
            .overlay {
                if chat.timeline.rows.isEmpty && chat.archive.isEmpty && !editing {
                    VStack(spacing: 12) {
                        Image(systemName: "bubble.left.and.text.bubble.right.fill").font(.largeTitle)
                            .foregroundStyle(.red)
                        Text(chat.canWrite ? "欢迎回来，随时开始吧" : chat.status).font(.headline)
                    }.padding().allowsHitTesting(false)
                }
            }
            .defaultScrollAnchor(.bottom)
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: chat.timeline.rows.last?.id) {
                if following { reader.scrollTo("bottom", anchor: .bottom) }
            }
            .onChange(of: chat.timeline.rows.last?.text.count) {
                if following { reader.scrollTo("bottom", anchor: .bottom) }
            }
            .onChange(of: chat.sending) {
                if chat.sending {
                    following = true
                    reader.scrollTo("bottom", anchor: .bottom)
                }
            }
            .overlay(alignment: .bottomTrailing) {
                if !following {
                    Button("回到最新", systemImage: "arrow.down") {
                        following = true
                        reader.scrollTo("bottom", anchor: .bottom)
                    }.labelStyle(.iconOnly).buttonStyle(.borderedProminent).buttonBorderShape(.circle)
                        .controlSize(.large).padding(8)
                }
            }
        }
    }

    private func composer(_ sizing: ComposerSizing) -> some View {
        @Bindable var model = chat
        let layout = sizing.compact ? AnyLayout(HStackLayout(spacing: 6)) : AnyLayout(VStackLayout(spacing: 0))
        return layout {
            if chat.canWrite || !chat.draft.isEmpty {
                TextField("发消息", text: $model.draft, axis: .vertical)
                    .lineLimit(1...sizing.lines)
                    .focused($editing)
                    .padding(.horizontal, 6)
                    .padding(.vertical, sizing.compact ? 4 : 10)
                    .disabled(!chat.canWrite || chat.sending || chat.pending != nil)
            }
            HStack(spacing: 8) {
                if chat.pending != nil && !chat.sending {
                    Button("送达未确认，核对历史") { confirmDiscard = true }.frame(minHeight: 44)
                } else if !sizing.compact || !editing {
                    Button {
                        showingNote = true
                    } label: {
                        Label(
                            chat.note.isEmpty || !chat.canWrite ? chat.status : chat.note,
                            systemImage: "info.circle"
                        )
                        .lineLimit(sizing.compact ? 1 : 2)
                        .multilineTextAlignment(.leading)
                        .padding(.horizontal, 10).padding(.vertical, 6)
                        .background(Color.accentColor.opacity(0.10), in: Capsule())
                    }.frame(minHeight: 44)
                    if !chat.canWrite && !sizing.compact { Text("只读").foregroundStyle(.secondary) }
                }
                if !sizing.compact { Spacer(minLength: 0) }
                if chat.sending {
                    ProgressView().frame(width: 44, height: 44)
                } else if chat.canWrite {
                    if editing && chat.draft.isEmpty {
                        Button {
                            editing = false
                        } label: {
                            Image(systemName: "keyboard.chevron.compact.down").font(.title2).frame(
                                width: 44, height: 44)
                        }.accessibilityLabel("收起键盘")
                    } else {
                        Button {
                            editing = false
                            Task { await chat.send() }
                        } label: {
                            Image(systemName: "arrow.up.circle.fill").font(.system(size: 34))
                                .frame(width: 44, height: 44)
                        }
                        .accessibilityLabel("发送").disabled(!chat.ready)
                    }
                }
            }.font(.footnote)
        }
        .padding(.horizontal, 12).padding(.vertical, sizing.compact ? 0 : 6)
        .background(Color(uiColor: .secondarySystemBackground), in: RoundedRectangle(cornerRadius: 26))
        .padding(.horizontal, 12).padding(.bottom, sizing.compact ? 2 : 8)
    }

}

private struct MessageRow: View {
    let item: ChatMessage
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        if item.role == "boundary" {
            Text(item.text).font(.caption).foregroundStyle(.secondary).frame(maxWidth: .infinity)
        } else {
            let mine = item.role == "user"
            VStack(alignment: mine ? .trailing : .leading, spacing: 5) {
                AdaptiveLabels {
                    Text(mine ? "我" : item.phase == "commentary" ? "进展" : "回复").bold()
                    if let time = item.timestamp, let date = parseDate(time) {
                        Text(date, format: .dateTime.month().day().hour().minute())
                    }
                    if item.queued == true { Text("排队中") }
                    if item.streaming == true { Text("生成中") }
                }.font(.caption).foregroundStyle(.secondary)
                Text(verbatim: item.text.isEmpty ? "（非文本消息）" : item.text)
                    .textSelection(.enabled).lineSpacing(3)
                    .foregroundStyle(item.phase == "error" ? Color.red : Color.primary)
                    .padding(mine ? 12 : 0)
                    .background(
                        mine ? Color.accentColor.opacity(0.10) : .clear,
                        in: RoundedRectangle(cornerRadius: 16))
            }
            .frame(maxWidth: .infinity, alignment: mine ? .trailing : .leading)
            .padding(.leading, mine && !typeSize.isAccessibilitySize ? 24 : 0)
        }
    }

    private func parseDate(_ value: String) -> Date? {
        (try? Date(value, strategy: .iso8601.time(includingFractionalSeconds: true)))
            ?? (try? Date(value, strategy: .iso8601))
    }
}
// Keep each label intact. At large text sizes prefer another line to truncation.
private struct AdaptiveLabels<Content: View>: View {
    @ViewBuilder let content: () -> Content

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) { content() }.fixedSize(horizontal: true, vertical: false)
            VStack(alignment: .leading, spacing: 3) { content() }.fixedSize(horizontal: false, vertical: true)
        }
    }
}
