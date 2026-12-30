import Foundation
@testable import FreefallClient
@testable import FreefallCore

let greeting = "Hello World!"
let window = { AXContainer(NSObject(), role: "AXWindow", subrole: "AXStandardWindow") }

func check(_ ok: Bool, _ reason: String, line: Int = #line) {
    if !ok {
        print("FAIL line \(line): \(reason)")
        exit(1)
    }
}

// Separate documents at the same title. The receiver, not the acknowledgement,
// records which one got each event.
final class Desk: EventPoster {
    let a = window(), b = window()
    lazy var current: AXContainer? = a
    var pid: pid_t = 81001
    var secure = false
    var title = "Untitled"
    var first = "", second = ""
    var events = RecordingPoster()
    var afterPost: (() -> Void)?
    var bundle: String { pid == 81001 ? "com.apple.TextEdit" : "org.example.Other" }

    func post(_ event: OSEvent, to target: PostTarget) throws {
        try events.post(event, to: target)
        guard event.kind == .unicode, let text = event.text else { fatalError("unexpected event") }
        if current == a { first += text } else { second += text }
        afterPost?()
    }
}

@MainActor
func command(_ s: ClientSession, _ cmd: WireCommand, during: () -> Void = {}) async -> ExecOutcome {
    await withCheckedContinuation { done in
        s.events.commandDone = { ran, result in
            check(ran.cmd_id == cmd.cmd_id, "unexpected completion")
            done.resume(returning: result)
        }
        s.queue.append(cmd)
        s.pump()
        during()
    }
}

@MainActor
func test(_ name: String, guarded: Bool, posts: Int = 0, wrong: Bool = false) async throws {
    let desk = Desk()
    var cfg = SessionConfig()
    cfg.captureEnabled = false
    cfg.inputTap = false
    cfg.sendsMicrophone = false
    cfg.mode = .drive
    cfg.driveConsent = true
    if name == "expired" { cfg.staleMs = 0 }
    let s = ClientSession(config: cfg, sink: desk)
    s.requireWindow = guarded
    s.requestPostAccess = { fatalError("no access requests") }
    s.requestListenAccess = { fatalError("no access requests") }
    s.screenWindows = { fatalError("no window enumeration") }
    s.activateApp = { _ in fatalError("no activation") }
    s.processByName = { _ in fatalError("no app lookup") }
    s.appForAX = { _, _ in nil }
    s.axTrusted = { true }
    s.focusReadTrusted = { true }
    s.focusReadGap = 0
    s.focusReadSettle = 0
    s.frontPID = { desk.pid }
    s.keysBundleNow = { desk.bundle }
    s.readMenuSnapshot = { _ in nil }
    s.readFocusOpener = { _ in nil }
    s.readFocusNow = { _ in ("AXTextArea", desk.title, "", nil) }
    s.readFocusContainer = { _ in desk.current }
    s.commandBoxHasKeyboard = { false }
    let executor = s.executor
    // Tripwires for unexpected pointer, activation and AX paths, even on refusal.
    executor.ownWindowAt = { _ in fatalError("no window lookup") }
    executor.ownWindowKindAt = { _ in fatalError("no window lookup") }
    executor.windowStack = { fatalError("no window stack") }
    executor.windowUnder = { _, _ in fatalError("no pointer target") }
    executor.pointerLocation = { fatalError("no pointer") }
    executor.bringForward = { _ in fatalError("no activation") }
    executor.readElementAt = { _, _ in fatalError("no AX hit tests") }
    executor.openMenuItemAt = { _ in fatalError("no menus") }
    executor.mailComposeBody = { _ in fatalError("no AX probes") }
    executor.resolveOpen = { _ in fatalError("no open") }
    executor.commandBoxHasKeyboard = { false }
    executor.frontmostPID = { desk.pid }
    executor.bundleOfPID = { _ in desk.bundle }
    executor.typesIntoSecureField = { desk.secure }
    executor.menuTakesKeys = { _ in false }
    executor.focusSleep = { _ in }
    executor.readFocus = { _ in
        if name == "during verification" { desk.current = desk.b }
        if name == "late title" { desk.title = "Other" }
        if name == "unreadable" { return .unreadable }
        return .element(FocusedInput(role: "AXTextArea", editable: true, isSecure: desk.secure,
                                     name: desk.title, readValue: {
            desk.current == desk.a ? desk.first : desk.second
        }))
    }

    let first = "c_000000000001", previous = "c_000000000002"
    let wait = { WireCommand(cmdID: $0, line: "wait 1", mode: "drive") }
    if name == "in-flight wait" {
        let result = await command(s, wait(previous)) {
            // The main queue cannot finish this wait until we yield.
            check(s.inFlight?.cmd_id == previous, "wait not in flight")
            s.publishState()
            print("baseline passive read during wait: \(s.readingFocus)")
            check(s.readingFocus == (CommandLine.arguments[1] == "07f94626"), name)
        }
        while s.readingFocus { try await Task.sleep(nanoseconds: 500_000) }
        check(result.ok && desk.events.log.isEmpty, name)
        return
    }
    if name == "late read" {
        _ = await command(s, wait(first))
        let resume = DispatchSemaphore(value: 0)
        s.readFocusContainer = { _ in resume.wait(); return desk.current }
        s.publishState() // starts with first, finishes after previous
        _ = await command(s, wait(previous))
        resume.signal()
    } else {
        _ = await command(s, wait(previous))
        if name == "missing window" { desk.current = nil }
        if name == "modal" { desk.current = AXContainer(NSObject(), role: "AXSheet") }
        if name == "unknown layer" { desk.current = AXContainer(NSObject()) }
        if name != "no passive read" { s.publishState() }
    }
    while s.readingFocus { try await Task.sleep(nanoseconds: 500_000) }
    s.readFocusContainer = { _ in desk.current }
    if name == "late read" { check(s.lastFocusAfter == first, name) }
    s.history.record(seq: 7, ts: s.clock.now(), changedRect: nil)

    let covered = name == "both windows"
    s.recordFrameContainers(seq: 7, containers: covered ? [desk.a, desk.b] : [desk.a])
    if covered || name == "non-covering" || name == "other app" { desk.current = desk.b }
    if name == "other app" {
        desk.pid += 1
        desk.title = "Other" // a new table can be fetched for a previously unlisted field
    }
    if name == "missing window" { desk.current = desk.a }
    let query = try JSONDecoder().decode(AXQuery.self, from: Data("""
        {"query_id":"focus","focus":true,"after_cmd":"\(previous)"}
        """.utf8))
    if name != "no answer" {
        s.answerFocus(query)
        while s.lastFocusAnswer == nil { try await Task.sleep(nanoseconds: 500_000) }
    }
    if name == "other app" {
        s.history.record(seq: 8, ts: s.clock.now(), changedRect: nil)
        s.recordFrameContainers(seq: 8, containers: [desk.b])
    }
    if name == "evicted" {
        s.history.capacity = 1
        s.history.record(seq: 8, ts: s.clock.now(), changedRect: nil)
    }
    if name == "changed process" { desk.pid += 1 }
    if name == "stopped then resumed" { s.userStop(); s.resumeInput() }
    if name == "post-read switch" { desk.current = desk.b }
    if name == "secure" { desk.secure = true }
    if name == "stop" { s.userStop() }
    if name == "lost focus" { desk.current = nil }
    if name == "changed title" { s.readFocusNow = { _ in ("AXTextArea", "Different", "", nil) } }
    check(executor.lastClickForFocus == nil, "unexpected pending click")
    if name == "pending click" {
        // Synthetic pending state only. Never send a pointer event.
        let display = DisplayGeometry(id: 1, x: 0, y: 0, widthPt: 100, heightPt: 100, scale: 1)
        executor.lastClickForFocus = PendingClick(command: .click(x: 0, y: 0, button: .left, count: 1),
            mapping: Mapping(shotW: 100, shotH: 100, display: display), at: .zero, time: s.clock.now())
    }
    let partial = name == "between chunks"
    if partial { desk.afterPost = { desk.current = desk.b } }
    let text = partial ? greeting + greeting : greeting
    var cmd = WireCommand(cmdID: "c_000000000003", line: "type \"\(text)\"", frameSeq: 7, mode: "drive")
    if name != "no expectation" {
        cmd.expect_focus = .init(role: "AXTextArea", title: desk.title, table_seq: name == "other app" ? 8 : nil)
    }
    let result = await command(s, cmd)
    let received = desk.events.log.count
    print("\(guarded ? "guarded" : "baseline") \(name): \(received) posts, A=\(desk.first.count) B=\(desk.second.count) chars, ok=\(result.ok)")
    check(received == posts && executor.postedCount == posts, name)
    check(result.ok == (posts == 1 && !partial), name)
    if partial { check(result.error?.contains("partial input") == true, name) }
    if ["non-covering", "post-read switch", "changed title", "late title", "pending click"].contains(name) {
        check(result.error == "stale_target", name)
    }
    if guarded && (name == "stable" || partial) {
        cmd.cmd_id = "c_000000000004"
        let replay = await command(s, cmd)
        check(!replay.ok && desk.events.log.count == 1, "reused evidence")
    }
    let expected = partial ? String(text.prefix(EventPlanner.typeChunk)) : (posts == 0 ? "" : text)
    check(desk.first == (wrong ? "" : expected) && desk.second == (wrong ? expected : ""), name)
}

@main struct Trial {
    static func main() async throws {
        try await test("in-flight wait", guarded: false)
        for guarded in [false, true] {
            try await test("stable", guarded: guarded, posts: 1)
            try await test("non-covering", guarded: guarded)
            try await test("post-read switch", guarded: guarded)
            for name in ["both windows", "other app", "during verification", "late read"] {
                try await test(name, guarded: guarded, posts: guarded ? 0 : 1,
                               wrong: !guarded && name != "late read")
            }
        }
        for name in ["expired", "evicted", "no passive read", "missing window", "lost focus",
                     "pending click", "modal", "unknown layer", "changed title", "late title", "secure", "unreadable",
                     "stop", "stopped then resumed", "no answer", "no expectation", "changed process"] {
            try await test(name, guarded: true)
        }
        try await test("between chunks", guarded: true, posts: 1)
    }
}
