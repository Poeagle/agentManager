import Foundation
import Observation

#if canImport(FoundationNetworking)
    import FoundationNetworking
#endif

@MainActor @Observable
final class Account {
    let client: Client
    let user: User
    var expired = false
    // Keep drafts and unconfirmed deliveries scoped to the signed-in account and agent.
    var drafts: [String: String] = [:]
    var pending: [String: Input] = [:]

    init(client: Client, user: User) {
        self.client = client
        self.user = user
    }

    func describe(_ error: Error) -> String {
        if (error as? ClientError)?.status == 401 { expired = true }
        if error is URLError { return "连接失败，请检查 VPN、服务器地址和证书。" }
        return error.localizedDescription
    }
}

@MainActor @Observable
final class Conversation {
    let account: Account
    let agent: Agent
    private(set) var timeline = Timeline()
    private(set) var archive: [ChatMessage] = []
    private(set) var status = "连接中"
    private(set) var canWrite = false
    private(set) var sending = false
    private(set) var paging = false
    private(set) var earlier = false
    private(set) var note = ""
    var confirmation: Input?
    var reminder = ""
    var revision = 0
    private var native: String?
    private var before: String?
    private var archiveBefore: String?
    private var generation = UUID()

    init(account: Account, agent: Agent) {
        self.account = account
        self.agent = agent
    }

    var draft: String {
        get { account.drafts[agent.id] ?? "" }
        set { account.drafts[agent.id] = newValue.isEmpty ? nil : newValue }
    }

    var pending: Input? { account.pending[agent.id] }
    var ready: Bool {
        canWrite && !sending && pending == nil && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func reconcile() {
        if let input = pending,
            timeline.rows.contains(where: { $0.role == "user" && $0.clientId == input.clientId })
        {
            account.pending[agent.id] = nil
            if draft == input.input { draft = "" }
            note = ""
        }
    }

    func discardPending() {
        account.pending[agent.id] = nil
        note = ""
    }

    func send(confirmed: Input? = nil) async {
        guard ready, let native else { return }
        let input = confirmed ?? Input(input: draft, expectedNativeId: native)
        guard input.input == draft, input.expectedNativeId == native else {
            note = "对话或内容已变化，请核对后重新发送。"
            return
        }
        guard input.input.utf8.count <= 65536 else {
            note = "消息超过 64 KiB，请分段发送。"
            return
        }
        sending = true
        defer { sending = false }
        account.pending[agent.id] = input
        note = ""
        do {
            let receipt = try await account.client.send(input, to: agent.id)
            guard ["submitted", "queued"].contains(receipt.status) else { throw SyncError.refresh }
            if pending?.clientId == input.clientId {
                account.pending[agent.id] = nil
                if draft == input.input { draft = "" }
                note = receipt.status == "queued" ? "已排队" : "已提交"
            }
            if let newID = receipt.nativeId, newID != native { revision += 1 }
        } catch {
            guard pending?.clientId == input.clientId else { return }
            guard let failure = error as? ClientError, failure.rejected else {
                // Reconcile with history on reconnect. Never replay an ambiguous POST.
                revision += 1
                return
            }
            account.pending[agent.id] = nil
            if let check = failure.reminder, check.requiredAction == nil, check.needsConfirmation,
                let token = check.token, draft == input.input
            {
                var next = input
                next.guardToken = token
                reminder =
                    check.contextPercent.map { "当前上下文已使用 \($0.formatted())%，仍要发送吗？" } ?? "当前会话触发了发送提醒，仍要发送吗？"
                confirmation = next
            } else {
                note = account.describe(failure)
                if failure.status == 409 { revision += 1 }
                if failure.status == 403 { canWrite = false }
            }
        }
    }

    func loadEarlier() async {
        guard earlier, !paging, let native else { return }
        let current = generation
        paging = true
        note = ""
        defer { if generation == current { paging = false } }
        do {
            if let before {
                let page = try await account.client.history(agent.id, before: before)
                guard current == generation else { return }
                guard !page.reset, native == page.nativeId else {
                    revision += 1
                    return
                }
                timeline.merge(page.messages, earlier: true)
                self.before = page.hasMore ? page.messages.first?.id : nil
                earlier = self.before != nil || agent.createdByUserId == account.user.id
            } else {
                let page = try await account.client.archive(agent.id, native: native, before: archiveBefore)
                guard current == generation else { return }
                guard page.state == "ready" else {
                    note = page.state == "pending" ? "正在归档，请稍后重试。" : "归档读取失败。"
                    return
                }
                archive.insert(contentsOf: page.rows.map(\.message), at: 0)
                archiveBefore = page.before
                earlier = archiveBefore != nil
            }
        } catch {
            guard generation == current else { return }
            note = account.describe(error)
            if (error as? ClientError)?.status == 409 { revision += 1 }
        }
    }

    // Owned by the visible SwiftUI task. A new connection always gets a new baseline.
    func observe() async {
        var delay = 1
        while !Task.isCancelled {
            let current = UUID()
            generation = current
            paging = false
            canWrite = false
            status = "连接中"
            do {
                let page = try await account.client.history(agent.id)
                try Task.checkCancellation()
                guard generation == current else { return }
                timeline = Timeline()
                timeline.merge(page.messages)
                archive = []
                archiveBefore = nil
                native = page.nativeId
                before = page.hasMore ? page.messages.first?.id : nil
                earlier = before != nil || (native != nil && agent.createdByUserId == account.user.id)
                reconcile()
                let level = try await account.client.permission()
                try Task.checkCancellation()
                guard generation == current else { return }
                guard let native else {
                    status = "尚未绑定对话"
                    return
                }
                canWrite = agent.writable(grant: level)
                guard agent.agent.capabilities["stream"] == true else {
                    status = "仅手动刷新"
                    return
                }
                let socket = try account.client.stream(agent.id)
                socket.resume()
                defer { socket.cancel(with: .goingAway, reason: nil) }
                var lastFrame = ContinuousClock.now
                let watchdog = Task { @MainActor in
                    while !Task.isCancelled {
                        try await Task.sleep(for: .seconds(15))
                        if lastFrame.duration(to: .now) > .seconds(60) {
                            socket.cancel(with: .goingAway, reason: nil)
                            return
                        }
                    }
                }
                defer { watchdog.cancel() }
                try await withTaskCancellationHandler {
                    while !Task.isCancelled {
                        let message = try await socket.receive()
                        try Task.checkCancellation()
                        guard generation == current else { return }
                        lastFrame = .now
                        let data: Data
                        switch message {
                        case .string(let string): data = Data(string.utf8)
                        case .data(let bytes): data = bytes
                        @unknown default: continue
                        }
                        let frame = try JSONDecoder.platform.decode(Frame.self, from: data)
                        if frame.type == "heartbeat" { continue }
                        try timeline.apply(frame, native: native)
                        reconcile()
                        if frame.type == "unavailable" { status = "实时连接暂不可用" }
                        if ["history", "snapshot", "patch"].contains(frame.type) {
                            status = timeline.busy ? "回复中" : "已连接"
                            delay = 1
                        }
                    }
                } onCancel: {
                    socket.cancel(with: .goingAway, reason: nil)
                }
            } catch {
                guard !Task.isCancelled, generation == current else { return }
                canWrite = false
                if let error = error as? ClientError, [401, 403, 404].contains(error.status) {
                    timeline = Timeline()
                    archive = []
                    earlier = false
                    status = account.describe(error)
                    return
                }
                status = "连接中断，\(delay) 秒后重试"
                try? await Task.sleep(for: .seconds(delay))
                delay = min(delay * 2, 30)
            }
        }
    }
}

// The parent proposes the height remaining inside the keyboard and navigation safe areas.
struct ComposerSizing {
    let lines: Int
    let compact: Bool

    init(height: Double, lineHeight: Double) {
        compact = height < 260
        // Keep the transcript visible even while composing a long reply.
        let budget = max(0, height * 0.4 - 64)
        lines = compact ? 1 : Int(min(5, max(1, budget / max(1, lineHeight))))
    }
}
