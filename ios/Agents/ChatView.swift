import SwiftUI

@MainActor
struct ChatView: View {
    @State private var chat: Conversation
    @Environment(\.scenePhase) private var phase
    @State private var following = true
    @State private var confirmDiscard = false
    @FocusState private var editing: Bool

    init(account: Account, agent: Agent) {
        _chat = State(initialValue: Conversation(account: account, agent: agent))
    }

    var body: some View {
        messages
            .navigationTitle(chat.agent.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("刷新对话", systemImage: "arrow.clockwise") { chat.revision += 1 }
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) { composer }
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
                    }.buttonStyle(.borderedProminent).buttonBorderShape(.capsule).padding()
                }
            }
        }
    }

    private var composer: some View {
        @Bindable var model = chat
        return VStack(spacing: 8) {
            Divider()
            HStack {
                Text(chat.status)
                Spacer()
                if chat.sending {
                    ProgressView()
                } else if chat.pending != nil {
                    Button("送达未确认，核对历史") { confirmDiscard = true }
                } else if !chat.note.isEmpty {
                    Text(chat.note).multilineTextAlignment(.trailing)
                } else if !chat.canWrite {
                    Text("只读")
                }
            }.font(.footnote).foregroundStyle(.secondary)
            if chat.canWrite || !chat.draft.isEmpty {
                HStack(alignment: .bottom) {
                    TextField("发送消息", text: $model.draft, axis: .vertical)
                        .lineLimit(1...5)
                        .focused($editing)
                        .padding(11)
                        .background(
                            Color(uiColor: .secondarySystemBackground), in: RoundedRectangle(cornerRadius: 16)
                        )
                        .disabled(!chat.canWrite || chat.sending || chat.pending != nil)
                    Button {
                        editing = false
                        Task { await chat.send() }
                    } label: {
                        Image(systemName: "arrow.up.circle.fill").font(.largeTitle)
                            .frame(width: 44, height: 44)
                    }
                    .accessibilityLabel("发送").disabled(!chat.ready)
                }
            }
        }
        .padding(.horizontal).padding(.bottom, 8)
        .background(Color(uiColor: .systemBackground))
    }
}

private struct MessageRow: View {
    let item: ChatMessage

    var body: some View {
        if item.role == "boundary" {
            Text(item.text).font(.caption).foregroundStyle(.secondary).frame(maxWidth: .infinity)
        } else {
            let mine = item.role == "user"
            VStack(alignment: mine ? .trailing : .leading, spacing: 5) {
                HStack(spacing: 6) {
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
            .padding(.leading, mine ? 32 : 0)
        }
    }

    private func parseDate(_ value: String) -> Date? {
        (try? Date(value, strategy: .iso8601.time(includingFractionalSeconds: true)))
            ?? (try? Date(value, strategy: .iso8601))
    }
}
