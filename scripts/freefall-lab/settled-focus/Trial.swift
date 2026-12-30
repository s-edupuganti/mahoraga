import Foundation

// CLIENT_STATE

// Identical displayed titles. Only the fixture knows these identities.
struct Editor: Equatable {
    var app = 1, window = 2, document: Int? = 3, frame = 4
    var secure = false, stopped = false
}

typealias Focus = (role: String, title: String, context: String)
enum AXPermission { static var trusted = true }
enum AXSearch {
    static var missing = false
    static func focus(of editor: Editor) -> Focus? {
        missing ? nil : (editor.secure ? "AXSecureTextField" : "AXTextArea", "First Text View", "")
    }
}

// The test decides when a queued read returns on the main thread.
final class DispatchQueue {
    enum Priority { case utility }
    static let worker = DispatchQueue(), main = DispatchQueue()
    static func global(qos: Priority) -> DispatchQueue { worker }
    var pending: (() -> Void)?
    func async(_ block: @escaping () -> Void) {
        precondition(pending == nil)
        pending = block
    }
    func finish() { pending?(); pending = nil }
}

struct Report: Encodable {
    let type = "client.state"
    let ts: Double
    let data: ClientState
}

final class Publisher {
    struct Held { let names: [String] = [] }
    struct Executor { let held = Held() }
    let executor = Executor()
    var editor = Editor(), p = (x: 0.0, y: 0.0)
    var frontName = "TextEdit"
    var lastRanCmd = "c_000000000001"
    var lastState: ClientState?, lastFocus: Focus?, lastFocusAfter: String?
    var readingFocus = false

    // An independent observation arms one command, never a report of focus.
    let expected = Editor()
    var after = "c_000000000001"
    var finishedAt = 10.0
    var settled = false, lostTarget = false
    var pending: (start: Double, target: Editor)?
    var sample: (start: Double, end: Double, target: Editor)?

    func prepare(_ state: inout ClientState, _ coarse: inout ClientState, at now: Double) {
        let cutoff = finishedAt + lag
        if editor != expected { lostTarget = true }
        guard !lostTarget, let sample, sample.target == expected,
              AXPermission.trusted, state.ax_focus?.role == "AXTextArea",
              lastRanCmd == after, state.ax_focus?.after_cmd == after,
              sample.start >= finishedAt, sample.end >= sample.start, sample.end <= now,
              sample.end - sample.start <= 0.25,
              now - sample.start <= 0.6,
              // An unrelated state change cannot make a pre-settle read fresh.
              now < cutoff || sample.start >= cutoff || coarse == lastState else {
            state.ax_focus = nil
            coarse.ax_focus = nil
            return
        }
        if !settled && sample.start >= cutoff {
            settled = true
            lastState = nil  // allow this measurement through dedup once
        }
    }

    func poll(_ now: Double) {
        // READ
        s.frontmost_bundle = editor.app == 1 ? "com.apple.TextEdit" : "com.example.Other"
        // COARSE
        if scenario != "stock" { prepare(&s, &coarse, at: now) }
        // DEDUP
        if scenario == "stable", now >= finishedAt + lag {
            precondition(sample?.start == 11.25 && sample?.end == 11.30)
        }
        print(String(decoding: try! JSONEncoder().encode(Report(ts: now, data: s)), as: UTF8.self))
    }

    func complete(_ now: Double) {
        guard let pending else { return }
        self.pending = nil
        if pending.target != expected || editor != expected { lostTarget = true }
        sample = pending.target == editor ? (pending.start, now, editor) : nil
        DispatchQueue.worker.finish()
        DispatchQueue.main.finish()
    }
}

let scenario = CommandLine.arguments[1]
let lag = Double(CommandLine.arguments[2])!
let client = Publisher()
for tick in 0..<120 {
    let now = 10.25 + Double(tick) * 0.5
    if tick == 2 {
        if scenario == "secure" { client.editor.secure = true }
        if scenario == "missing" { AXSearch.missing = true }
        if scenario == "untrusted" { AXPermission.trusted = false }
        if scenario == "early" { client.p.x = 50 }
    }
    if tick == 3 && scenario != "stable" && scenario != "stock" {
        client.p.x = 100  // unrelated state change must not refresh old evidence
        if scenario == "returned" { client.editor.window = 2 }
    }
    client.poll(now)
    if tick == 2 {
        if scenario == "command" || scenario == "second" {
            client.lastRanCmd = "c_000000000002"
            if scenario == "second" {
                client.after = client.lastRanCmd
                client.finishedAt = 11.3
                client.settled = false
            }
        }
        if scenario == "stop" { client.editor.stopped = true }
        if scenario == "app" { client.editor.app += 1 }
        if scenario == "window" || scenario == "returned" { client.editor.window += 1 }
        if scenario == "document" { client.editor.document = 5 }
        if scenario == "unknown" { client.editor.document = nil }
        if scenario == "frame" { client.editor.frame += 1 }
    }
    if tick >= 2 && ["early", "stalled"].contains(scenario) { continue }
    client.complete(now + (tick >= 2 && scenario == "late" ? 0.4 : 0.05))
}
