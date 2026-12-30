import Foundation
@testable import FreefallCore
@testable import FreefallClient

/// Sits between the pinned `Executor` and whatever posts its events, so Stop acts between two
/// events of one command, not after it.
final class StopGate: EventPoster {
    /// What is known about the input once Stop is done. From then on nothing is posted.
    struct Ack: Equatable {
        var released: [String]  // was down at Stop, and is up by a reading of its own
        var unknown: [String]  // may still be down: the gate stays paused
    }
    enum End: Equatable { case finished, stopped, declined, paused, failed(String) }
    struct Stopped: Error {}

    weak var executor: Executor?
    private let inner: EventPoster
    private let settle: TimeInterval
    private let isDown: (String) -> Bool?
    /// For the trial: runs in `stop()` after it has asked, before it has the lock.
    var beforeStopLocks: (() -> Void)?

    private let flag = NSLock()
    private var requested = false
    private var stops = 0  // how often Stop was pressed
    private var pending = 0  // calls of `stop()` that have not acknowledged yet

    // Everything below is guarded by `lock`, which is held while an event is posted.
    private let lock = NSLock()
    private var job = 0
    private var busy = false
    private var held = HeldState()
    private var pressedAt: (x: Double, y: Double)?
    private var lastPoint: (x: Double, y: Double)?
    private var pressed: [String: PostTarget] = [:]  // all input pressed since the last resume
    private var ack: Ack?
    private var covered = 0  // `ack` answers every Stop up to this one

    /// `isDown` reads one key or button ("shift", "mouse_left") from somewhere other than the
    /// poster. nil: it cannot be read. `settle`: how long a release may take to show there.
    init(_ inner: EventPoster, settle: TimeInterval, isDown: @escaping (String) -> Bool?) {
        self.inner = inner
        self.settle = settle
        self.isDown = isDown
    }

    // MARK: - Running

    /// Runs commands in order. `approve` may block for as long as a person needs.
    func run(_ commands: [Command], mapping: Mapping?, approve: (Command) -> Bool) -> End {
        guard let executor, let id = locked({ stopRequested ? nil : job }) else { return .paused }
        for command in commands {
            guard approve(command) else { return .declined }
            // A Stop, or a Stop and a resume, may have come while the person was asked.
            guard locked({ enter(id) }) else { return .stopped }
            let out = executor.execute(command, mapping: mapping)
            // The executor drops a release it could not post. This gate still has it as down.
            if !stopRequested, Set(executor.held.names) != Set(locked { held.names }) { _ = stop() }
            locked { busy = false }
            if stopRequested { return .stopped }
            if !out.ok { return .failed(out.error ?? out.via) }
        }
        return .finished
    }

    private func enter(_ id: Int) -> Bool {
        guard !stopRequested, id == job, !busy else { return false }
        busy = true
        return true
    }

    func post(_ e: OSEvent, to target: PostTarget) throws {
        if e.kind == .sleep { return try pause(e.ms) }
        // First without the lock: `resume` holds it while the executor lets go of what it had.
        guard !stopRequested else { throw Stopped() }
        try locked {
            guard !stopRequested else { throw Stopped() }  // pressed while this waited its turn
            let point = e.x.flatMap { x in e.y.map { (x: x, y: $0) } }
            // Noted before it is posted: a press that fails halfway may still be down.
            switch e.kind {
            case .keyDown:
                guard let key = e.key else { break }
                if !held.keys.contains(key) { held.keys.append(key) }
                pressed[key] = target
            case .mouseDown:
                held.button = e.button
                pressedAt = point ?? lastPoint
                pressed[Self.name(e)] = target
            default: break
            }
            try inner.post(e, to: target)
            if let point { lastPoint = point }
            switch e.kind {
            case .keyUp: held.keys.removeAll { $0 == e.key }
            case .mouseUp: held.button = nil
            default: break
            }
        }
    }

    private func pause(_ ms: Int) throws {
        let end = ProcessInfo.processInfo.systemUptime + Double(ms) / 1000
        while true {
            if stopRequested { throw Stopped() }
            let left = end - ProcessInfo.processInfo.systemUptime
            if left <= 0 { return }
            usleep(useconds_t(min(left, 0.005) * 1_000_000) + 1)
        }
    }

    // MARK: - Stop

    var stopRequested: Bool { flagged { requested } }

    /// Stop was pressed. Never waits: at most the event being posted right now still goes out.
    /// What is held stays down until `stop()`, so call that next.
    func requestStop() { flagged { ask() } }

    private func ask() {
        requested = true
        stops += 1
    }

    /// Stop, let go of what this gate pressed, and say what is known. Safe to call again.
    func stop() -> Ack {
        flagged {
            ask()
            pending += 1
        }
        beforeStopLocks?()
        return locked {
            covered = flagged { stops }
            defer { flagged { pending -= 1 } }
            if let ack { return ack }
            job += 1
            let names = held.names
            // The button first, back where it went down, then the keys: Freefall's own order.
            for e in EventPlanner.releaseAll(&held, at: pressedAt) {
                // Whether it worked is for the reading to say, not for the poster.
                try? inner.post(e, to: pressed[Self.name(e)] ?? .system)
            }
            let deadline = ProcessInfo.processInfo.systemUptime + settle
            var unknown = notUp()
            while !unknown.isEmpty, ProcessInfo.processInfo.systemUptime < deadline {
                usleep(5000)
                unknown = notUp()
            }
            let done = Ack(released: names.filter { !unknown.contains($0) }, unknown: unknown)
            ack = done
            return done
        }
    }

    /// Only for a person. Sends nothing, and refuses while anything may still be down or the
    /// stopped command has not returned. A Stop that `stop()` has not acknowledged yet wins, whether
    /// it was pressed before or during this: the gate stays closed, and what was acknowledged still
    /// stands because nothing was posted.
    func resume() -> Bool {
        locked {
            guard ack != nil, !busy, notUp().isEmpty else { return false }
            executor?.releaseAll()  // still closed, so this only clears what it believes is held
            return flagged {
                guard pending == 0, stops == covered else { return false }
                pressed = [:]
                ack = nil
                requested = false
                return true
            }
        }
    }

    private func notUp() -> [String] { pressed.keys.filter { isDown($0) != false }.sorted() }

    private static func name(_ e: OSEvent) -> String { e.key ?? "mouse_\(e.button.rawValue)" }

    /// May be taken while `lock` is held, never the other way round.
    private func flagged<T>(_ body: () -> T) -> T {
        flag.lock()
        defer { flag.unlock() }
        return body()
    }

    private func locked<T>(_ body: () throws -> T) rethrows -> T {
        lock.lock()
        defer { lock.unlock() }
        return try body()
    }
}
