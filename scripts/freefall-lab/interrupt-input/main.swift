import Foundation
@testable import FreefallCore
@testable import FreefallClient

func check(_ result: Bool, _ label: String = "", line: Int = #line) {
    if !result {
        print("Failed line \(line) \(label)")
        exit(1)
    }
}

fenceAppKit()

// A deadlock fails the trial.
DispatchQueue.global().asyncAfter(deadline: .now() + 60) {
    print("Failed: still running after a minute")
    exit(1)
}

/// An emulated Mac. What is down is its own record, apart from what the controller believes.
final class Desk: EventPoster {
    struct Failed: Error {}

    private let lock = NSLock()
    private var events: [OSEvent] = []
    private var isDown: Set<String> = []
    private var typed = ""
    /// Runs in the middle of delivery, on the thread that posts.
    var onEvent: ((OSEvent, Int) -> Void)?
    var onRead: (() -> Void)?  // on the thread that reads
    var refusesUp: Set<String> = []  // posting the release fails
    var sticks: Set<String> = []  // the release is accepted, but the input stays down
    var unreadable: Set<String> = []
    var lateUp: TimeInterval = 0

    private func locked<T>(_ body: () -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return body()
    }

    var log: [OSEvent] { locked { events } }
    var down: Set<String> { locked { isDown } }
    var text: String { locked { typed } }
    var kinds: [OSEvent.Kind] { log.map(\.kind) }
    var drop: OSEvent? { log.last { $0.kind == .mouseUp } }

    func read(_ name: String) -> Bool? {
        onRead?()
        return unreadable.contains(name) ? nil : down.contains(name)
    }

    func post(_ e: OSEvent, to target: PostTarget) throws {
        if e.kind == .sleep {
            usleep(useconds_t(e.ms) * 1000)
            return
        }
        let name = e.key ?? "mouse_\(e.button.rawValue)"
        let up = e.kind == .keyUp || e.kind == .mouseUp
        if up, refusesUp.contains(name) { throw Failed() }
        let count: Int = locked {
            events.append(e)
            typed += e.text ?? ""
            if e.kind == .keyDown || e.kind == .mouseDown { isDown.insert(name) }
            if up, !sticks.contains(name), lateUp == 0 { isDown.remove(name) }
            return events.count
        }
        if up, lateUp > 0 {
            DispatchQueue.global().asyncAfter(deadline: .now() + lateUp) { self.locked { _ = self.isDown.remove(name) } }
        }
        onEvent?(e, count)
    }
}

let screen = Mapping(shotW: 100, shotH: 100, display: DisplayGeometry(id: 1, x: 0, y: 0, widthPt: 100, heightPt: 100, scale: 1))
let drag = Command.drag(x1: 10, y1: 20, x2: 90, y2: 80)
let line = String(repeating: "abcdefghij", count: 40)  // 20 typed segments
let save = Command.press(keys: ["cmd", "shift", "s"])

/// The pinned Drive executor. Every default these commands reach that would read the real Mac is
/// replaced; `Fence.swift` fails the trial if one was missed.
func driver(_ poster: EventPoster, desk: Desk) -> Executor {
    let e = Executor(mode: .drive, poster: poster)
    e.frontmostPID = { 900_101 }
    e.bundleOfPID = { _ in "org.example.Editor" }
    e.menuTakesKeys = { _ in false }
    e.commandBoxHasKeyboard = { false }
    e.typesIntoSecureField = { false }
    e.pointerLocation = { (0, 0) }
    e.ownWindowAt = { _ in false }
    e.ownPillAt = { _ in false }
    e.ownOverlayOnlyAt = { _ in false }
    e.ownWindowKindAt = { _ in nil }
    e.windowStack = { [] }
    e.windowUnder = { _, _ in nil }
    e.menuBarPanelPID = { nil }
    e.openMenuItemAt = { _ in nil }
    e.mailComposeBody = { _ in false }
    e.targetAlive = { _ in false }
    e.bringForward = { _ in }
    e.focusSleep = { _ in }
    e.readElementAt = { _, _ in .unreadable }
    e.readFocus = { _ in
        var field = FocusedInput(role: "AXTextArea", editable: true, name: "Note")
        field.readValue = { desk.text }
        return .element(field)
    }
    return e
}

final class Bench {
    let desk = Desk()
    let gate: StopGate
    let executor: Executor

    init(settle: TimeInterval = 0.05) {
        gate = StopGate(desk, settle: settle, isDown: desk.read)
        executor = driver(gate, desk: desk)
        gate.executor = executor
    }

    func run(_ commands: [Command], approve: @escaping (Command) -> Bool = { _ in true }) -> StopGate.End {
        gate.run(commands, mapping: screen, approve: approve)
    }

    /// Stop is pressed while event `n` is being delivered.
    func pressStop(at n: Int) { desk.onEvent = { [gate] _, count in if count == n { gate.requestStop() } } }

    /// Nothing may reach the desk after this, whatever is tried.
    func staysQuiet(_ label: String = "", line: Int = #line) {
        let count = desk.log.count
        check(run([.type(text: "late"), save, drag]) == .paused, label, line: line)
        _ = executor.execute(save, mapping: screen)
        executor.releaseAll()
        check(gate.stop() == gate.stop(), label, line: line)
        check(desk.log.count == count, label, line: line)
    }
}

func inBackground<T>(_ body: @escaping () -> T) -> () -> T {
    let done = DispatchSemaphore(value: 0)
    var value: T?
    Thread { value = body(); done.signal() }.start()
    return {
        check(done.wait(timeout: .now() + 5) == .success, "a run did not end")
        return value!
    }
}

// Without Stop, the gate changes nothing: same events, same order, same pace.
do {
    let plain = Desk(), b = Bench()
    let bare = driver(plain, desk: plain)
    let commands: [Command] = [.type(text: "Hello\nWorld"), .wait(ms: 100), save, drag, .hold(key: "shift"),
                               .move(x: 5, y: 5), .release(key: "all")]
    for c in commands { check(bare.execute(c, mapping: screen).ok) }
    check(b.run(commands) == .finished)
    check(b.desk.log == plain.log && b.desk.down.isEmpty)

    let paced = Bench()
    var times: [TimeInterval] = []
    paced.desk.onEvent = { _, _ in times.append(ProcessInfo.processInfo.systemUptime) }
    check(paced.run([.type(text: "a"), .wait(ms: 100), .press(keys: ["return"])]) == .finished)
    check(times.count == 3 && times[1] - times[0] >= 0.1, "the 100 ms typing pace")
}

// Before dispatch.
do {
    let b = Bench()
    check(b.gate.stop() == .init(released: [], unknown: []))
    b.staysQuiet()
    check(b.desk.log.isEmpty)
    check(b.gate.resume() && b.run([.type(text: "a")]) == .finished && b.desk.text == "a")
}

// Awaiting approval. A late yes counts for nothing, even once a person has resumed.
for resumed in [false, true] {
    let b = Bench(), asked = DispatchSemaphore(value: 0), answer = DispatchSemaphore(value: 0)
    let end = inBackground {
        b.run([.type(text: "a"), save]) { command in
            guard command == save else { return true }
            asked.signal()
            answer.wait()
            return true
        }
    }
    asked.wait()
    check(b.gate.stop() == .init(released: [], unknown: []))
    if resumed { check(b.gate.resume()) }
    answer.signal()
    check(end() == .stopped && b.desk.text == "a" && b.desk.log.count == 1)
    if resumed { check(b.run([.type(text: "b")]) == .finished && b.desk.text == "ab") }
}
do {
    let b = Bench()
    check(b.run([save, .type(text: "a")]) { _ in false } == .declined && b.desk.log.isEmpty)
}

// Between typing segments, in the pause between two lines, and inside a chord.
do {
    let b = Bench()
    b.pressStop(at: 3)
    check(b.run([.type(text: line), save]) == .stopped)
    check(b.gate.stop() == .init(released: [], unknown: []))
    check(b.desk.text == String(line.prefix(60)) && b.desk.log.count == 3)
    b.staysQuiet()
}
do {
    let b = Bench()
    let end = inBackground { b.run([.type(text: "a"), .wait(ms: 3000), save]) }
    while b.desk.log.isEmpty { usleep(500) }
    usleep(20_000)
    let pressed = Date()
    _ = b.gate.stop()
    check(end() == .stopped && Date().timeIntervalSince(pressed) < 0.5 && b.desk.log.count == 1)
}
for n in 1...2 {
    let b = Bench()
    b.pressStop(at: n)
    check(b.run([save]) == .stopped)
    check(b.gate.stop() == .init(released: Array(["cmd", "shift"].prefix(n)), unknown: []))
    check(b.desk.down.isEmpty && !b.desk.log.contains { $0.key == "s" })
    check(b.desk.log.suffix(n).allSatisfy { $0.kind == .keyUp })
    b.staysQuiet()
}

// During a drag, at every event: the button is let go where it went down, not over the target.
let whole = Bench()
check(whole.run([drag]) == .finished)
let dragEvents = whole.desk.log.count
for n in 2..<dragEvents {
    let b = Bench()
    b.pressStop(at: n)
    check(b.run([drag]) == .stopped)
    check(b.gate.stop() == .init(released: ["mouse_left"], unknown: []), "\(n)")
    let press = b.desk.log.first { $0.kind == .mouseDown }!
    check(b.desk.drop?.x == press.x && b.desk.drop?.y == press.y && b.desk.down.isEmpty, "\(n)")
    check(b.desk.log.count == n + 2, "\(n)")
    b.staysQuiet("\(n)")
}

// Held by earlier lines, with nothing running. Another job's key is not touched or judged.
do {
    let b = Bench()
    let other = StopGate(b.desk, settle: 0.05, isDown: b.desk.read)
    try other.post(OSEvent(.keyDown, key: "option"), to: .system)
    check(b.run([.move(x: 10, y: 20), .hold(key: "shift"), .holdMouse(button: .left), .move(x: 70, y: 70)]) == .finished)
    check(b.gate.stop() == .init(released: ["shift", "mouse_left"], unknown: []))
    check(b.desk.down == ["option"] && b.desk.drop?.x == b.desk.log[1].x)
    b.staysQuiet()
    check(b.gate.resume() && b.executor.held.isEmpty)
    check(other.stop() == .init(released: ["option"], unknown: []))
}

// After a resume, nothing the stopped job held is still added to new input.
do {
    let b = Bench()
    check(b.run([.hold(key: "shift")]) == .finished)
    check(b.gate.stop() == .init(released: ["shift"], unknown: []) && b.gate.resume())
    check(b.run([.move(x: 5, y: 5)]) == .finished && b.desk.log.last?.flags == 0)
}

// The key and the button are judged one by one. Any doubt keeps the system paused until a
// reading says otherwise, and nothing is sent to find out.
let doubts: [(String, (Desk, String) -> Void)] = [
    ("the release cannot be posted", { $0.refusesUp = [$1] }),
    ("the release does not land", { $0.sticks = [$1] }),
    ("no reading", { $0.unreadable = [$1] }),
]
for (why, doubt) in doubts {
    for (stuck, free) in [("shift", "mouse_left"), ("mouse_left", "shift")] {
        let b = Bench()
        check(b.run([.move(x: 10, y: 20), .hold(key: "shift"), .holdMouse(button: .left)]) == .finished)
        doubt(b.desk, stuck)
        check(b.gate.stop() == .init(released: [free], unknown: [stuck]), why)
        check(!b.gate.resume(), why)
        b.staysQuiet(why)
        let count = b.desk.log.count
        (b.desk.refusesUp, b.desk.sticks, b.desk.unreadable) = ([], [], [])
        if why != "no reading" {
            check(!b.gate.resume(), "\(why): still down")
            try b.desk.post(OSEvent(stuck == "shift" ? .keyUp : .mouseUp, key: stuck == "shift" ? stuck : nil), to: .system)
            check(b.desk.log.count == count + 1)  // a person let it go
        }
        check(b.gate.resume() && b.run([.type(text: "a")]) == .finished, why)
    }
}

// A release that takes a moment is waited for, and one that failed on an ordinary line is not lost.
do {
    let slow = Bench(settle: 0.5)
    check(slow.run([.hold(key: "shift")]) == .finished)
    slow.desk.lateUp = 0.05
    check(slow.gate.stop() == .init(released: ["shift"], unknown: []))

    let b = Bench()
    b.desk.refusesUp = ["cmd"]
    check(b.run([save, .type(text: "a")]) == .stopped && b.desk.text.isEmpty)
    check(b.gate.stop() == .init(released: [], unknown: ["cmd"]))
    b.staysQuiet()
}

// A command that is still running after Stop cannot use a gate reopened for someone else.
do {
    let b = Bench(), reading = DispatchSemaphore(value: 0), go = DispatchSemaphore(value: 0)
    let readFocus = b.executor.readFocus
    b.executor.readFocus = { pid in
        reading.signal()
        go.wait()
        return readFocus(pid)
    }
    let end = inBackground { b.run([.type(text: "old")]) }
    reading.wait()
    check(b.gate.stop() == .init(released: [], unknown: []))
    check(!b.gate.resume())
    for _ in 0..<50 { go.signal() }
    check(end() == .stopped && b.desk.log.isEmpty)
    check(b.gate.resume())
}

// A Stop pressed while a resume is still reading the keys wins, and its acknowledgement holds.
for whole in [false, true] {
    let b = Bench(), reading = DispatchSemaphore(value: 0), go = DispatchSemaphore(value: 0)
    check(b.run([.hold(key: "shift")]) == .finished)
    check(b.gate.stop() == .init(released: ["shift"], unknown: []))
    b.desk.onRead = { reading.signal(); go.wait() }
    let resumed = inBackground { b.gate.resume() }
    reading.wait()
    b.desk.onRead = nil
    var second: (() -> StopGate.Ack)?
    if whole {
        second = inBackground { b.gate.stop() }
        usleep(20_000)  // it now waits for the resume
    } else {
        b.gate.requestStop()
    }
    go.signal()
    let opened = resumed()
    let ack = second?() ?? b.gate.stop()
    check(ack.unknown.isEmpty)
    b.staysQuiet("a newer Stop was lost")
    check(!opened, "a resume that lost to a Stop says it opened the gate")
    check(b.desk.down.isEmpty)
    // Only a later resume opens it, and Stop then works as before.
    check(b.gate.resume() && b.run([.hold(key: "cmd")]) == .finished)
    check(b.gate.stop() == .init(released: ["cmd"], unknown: []) && b.desk.down.isEmpty)
}

// So does a Stop pressed before the resume began that nobody has acknowledged yet. The older
// acknowledgement does not answer for it.
do {
    let b = Bench()
    check(b.run([.hold(key: "shift")]) == .finished)
    let first = b.gate.stop(), count = b.desk.log.count
    b.gate.requestStop()
    check(!b.gate.resume(), "a resume cleared a Stop that was only requested")
    check(b.gate.stop() == first && b.desk.log.count == count)
    check(b.gate.resume())
}
// `another`: one more Stop is acknowledged first. The one still under way keeps the gate closed.
for another in [false, true] {
    let b = Bench(), asked = DispatchSemaphore(value: 0), go = DispatchSemaphore(value: 0)
    check(b.run([.hold(key: "shift")]) == .finished)
    let first = b.gate.stop(), count = b.desk.log.count
    b.gate.beforeStopLocks = { asked.signal(); go.wait() }
    let second = inBackground { b.gate.stop() }
    asked.wait()
    b.gate.beforeStopLocks = nil
    if another { check(b.gate.stop() == first) }
    check(!b.gate.resume(), "a resume cleared a Stop under way")
    go.signal()
    check(second() == first && b.gate.stopRequested && b.desk.log.count == count)
    b.staysQuiet("a Stop was acknowledged with the gate open")
    check(b.desk.down.isEmpty)
    // Only a later resume opens it, and Stop then works as before.
    check(b.gate.resume() && b.run([.hold(key: "cmd")]) == .finished)
    check(b.gate.stop() == .init(released: ["cmd"], unknown: []) && b.desk.down.isEmpty)
}

// Two limits, kept here so the README stays true. A release that is accepted but does not land is
// noticed at Stop, not when an ordinary line sends it.
do {
    let b = Bench()
    b.desk.sticks = ["shift"]
    check(b.run([.hold(key: "shift"), .release(key: "shift"), .hold(key: "s")]) == .finished)
    check(b.desk.down == ["shift", "s"])
    check(b.gate.stop() == .init(released: ["s"], unknown: ["shift"]) && !b.gate.resume())
    b.staysQuiet()
}
// And one keyboard has one shift key: a gate that lets go of it does so for every other gate too.
do {
    let desk = Desk()
    let a = StopGate(desk, settle: 0.05, isDown: desk.read), b = StopGate(desk, settle: 0.05, isDown: desk.read)
    for gate in [a, b] { try gate.post(OSEvent(.keyDown, key: "shift"), to: .system) }
    check(a.stop() == .init(released: ["shift"], unknown: []) && desk.down.isEmpty && !b.stopRequested)
}

// Stop from another thread at any moment.
var early = 0
func race(_ commands: [Command], within limit: UInt32) {
    let b = Bench(settle: 0.5)
    let end = inBackground { b.run(commands) }
    usleep(UInt32.random(in: 0...limit))
    let ack = b.gate.stop()
    let atAck = b.desk.log.count
    check(ack.unknown.isEmpty && b.desk.down.isEmpty)
    let ended = end()
    check(ended == .stopped || ended == .finished || ended == .paused)
    if ended != .finished { early += 1 }
    check(b.desk.log.count == atAck && b.desk.down.isEmpty, "an event after the acknowledgement")
}
for _ in 0..<300 { race([.type(text: line), save, .type(text: line)], within: 1500) }
for _ in 0..<40 { race([drag], within: 160_000) }
check(early > 20, "Stop hardly ever landed in time")

for _ in 0..<1000 {
    // Presses as fast as the gate takes them, so Stop often comes while one waits its turn.
    let desk = Desk(), gate = StopGate(desk, settle: 0.5, isDown: desk.read)
    let end = inBackground {
        while (try? gate.post(OSEvent(.keyDown, key: "shift"), to: .system)) != nil {}
        return true
    }
    while desk.log.isEmpty {}
    check(gate.stop() == .init(released: ["shift"], unknown: []))
    let atAck = desk.log.count
    check(end() && desk.log.count == atAck && desk.down.isEmpty, "a press after the acknowledgement")
}

// Compare with the pinned ClientSession.halt, which waits for the executor's queue and then
// calls releaseAll.
func pinned(_ command: Command, stopAt n: Int, prepare: (Desk) -> Void = { _ in }) -> (Desk, [String], Double) {
    let desk = Desk(), work = DispatchQueue(label: "pinned"), pressed = DispatchSemaphore(value: 0)
    prepare(desk)
    let e = driver(desk, desk: desk)
    desk.onEvent = { _, count in if count == n { pressed.signal() } }
    work.async { _ = e.execute(command, mapping: screen) }
    pressed.wait()
    let start = Date()
    let released = work.sync { e.releaseAll() }
    return (desk, released, Date().timeIntervalSince(start) * 1000)
}
func gated(_ command: Command, stopAt n: Int) -> (Desk, StopGate.Ack, Double) {
    let b = Bench(), pressed = DispatchSemaphore(value: 0)
    b.desk.onEvent = { [gate = b.gate] _, count in
        if count == n { gate.requestStop(); pressed.signal() }
    }
    let end = inBackground { b.run([command]) }
    pressed.wait()
    let start = Date()
    let ack = b.gate.stop()
    let ms = Date().timeIntervalSince(start) * 1000
    check(end() == .stopped)
    return (b.desk, ack, ms)
}
func row(_ name: String, _ desk: Desk, _ n: Int, _ ms: Double) {
    let after = desk.log.dropFirst(n)
    let where_ = desk.drop.map { ", button let go at x=\(Int($0.x ?? -1))" } ?? ""
    print("  \(name): \(after.count) events after Stop, acknowledged in \(String(format: "%.1f", ms)) ms\(where_)")
}
print("Stop during a drag from x=10 to x=90, at event 4:")
let oldDrag = pinned(drag, stopAt: 4), newDrag = gated(drag, stopAt: 4)
row("pinned", oldDrag.0, 4, oldDrag.2)
row("gate", newDrag.0, 4, newDrag.2)
check(oldDrag.0.drop?.x != newDrag.0.drop?.x)
print("Stop after 3 of 20 typed segments:")
let oldType = pinned(.type(text: line), stopAt: 3), newType = gated(.type(text: line), stopAt: 3)
row("pinned", oldType.0, 3, oldType.2)
row("gate", newType.0, 3, newType.2)
check(oldType.0.text == line && newType.0.text.count == 60)

let stuck = Desk(), held = driver(stuck, desk: stuck)
_ = held.execute(.hold(key: "shift"), mapping: screen)
stuck.refusesUp = ["shift"]
check(held.releaseAll() == ["shift"] && stuck.down == ["shift"])
print("A shift key that cannot be released: pinned reports it released, the gate reports it unknown and stays paused.")
print("All checks passed. \(early) of 340 random Stops landed before the work had ended.")
