import Foundation
@testable import FreefallCore
@testable import FreefallClient

// Synthetic identities local to this trial. A missing reading is never a wildcard.
struct Reading {
    var process, keysProcess: ProcessIdentity?
    var bundle, keysBundle: String?
    var window, document, field, after: Int?
    var front, dialog, writable: Bool?
    var input: FocusedInput

    var safe: Bool {
        guard let p = process, p.pid > 0, p.startSec > 0, (0..<1_000_000).contains(p.startUsec),
              p == keysProcess, bundle == "com.apple.TextEdit", keysBundle == bundle,
              [window, document, field, after].allSatisfy({ ($0 ?? 0) > 0 }),
              front == true, dialog == false, writable == true else { return false }
        return input.role == "AXTextArea" && !input.name.isEmpty && input.editable
            && !input.isSecure && input.inFrontWindow()
    }
}

enum Result { case held, verified, unknown, saveRequested }

// One synchronous, single-use binding for one blank document. The only output
// is a fixture document. No native poster or alternate dispatch path exists here.
final class Editor: EventPoster {
    private enum Phase { case ready, typed, closed }
    private enum Refusal: Error { case changed }
    private var phase = Phase.ready
    private var stopped = false
    private var permit: (after: Int, value: String)?
    private let observed: Reading
    private let insertionID: Int
    private let read: () -> Reading?
    private let latest: () -> Int?
    private let execute: (Command, EventPoster) -> ExecOutcome
    private let sink: Document

    init(observed: Reading, insertionID: Int, read: @escaping () -> Reading?, latest: @escaping () -> Int?,
         execute: @escaping (Command, EventPoster) -> ExecOutcome, sink: Document) {
        self.observed = observed
        self.insertionID = insertionID
        self.read = read
        self.latest = latest
        self.execute = execute
        self.sink = sink
        if !observed.safe || observed.input.readValue() != "" || observed.after != latest() {
            phase = .closed
        }
    }

    private func matches(_ after: Int, value: String) -> Bool {
        guard let process = observed.process, let now = read(), now.safe,
              ProcessIdentity.stillBound(process, current: now.process),
              now.window == observed.window, now.document == observed.document, now.field == observed.field,
              Executor.sameField(observed.input, now.input), now.after == after,
              now.input.readValue() == value else { return false }
        return latest() == after && !stopped
    }

    func insert() -> Result {
        guard phase == .ready else { return .held }
        phase = .closed
        guard let after = observed.after, insertionID > after,
              matches(after, value: "") else { return .held }
        permit = (after, "")
        defer { permit = nil }
        let before = sink.events.log.count
        let outcome = execute(.type(text: greeting), self)
        guard sink.events.log.count > before else { return .held }
        guard outcome.ok, matches(after, value: greeting) else { return .unknown }
        phase = .typed
        return .verified
    }

    func save() -> Result {
        guard phase == .typed else { return .held }
        phase = .closed
        guard matches(insertionID, value: greeting) else { return .held }
        permit = (insertionID, greeting)
        defer { permit = nil }
        let before = sink.events.log.count
        let outcome = execute(.press(keys: ["cmd", "s"]), self)
        guard sink.events.log.count > before else { return .held }
        return outcome.ok ? .saveRequested : .unknown
    }

    func stop() {
        phase = .closed
        stopped = true
    }

    func post(_ event: OSEvent, to target: PostTarget) throws {
        // Recheck immediately before each chunk/key down, never block key releases.
        if event.kind == .unicode || event.kind == .keyDown {
            guard let p = permit, matches(p.after, value: p.value) else { throw Refusal.changed }
        }
        try sink.post(event, to: target)
    }
}
