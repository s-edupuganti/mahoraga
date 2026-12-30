import Foundation
@testable import FreefallCore
@testable import FreefallClient

func check(_ result: Bool, _ label: String = "", line: Int = #line) {
    if !result {
        print("Failed line \(line) \(label)")
        exit(1)
    }
}

let textEdit = ProcessIdentity(pid: 900_101, startSec: 100, startUsec: 0)
let greeting = "Hello World!"

// The posted event and the document's response are independent evidence.
final class Document: EventPoster {
    let events = RecordingPoster()
    var value: String? = ""
    var land: (String) -> String? = { $0 }
    var onModifier: (() -> Void)?

    func post(_ event: OSEvent, to target: PostTarget) throws {
        try events.post(event, to: target)
        if let text = event.text { value = land(text) }
        if event.kind == .keyDown && event.key == "cmd" { onModifier?() }
    }
}

// A plain document and a second document can have the same role, title and frame.
final class Fixture {
    var now = Reading(
        process: textEdit, keysProcess: textEdit,
        bundle: "com.apple.TextEdit", keysBundle: "com.apple.TextEdit",
        window: 11, document: 21, field: 31, after: 41, front: true, dialog: false, writable: true,
        input: FocusedInput(role: "AXTextArea", editable: true, name: "Untitled")
    )
    var latest: Int? = 41
    let document = Document()
    var posted: RecordingPoster { document.events }
    var nativeUnreadable = false
    var onNativeCheck: (() -> Void)?

    var keys: [String] { posted.log.compactMap { $0.0.key } }

    init() {
        now.input.readValue = { [document] in document.value }
    }

    func execute(_ command: Command, _ poster: EventPoster) -> ExecOutcome {
        let executor = Executor(mode: .drive, poster: poster)
        executor.frontmostPID = { self.now.process?.pid }
        executor.bundleOfPID = { _ in self.now.bundle }
        executor.menuTakesKeys = { _ in false }
        executor.commandBoxHasKeyboard = { false }
        executor.typesIntoSecureField = { self.now.input.isSecure }
        executor.readFocus = { _ in
            self.onNativeCheck?()
            return self.nativeUnreadable ? .unreadable : .element(self.now.input)
        }
        executor.focusSleep = { _ in }
        return executor.execute(command, mapping: nil)
    }

    func bind() -> Editor {
        Editor(observed: now, insertionID: 42, read: { self.nativeUnreadable ? nil : self.now },
               latest: { self.latest }, execute: execute, sink: document)
    }
}

// During an on-demand check, a *later* switch of container is already refused.
// A switch *before* that read needs an independent earlier intended identity.
do {
    let command = Command.type(text: greeting)
    check(FocusGuard<Int>.guards(command))
    var history = FocusGuard<Int>()
    history.record(11, at: 1)
    history.record(12, at: 2)
    check(!history.allows(12, readsFrom: 1))
    check(history.allows(12, readsFrom: 2))
    check(ClientSession.FocusCheck.same(.init(role: "AXTextArea", title: "Untitled"),
                                        ("AXTextArea", "Untitled", "")))
}

let changes: [(String, (inout Reading) -> Void)] = [
    ("other app", {
        $0.process?.pid += 1
        $0.keysProcess = $0.process
        $0.bundle = "org.example.Other"
        $0.keysBundle = $0.bundle
    }),
    ("same bundle, another key process", { $0.keysProcess?.pid += 1 }),
    ("keys elsewhere", { $0.keysBundle = "org.example.Other" }),
    ("reused PID", { $0.process?.startSec += 1; $0.keysProcess = $0.process }),
    ("same title, second window", { $0.window = 12 }),
    ("same window, second document", { $0.document = 22 }),
    ("identical sibling control", { $0.field = 32 }),
    ("changed title", { $0.input.name = "Other" }),
    ("changed role", { $0.input.role = "AXButton" }),
    ("stale AX answer", { $0.after = 40 }),
    ("password", { $0.input.isSecure = true }),
    ("not editable", { $0.input.editable = false }),
    ("read only", { $0.writable = false }),
    ("dialog", { $0.dialog = true }),
    ("behind", { $0.input.inFrontWindow = { false } }),
]

let missing: [(String, (inout Reading) -> Void)] = [
    ("missing keyboard process", { $0.keysProcess = nil }),
    ("missing process", { $0.process = nil }), ("missing bundle", { $0.bundle = nil }),
    ("missing destination", { $0.keysBundle = nil }), ("missing window", { $0.window = nil }),
    ("missing document", { $0.document = nil }), ("missing field", { $0.field = nil }),
    ("unknown front window", { $0.front = nil }), ("invalid PID", { $0.process?.pid = 0 }),
    ("unknown dialog", { $0.dialog = nil }), ("unknown writability", { $0.writable = nil }),
    ("unknown command", { $0.after = nil }), ("zero window", { $0.window = 0 }),
]

for (name, change) in changes + missing {
    let m = Fixture(), e = m.bind()
    let original = m.now
    change(&m.now)
    check(e.insert() == .held && m.posted.log.isEmpty, name)
    m.now = original
    check(e.insert() == .held && e.save() == .held && m.posted.log.isEmpty, name)

    let n = Fixture(), f = n.bind()
    check(f.insert() == .verified)
    n.latest = 42
    n.now.after = 42
    change(&n.now)
    check(f.save() == .held && n.posted.log.count == 1, name)
}

for (name, remove) in missing {
    let m = Fixture()
    remove(&m.now)
    let e = m.bind()
    check(e.insert() == .held && m.posted.log.isEmpty, name)
}

do {
    let m = Fixture(), e = m.bind()
    check(e.save() == .held && m.posted.log.isEmpty)
    check(e.insert() == .verified && m.document.value == greeting && m.posted.log.count == 1)
    check(e.insert() == .held && m.document.value == greeting)
    m.latest = 42
    m.now.after = 42
    check(e.save() == .saveRequested)
    check(e.save() == .held && m.keys == ["cmd", "s", "s", "cmd"])
}

for landed: String? in [nil, "", "different", greeting + greeting] {
    let m = Fixture(), e = m.bind()
    m.document.land = { _ in landed }
    check(e.insert() == .unknown && m.posted.log.first?.0.text == greeting)
    check(m.document.value == landed)
    m.latest = 42
    m.now.after = 42
    m.document.value = greeting
    check(e.insert() == .held && e.save() == .held && m.posted.log.count == 1)
}

do {
    let m = Fixture()
    m.document.value = "existing"
    let e = m.bind()
    m.document.value = ""
    check(e.insert() == .held && m.posted.log.isEmpty)
}

do {
    let m = Fixture(), e = m.bind()
    check(e.insert() == .verified)
    m.latest = 42
    m.now.after = 42
    m.document.onModifier = { e.stop() }
    check(e.save() == .unknown && m.keys == ["cmd", "cmd"])
    m.document.onModifier = nil
    check(e.save() == .held && m.posted.log.count == 3)
}

for fault in ["stop", "moved", "newer", "no latest", "native refusal"] {
    let m = Fixture(), e = m.bind()
    m.onNativeCheck = {
        switch fault {
        case "stop": e.stop()
        case "moved": m.now.window = 12
        case "newer": m.latest = 42
        case "no latest": m.latest = nil
        default: m.nativeUnreadable = true
        }
    }
    check(e.insert() == .held && m.posted.log.isEmpty, fault)
    m.onNativeCheck = nil
}

for fault in ["stop", "newer", "no latest", "wrong command", "no readback", "different value", "native refusal", "changed during check"] {
    let m = Fixture(), e = m.bind()
    check(e.insert() == .verified)
    m.latest = 42
    m.now.after = 42
    switch fault {
    case "stop": e.stop()
    case "newer": m.latest = 43
    case "no latest": m.latest = nil
    case "wrong command": m.latest = 43; m.now.after = 43
    case "no readback": m.document.value = nil
    case "native refusal": m.onNativeCheck = { m.nativeUnreadable = true }
    case "different value": m.document.value = "edited"
    default: m.onNativeCheck = { m.now.document = 22 }
    }
    check(e.save() == .held && m.posted.log.count == 1, fault)
    m.onNativeCheck = nil
    check(e.insert() == .held && e.save() == .held && m.posted.log.count == 1, fault)
}

print("Verified one insertion and a separate Save shortcut in the fixture. No replay after failed readback.")
print("Held \(changes.count + missing.count) unsafe targets before insertion and again before Save.")
