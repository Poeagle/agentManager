import Foundation

extension JSONDecoder {
    static var platform: JSONDecoder {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return decoder
    }
}

extension JSONEncoder {
    static var platform: JSONEncoder {
        let encoder = JSONEncoder()
        encoder.keyEncodingStrategy = .convertToSnakeCase
        return encoder
    }
}

struct User: Decodable {
    let id, username: String
}

struct Project: Decodable, Identifiable {
    let id, name: String
    let description: String?
}

struct Agent: Decodable, Identifiable {
    struct Descriptor: Decodable {
        let label: String
        let capabilities: [String: Bool]
    }
    let id, status: String
    let projectId, createdByUserId, myAccessLevel, parentSessionId: String?
    let tabName, nativeTitle, contentSummary, task, mode: String?
    let tabClosed: Bool?
    let agent: Descriptor

    var title: String {
        for value in [tabName, nativeTitle, contentSummary, task] {
            if let value, !value.isEmpty { return String(value.prefix(80)) }
        }
        return agent.label
    }

    var readable: Bool {
        tabClosed != true && mode != "terminal" && agent.capabilities["history"] == true
    }

    func writable(grant: String?) -> Bool {
        let levels: Set<String> = ["write", "delete"]
        return readable && levels.contains(grant ?? "") && levels.contains(myAccessLevel ?? "")
            && parentSessionId == nil && agent.capabilities["input"] == true
    }
}

struct ChatMessage: Decodable, Identifiable {
    struct Compaction: Decodable { let replacesMessageId: String? }
    let id, role: String
    var text: String
    var clientId: String?
    var phase: String?
    var queued: Bool?
    var streaming: Bool?
    var sequence: Int?
    var timestamp: String?
    var compaction: Compaction?
}

struct HistoryPage: Decodable {
    let sessionId: String
    let nativeId: String?
    let messages: [ChatMessage]
    let hasMore, reset: Bool
}

struct ArchivePage: Decodable {
    struct Row: Decodable {
        let id, kind: String
        let text, timestamp, clientId: String?
        var message: ChatMessage {
            let labels = ["new": "新对话", "brief": "简要压缩", "compact": "上下文压缩", "switch": "切换引擎"]
            return ChatMessage(
                id: "archive-" + id, role: text == nil ? "boundary" : kind == "user" ? "user" : "assistant",
                text: text ?? labels[kind] ?? "对话分界", clientId: clientId,
                phase: kind == "progress" ? "commentary" : nil, timestamp: timestamp)
        }
    }
    let rows: [Row]
    let before: String?
    let state: String
}

struct Input: Encodable {
    let input, expectedNativeId: String
    let clientId = UUID().uuidString
    let source = "conversation"
    var guardToken: String?
}

struct Receipt: Decodable {
    let status: String
    let nativeId: String?
}

struct Frame: Decodable {
    struct Delta: Decodable {
        let id: String
        let offset: Int
        let text: String
    }
    struct State: Decodable { let busy: Bool? }
    let type: String
    let streamId, nativeId: String?
    let streamSeq: Int?
    let baseline, reset, busy: Bool?
    let state: State?
    let upserts, messages: [ChatMessage]?
    let deltas: [Delta]?
}

enum SyncError: Error { case refresh }

struct Timeline {
    private(set) var rows: [ChatMessage] = []
    private var stream: String?
    private var sequence = 0
    private(set) var busy = false

    mutating func merge(_ messages: [ChatMessage], earlier: Bool = false) {
        guard !messages.isEmpty else { return }
        var added = [ChatMessage]()
        for var msg in messages {
            if let old = msg.compaction?.replacesMessageId {
                rows.removeAll { $0.id == old }
            }
            if let i = rows.firstIndex(where: {
                $0.id == msg.id
                    || (msg.role == "user" && $0.role == "user" && msg.clientId != nil
                        && $0.clientId == msg.clientId)
            }) {
                if earlier { continue }
                msg.clientId = msg.clientId ?? rows[i].clientId
                msg.sequence = msg.sequence ?? rows[i].sequence
                rows[i] = msg
            } else if earlier {
                if !added.contains(where: { $0.id == msg.id }) { added.append(msg) }
            } else {
                rows.append(msg)
            }
        }
        if earlier { rows.insert(contentsOf: added, at: 0) }
        if messages.contains(where: { $0.sequence != nil }) {
            let slots = rows.indices.filter { rows[$0].sequence != nil }
            let ordered = slots.map { rows[$0] }.sorted { $0.sequence! < $1.sequence! }
            for (i, msg) in zip(slots, ordered) { rows[i] = msg }
        }
    }

    mutating func apply(_ frame: Frame, native: String) throws {
        if let id = frame.nativeId, id != native { throw SyncError.refresh }
        if let id = frame.streamId, let number = frame.streamSeq {
            if stream != nil && frame.baseline != true {
                guard stream == id else { throw SyncError.refresh }
                if number <= sequence { return }
                guard number > 0 && number - 1 == sequence else { throw SyncError.refresh }
            }
            stream = id
            sequence = number
        }
        if frame.reset == true { throw SyncError.refresh }
        busy = frame.busy ?? frame.state?.busy ?? busy
        switch frame.type {
        case "patch":
            merge(frame.upserts ?? [])
            for delta in frame.deltas ?? [] {
                guard let index = rows.firstIndex(where: { $0.id == delta.id }) else { throw SyncError.refresh }
                // The server counts offsets in JavaScript UTF-16 code units.
                let current = rows[index].text.utf16
                if delta.offset == current.count {
                    rows[index].text += delta.text
                    rows[index].streaming = true
                } else if delta.offset < 0 || delta.offset > current.count
                    || !current.dropFirst(delta.offset).starts(with: delta.text.utf16)
                {
                    throw SyncError.refresh
                }
            }
        case "queue", "history", "input_reconciliation", "snapshot":
            merge(frame.messages ?? [])
        default: break
        }
    }
}

struct ProjectGroup: Identifiable {
    let project: Project
    let agents: [Agent]
    var id: String { project.id }

    static func matching(_ search: String, projects: [Project], rows: [String: [Agent]]) -> [Self] {
        let term = search.trimmingCharacters(in: .whitespacesAndNewlines)
        return projects.compactMap { project in
            let projectMatches = term.isEmpty || project.name.localizedCaseInsensitiveContains(term)
            let agents = (rows[project.id] ?? []).filter {
                $0.projectId == project.id && (projectMatches || $0.title.localizedCaseInsensitiveContains(term))
            }
            if !projectMatches && agents.isEmpty { return nil }
            return Self(project: project, agents: agents)
        }
    }
}
