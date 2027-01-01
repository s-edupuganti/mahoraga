import ApplicationServices
import CryptoKit
import Darwin
import Darwin.bsm.libbsm
import Foundation
import ScreenCaptureKit
import Security

@_silgen_name("responsibility_spawnattrs_setdisclaim")
func responsibility_spawnattrs_setdisclaim(
    _ attributes: UnsafeMutablePointer<posix_spawnattr_t?>, _ disclaim: Int32
) -> Int32

@_silgen_name("responsibility_get_pid_responsible_for_pid")
func responsibility_get_pid_responsible_for_pid(_ pid: pid_t) -> pid_t

struct ProcessIdentifiers {
    var uuid: (UInt64, UInt64) = (0, 0)
    var uniqueID: UInt64 = 0
    var parentUniqueID: UInt64 = 0
    var version: Int32 = 0
    var parentVersionAtStart: Int32 = 0
    var reserved: (UInt64, UInt64) = (0, 0)
}

let processIdentifiersFlavor = Int32(17)
let setApartMarker = "MAHORAGA_SCREEN_SET_APART"

func note(_ message: String) {
    FileHandle.standardError.write(Data("mahoraga-screen: \(message)\n".utf8))
}

func fail(_ message: String, _ code: Int32) -> Never {
    note(message)
    exit(code)
}

func refuse(_ reason: String) -> Never {
    fail("refused, because \(reason)", 77)
}

func ownPath() -> String {
    var size = UInt32(0)
    _NSGetExecutablePath(nil, &size)
    var buffer = [CChar](repeating: 0, count: Int(size))
    guard _NSGetExecutablePath(&buffer, &size) == 0, let resolved = realpath(buffer, nil) else {
        fail("cannot find its own path", 71)
    }
    defer { free(resolved) }
    return String(cString: resolved)
}

func hex(_ data: some Sequence<UInt8>) -> String {
    data.map { String(format: "%02x", $0) }.joined()
}

func requirement(_ parts: [String]) -> SecRequirement? {
    if parts.isEmpty { return nil }
    var made: SecRequirement?
    guard SecRequirementCreateWithString(parts.joined(separator: " and ") as CFString, [], &made)
        == errSecSuccess, let made
    else { refuse("macOS cannot say what Mahoraga's signature has to be") }
    return made
}

func signingFacts(_ code: SecStaticCode) -> [String: Any]? {
    var facts: CFDictionary?
    let asked = SecCSFlags(rawValue: kSecCSSigningInformation)
    guard SecCodeCopySigningInformation(code, asked, &facts) == errSecSuccess else { return nil }
    return facts as? [String: Any]
}

func onDisk(_ code: SecCode) -> SecStaticCode? {
    var found: SecStaticCode?
    return SecCodeCopyStaticCode(code, [], &found) == errSecSuccess ? found : nil
}

func place(of code: SecStaticCode?) -> URL? {
    var found: CFURL?
    guard let code, SecCodeCopyPath(code, [], &found) == errSecSuccess else { return nil }
    return found as URL?
}

/// What must be true for a command to be taken. Every other case ends in `refuse`, also the one in
/// which macOS gives no answer.
func requireMahoraga(at connection: Int32, _ own: String, _ identity: String) -> pid_t {
    let other = otherEnd(of: connection)
    requireStarter(other)
    requireMainProgram(of: mahoraga(of: own, identity), other)
    return audit_token_to_pid(other)
}

/// Whoever is at the other end is the one who sends the commands. Only a local socket, which is
/// what Node gives a child as standard input, lets macOS name that program.
func otherEnd(of connection: Int32) -> audit_token_t {
    var address = sockaddr_storage()
    var length = socklen_t(MemoryLayout<sockaddr_storage>.size)
    let isSocket = withUnsafeMutablePointer(to: &address) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            getsockname(connection, $0, &length) == 0
        }
    }
    guard isSocket, address.ss_family == sa_family_t(AF_UNIX) else {
        refuse("its commands do not come over a connection from Mahoraga")
    }
    var token = audit_token_t()
    var size = socklen_t(MemoryLayout<audit_token_t>.size)
    guard getsockopt(connection, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &size) == 0,
        size == socklen_t(MemoryLayout<audit_token_t>.size)
    else { refuse("macOS cannot say which program is at the other end of its connection") }
    return token
}

/// The version of a process changes when it becomes another program. So the commands that wait on
/// the connection are from the same program that is checked here.
func requireStarter(_ other: audit_token_t) {
    guard audit_token_to_pid(other) == getppid() else {
        refuse("the program at the other end of its connection is not the one that started it")
    }
    var mine = ProcessIdentifiers()
    let size = Int32(MemoryLayout<ProcessIdentifiers>.size)
    guard proc_pidinfo(getpid(), processIdentifiersFlavor, 0, &mine, size) == size,
        mine.parentVersionAtStart != 0
    else { refuse("this macOS cannot say whether the program that started it is still the same") }
    guard audit_token_to_pidversion(other) == mine.parentVersionAtStart else {
        refuse("the program that started it has since become another program")
    }
}

func requireMainProgram(of mahoraga: Mahoraga, _ other: audit_token_t) {
    var found: SecStaticCode?
    guard SecStaticCodeCreateWithPath(mahoraga.app as CFURL, [], &found) == errSecSuccess,
        let app = found
    else { refuse("macOS cannot read the signature of \(mahoraga.app.lastPathComponent)") }
    // This covers the main program, Info.plist and the sealed resources. The inside of the
    // frameworks would need kSecCSCheckNestedCode, and more than a second at every start.
    switch SecStaticCodeCheckValidity(app, mahoraga.checked, requirement(mahoraga.signature)) {
    case errSecSuccess: break
    case errSecCSReqFailed: refuse("the app around it is not signed as Mahoraga is")
    default: refuse("\(mahoraga.app.lastPathComponent) has been changed since it was signed")
    }
    guard let program = signingFacts(app)?[kSecCodeInfoUnique as String] as? Data else {
        refuse("macOS cannot read the signature of \(mahoraga.app.lastPathComponent)")
    }
    var running: SecCode?
    let attributes = [kSecGuestAttributeAudit: withUnsafeBytes(of: other) { Data($0) }]
    guard SecCodeCopyGuestWithAttributes(nil, attributes as CFDictionary, [], &running)
        == errSecSuccess, let running
    else { refuse("macOS cannot say which program is at the other end of its connection") }
    // Apple does not promise that a running program leads to its own file, so the place alone is
    // not enough. The hash alone would take a copy, whose frameworks may be others.
    let same = requirement(["cdhash H\"\(hex(program))\""] + mahoraga.signature)
    guard SecCodeCheckValidity(running, [], same) == errSecSuccess,
        let its = place(of: onDisk(running)), its == place(of: app)
    else {
        refuse("the program at the other end of its connection is not \(mahoraga.app.lastPathComponent)")
    }
}

struct Mahoraga {
    let app: URL
    /// What the signature has to say, besides being intact.
    let signature: [String]
    let checked: SecCSFlags
}

#if RUN_FROM_SOURCE
/// A run from source is the Electron of the checkout that this helper was built in: the nearest
/// `node_modules` above it, as Node looks for it. npm's Electron has no sealed resources to check.
func mahoraga(of own: String, _ identity: String) -> Mahoraga {
    var folder = URL(fileURLWithPath: own)
    while folder.path != "/" {
        folder.deleteLastPathComponent()
        let electron = folder.appendingPathComponent("node_modules/electron/dist/Electron.app")
        if let resolved = realpath(electron.path, nil) {
            defer { free(resolved) }
            return Mahoraga(
                app: URL(fileURLWithPath: String(cString: resolved)), signature: [],
                checked: SecCSFlags(rawValue: kSecCSDoNotValidateResources))
        }
    }
    refuse("there is no Electron in the checkout around it")
}

/// A build from source is not signed as a whole.
func requireOwnBundle() {}
#else
enum Signature {
    case certificate(String)
    case adHoc
}

/// An ad hoc signature says so itself. Without a certificate and without that word, macOS has not
/// answered.
func ownSignature() -> Signature {
    var running: SecCode?
    guard SecCodeCopySelf([], &running) == errSecSuccess, let running,
        SecCodeCheckValidity(running, [], nil) == errSecSuccess,
        let code = onDisk(running), let facts = signingFacts(code)
    else { refuse("macOS cannot read the helper's own signature") }
    let certificates = facts[kSecCodeInfoCertificates as String] as? [SecCertificate]
    if let leaf = certificates?.first {
        return .certificate(hex(Insecure.SHA1.hash(data: SecCertificateCopyData(leaf) as Data)))
    }
    let flags = (facts[kSecCodeInfoFlags as String] as? NSNumber)?.uint32Value ?? 0
    guard SecCodeSignatureFlags(rawValue: flags).contains(.adhoc) else {
        refuse("macOS cannot read the certificate of the helper's own signature")
    }
    return .adHoc
}

/// The app that this helper is in. With a certificate it also has to have the same one.
func mahoraga(of own: String, _ identity: String) -> Mahoraga {
    let inside = "/Contents/Helpers/Mahoraga Screen.app/Contents/MacOS/mahoraga-screen"
    guard own.hasSuffix(".app\(inside)"), let dot = identity.lastIndex(of: ".") else {
        refuse("it is not inside Mahoraga")
    }
    var signature = ["identifier \"\(identity[..<dot])\""]
    if case .certificate(let leaf) = ownSignature() {
        signature.append("certificate leaf = H\"\(leaf)\"")
    }
    return Mahoraga(
        app: URL(fileURLWithPath: String(own.dropLast(inside.count))), signature: signature,
        checked: [])
}

/// The check of Mahoraga's own signature leaves out the programs inside of it, and this helper is
/// one. So nothing else notices a driver that was put in the place of the signed one.
func requireOwnBundle() {
    var running: SecCode?
    guard SecCodeCopySelf([], &running) == errSecSuccess, let running, let bundle = onDisk(running)
    else { refuse("macOS cannot read the helper's own signature") }
    let nested = SecCSFlags(rawValue: kSecCSCheckNestedCode)
    guard SecStaticCodeCheckValidity(bundle, nested, nil) == errSecSuccess else {
        refuse("the screen helper or its driver has been changed since it was signed")
    }
}
#endif

/// Becomes the program, set apart from whoever started this one. It returns only when that failed.
func startSetApart(_ path: String, _ arguments: [String]) -> Int32 {
    var attributes: posix_spawnattr_t?
    posix_spawnattr_init(&attributes)
    defer { posix_spawnattr_destroy(&attributes) }
    posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_SETEXEC))
    let refused = responsibility_spawnattrs_setdisclaim(&attributes, 1)
    if refused != 0 { return refused }
    var argv = texts(arguments)
    defer { argv.forEach { free($0) } }
    return posix_spawn(nil, path, nil, &attributes, &argv, environ)
}

func texts(_ values: [String]) -> [UnsafeMutablePointer<CChar>?] {
    values.map { strdup($0) } + [nil]
}

/// All that the driver gets to know of Mahoraga's environment. Mahoraga's own may hold keys, tokens
/// and proxy passwords. A browser that the driver opens for itself inherits what is here, so it is
/// what macOS gives an app that is opened from the Finder, and the person's language.
func driverEnvironment(_ identity: String) -> [String: String] {
    let passedOn = [
        "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "TZ",
    ]
    var environment = ProcessInfo.processInfo.environment.filter { passedOn.contains($0.key) }
    environment["PATH"] = "/usr/bin:/bin:/usr/sbin:/sbin"
    environment["CUA_DRIVER_EMBEDDED"] = "1"
    environment["CUA_DRIVER_HOST_BUNDLE_ID"] = identity
    environment["CUA_DRIVER_ALLOW_CAPTURE_CONSENT_ALERT"] = "1"
    environment["DO_NOT_TRACK"] = "1"
    environment["CUA_TELEMETRY"] = "0"
    return environment
}

/// As the driver finds it, which keeps its browsers' data there.
let home = ProcessInfo.processInfo.environment["HOME"] ?? NSHomeDirectory()

enum Input {
    case button(CGMouseButton)
    case key(CGKeyCode)
}

#if STAND_IN_INPUT
/// For the tests, which must not touch this Mac's mouse and keyboard. The file `held` in the home
/// folder says what is down, and `let-go` gets what would have been sent.
func isDown(_ input: Input) -> Bool {
    let held = try? String(contentsOfFile: home + "/held", encoding: .utf8)
    return held?.split(separator: "\n").contains { $0 == name(of: input) } ?? false
}

func name(of input: Input) -> String {
    switch input {
    case .button(let button): "button \(button.rawValue)"
    case .key(let code): "key \(code)"
    }
}

func send(_ event: CGEvent?, for input: Input) {
    guard let event else { return }
    event.flags = []
    let line = "\(name(of: input)): event \(event.type.rawValue), flags \(event.flags.rawValue)\n"
    let file = fopen(home + "/let-go", "a")
    fputs(line, file)
    fclose(file)
}
#else
func isDown(_ input: Input) -> Bool {
    switch input {
    case .button(let button): CGEventSource.buttonState(.combinedSessionState, button: button)
    case .key(let code): CGEventSource.keyState(.combinedSessionState, key: code)
    }
}

/// macOS drops the event without the permission for app control. The driver needs the same one to
/// press anything, so it is missing only when the person has just taken it away.
func send(_ event: CGEvent?, for input: Input) {
    guard let event, CGPreflightPostEventAccess() else {
        note("something may still be held down, because macOS does not let it send events")
        return
    }
    event.flags = []
    event.post(tap: .cghidEventTap)
}
#endif

/// Lets go of what is down, and never presses. In front, the driver presses for real: a mouse button
/// for a drag, modifier keys around it, and each key for some milliseconds. macOS does not say who
/// holds something, so this is only for a driver that was ended in the middle of a step.
func letGo() {
    let place = CGEvent(source: nil)?.location
    let buttons: [(CGMouseButton, CGEventType)] = [
        (.left, .leftMouseUp), (.right, .rightMouseUp), (.center, .otherMouseUp),
    ]
    for (button, up) in buttons where isDown(.button(button)) {
        guard let place else { break }
        let event = CGEvent(
            mouseEventSource: nil, mouseType: up, mouseCursorPosition: place, mouseButton: button)
        send(event, for: .button(button))
    }
    // Modifiers last, as the driver does. Caps Lock counts as down for as long as it is on.
    let modifiers: [CGKeyCode] = [55, 56, 58, 59, 63]
    let capsLock: CGKeyCode = 57
    let others = (0..<128).filter { !modifiers.contains($0) && $0 != capsLock }
    for key in others + modifiers where isDown(.key(key)) {
        let event = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: false)
        send(event, for: .key(key))
    }
}

func identifiers(of process: pid_t) -> ProcessIdentifiers? {
    var found = ProcessIdentifiers()
    let size = Int32(MemoryLayout<ProcessIdentifiers>.size)
    let got = proc_pidinfo(process, processIdentifiersFlavor, 0, &found, size)
    return got == size ? found : nil
}

/// The children of a process that lead a group, also when it is gone: macOS keeps the number of the
/// one that started them, and never gives it to another.
func childrenInTheirOwnGroup(of parent: UInt64) -> [pid_t] {
    var all = [pid_t](repeating: 0, count: 16_384)
    let size = Int32(all.count * MemoryLayout<pid_t>.size)
    let count = Int(proc_listallpids(&all, size))
    return all.prefix(max(0, count)).filter {
        $0 > 1 && getpgid($0) == $0 && identifiers(of: $0)?.parentUniqueID == parent
    }
}

func arguments(of process: pid_t) -> [String] {
    var name = [CTL_KERN, KERN_PROCARGS2, process]
    var size = 0
    guard sysctl(&name, 3, nil, &size, nil, 0) == 0 else { return [] }
    var bytes = [UInt8](repeating: 0, count: size)
    guard sysctl(&name, 3, &bytes, &size, nil, 0) == 0, size > 4 else { return [] }
    // How many there are, the program's path, zeros, the arguments, and then the environment.
    let count = bytes.withUnsafeBytes { $0.load(as: Int32.self) }
    let given = bytes[4..<size].drop { $0 != 0 }.drop { $0 == 0 }
    return given.split(separator: 0, omittingEmptySubsequences: false).prefix(Int(count))
        .map { String(decoding: $0, as: UTF8.self) }
}

/// The folder that a browser of the driver keeps its data in, if it is one for this time only. One
/// with a name is for later and stays.
func throwawayProfile(of browser: pid_t) -> String? {
    let start =
        "--user-data-dir=\(home)/Library/Application Support/CuaDriver/BrowserProfiles/isolated-"
    for argument in arguments(of: browser) where argument.hasPrefix(start) {
        guard UUID(uuidString: String(argument.dropFirst(start.count))) != nil else { return nil }
        return String(argument.dropFirst("--user-data-dir=".count))
    }
    return nil
}

/// Its last processes may still be writing.
func remove(_ folder: String) {
    for _ in 0..<20 {
        try? FileManager.default.removeItem(atPath: folder)
        if !FileManager.default.fileExists(atPath: folder) { return }
        usleep(50_000)
    }
    note("could not remove \(folder)")
}

/// The driver reads nothing while it works, so it cannot hear that a step was cancelled or that
/// Mahoraga is gone. The helper hears it, ends the driver, and does what the driver then cannot.
final class Driver {
    let pid: pid_t
    private let uniqueID: UInt64?
    private let lock = NSLock()
    private var isOver = false
    private var profiles: [String] = []
    /// What it was asked and has not answered, and whether that is a step. It takes one at a time.
    private var open: [Bool] = []

    init(pid: pid_t) {
        self.pid = pid
        uniqueID = identifiers(of: pid)?.uniqueID
    }

    func asked(isStep: Bool) { lock.withLock { open.append(isStep) } }

    /// It says one line for each request, and nothing else.
    func said(_ lines: Int) { lock.withLock { open.removeFirst(min(lines, open.count)) } }

    /// Ends it at once, with the browser that it opened for itself. That one is its child and leads a
    /// group, which the driver gives only to what has to end with it. What the person opened is never
    /// the driver's child, also when the driver had macOS open it. Standing still, the driver can
    /// start nothing more, and the numbers of its children stay theirs.
    func end() {
        lock.withLock {
            if isOver { return }
            isOver = true
            kill(pid, SIGSTOP)
            for _ in 0..<100 where itIs(WSTOPPED | WEXITED | WNOHANG) == nil { usleep(1_000) }
            endAll()
        }
    }

    private func endAll() {
        let browsers = uniqueID.map(childrenInTheirOwnGroup) ?? []
        profiles = browsers.compactMap(throwawayProfile)
        for group in browsers + [pid] { kill(-group, SIGKILL) }
    }

    /// Waits for its end, whatever the reason, and gives its status.
    func waitForEnd() -> Int32 {
        var end: siginfo_t?
        while end == nil {
            end = itIs(WEXITED)
            if end == nil && errno != EINTR { fail("lost the driver", 71) }
        }
        lock.withLock {
            // A driver that crashed could not end its browser. One that ended in order has seen to it.
            if !isOver && (end?.si_code != CLD_EXITED || end?.si_status != 0) { endAll() }
            // From here on its number can become that of another program.
            isOver = true
        }
        var status = Int32(0)
        while waitpid(pid, &status, 0) == -1 && errno == EINTR {}
        return status
    }

    func clearUp() {
        if lock.withLock({ open.first == true }) { letGo() }
        profiles.forEach(remove)
    }

    /// Its state, if it is one of these. It stays to be asked for.
    private func itIs(_ states: Int32) -> siginfo_t? {
        var found = siginfo_t()
        let got = waitid(P_PID, id_t(pid), &found, states | WNOWAIT) == 0 && found.si_pid == pid
        return got ? found : nil
    }
}

/// Starts the driver in a group of its own. Whoever ends the helper's group leaves it to the helper to
/// end the driver, which has to come first.
func startDriver(_ path: String, _ identity: String, input: Int32, output: Int32) -> Driver {
    var files: posix_spawn_file_actions_t?
    posix_spawn_file_actions_init(&files)
    defer { posix_spawn_file_actions_destroy(&files) }
    posix_spawn_file_actions_adddup2(&files, input, STDIN_FILENO)
    posix_spawn_file_actions_adddup2(&files, output, STDOUT_FILENO)
    var attributes: posix_spawnattr_t?
    posix_spawnattr_init(&attributes)
    defer { posix_spawnattr_destroy(&attributes) }
    posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_SETSIGMASK))
    posix_spawnattr_setpgroup(&attributes, 0)
    var none = sigset_t()
    sigemptyset(&none)
    posix_spawnattr_setsigmask(&attributes, &none)
    var argv = texts(["cua-driver", "mcp", "--embedded", "--direct", "--host-bundle-id", identity])
    var environment = texts(driverEnvironment(identity).map { "\($0.key)=\($0.value)" })
    defer { (argv + environment).forEach { free($0) } }
    var pid = pid_t(0)
    let error = posix_spawn(&pid, path, &files, &attributes, &argv, &environment)
    if error != 0 { fail("could not start the driver: \(String(cString: strerror(error)))", 71) }
    return Driver(pid: pid)
}

func makePipe() -> (read: Int32, write: Int32) {
    var ends: [Int32] = [0, 0]
    guard pipe(&ends) == 0 else {
        fail("could not make a way to the driver: \(String(cString: strerror(errno)))", 71)
    }
    for end in ends { _ = fcntl(end, F_SETFD, FD_CLOEXEC) }
    return (ends[0], ends[1])
}

/// Passes Mahoraga's commands on to the driver, until one of them is a cancel.
func passOn(to driver: Driver, _ commands: FileHandle) {
    // Writing waits while the driver works and the pipe is full. Reading may not.
    let writing = DispatchQueue(label: "commands")
    Thread.detachNewThread {
        while let line = readLine(strippingNewline: false) {
            let bytes = Data(line.utf8)
            let message = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any]
            let method = message?["method"] as? String
            if method == "notifications/cancelled" { return driver.end() }
            if method != nil, message?["id"] != nil { driver.asked(isStep: method == "tools/call") }
            writing.async { try? commands.write(contentsOf: bytes) }
        }
        writing.async { try? commands.close() }
    }
}

/// Passes the driver's answers on to Mahoraga. It reads to the end also when nobody takes them.
func passBack(from driver: Driver, _ answers: Int32) -> DispatchSemaphore {
    let all = DispatchSemaphore(value: 0)
    Thread.detachNewThread {
        var part = [UInt8](repeating: 0, count: 65_536)
        while true {
            let count = read(answers, &part, part.count)
            if count == -1 && errno == EINTR { continue }
            if count <= 0 { break }
            driver.said(part[..<count].filter { $0 == UInt8(ascii: "\n") }.count)
            try? FileHandle.standardOutput.write(contentsOf: Data(part[..<count]))
        }
        all.signal()
    }
    return all
}

func runDriver(_ own: String, _ identity: String, for mahoraga: pid_t) -> Never {
    // Held back for the thread that waits for them, so that none gets lost.
    var endings = sigset_t()
    sigemptyset(&endings)
    for number in [SIGTERM, SIGINT, SIGHUP] { sigaddset(&endings, number) }
    pthread_sigmask(SIG_BLOCK, &endings, nil)
    let (commands, answers) = (makePipe(), makePipe())
    let path = URL(fileURLWithPath: own).deletingLastPathComponent()
        .appendingPathComponent("cua-driver").path
    let driver = startDriver(path, identity, input: commands.read, output: answers.write)
    close(commands.read)
    close(answers.write)
    signal(SIGPIPE, SIG_IGN)
    Thread.detachNewThread {
        var number = Int32(0)
        sigwait(&endings, &number)
        driver.end()
    }
    let watch = DispatchSource.makeProcessSource(
        identifier: mahoraga, eventMask: .exit, queue: .global())
    watch.setEventHandler { driver.end() }
    watch.activate()
    let allSaid = passBack(from: driver, answers.read)
    passOn(to: driver, FileHandle(fileDescriptor: commands.write))
    let status = driver.waitForEnd()
    // A program that the driver started may still hold the other end.
    _ = allSaid.wait(timeout: .now() + 1)
    driver.clearUp()
    withExtendedLifetime(watch) {}
    let killedBy = status & 0x7f
    exit(killedBy == 0 ? (status >> 8) & 0xff : 128 + killedBy)
}

#if STAND_IN_INPUT
/// For the tests, which must not make macOS ask. The file `asked` in the home folder says that it
/// would have, and macOS has listed Mahoraga once there is a file `listed`.
let listingLimit = exists("never-listed") ? 0.1 : 60.0

func exists(_ name: String) -> Bool { FileManager.default.fileExists(atPath: home + "/" + name) }

func askForScreenRecording(_ listed: @escaping @Sendable () -> Void) {
    FileManager.default.createFile(atPath: home + "/asked", contents: nil)
    Thread.detachNewThread {
        while !exists("listed") { usleep(10_000) }
        listed()
    }
}
#else
let listingLimit = 3.0

/// macOS takes note of the request only after the call, and lists the app then. The question for what
/// could be captured goes through the same check, so its answer comes after that. It captures nothing.
/// The driver's own source does the same.
func askForScreenRecording(_ listed: @escaping @Sendable () -> Void) {
    if CGRequestScreenCaptureAccess() { return listed() }
    SCShareableContent.getWithCompletionHandler { _, _ in listed() }
}
#endif

let own = ownPath()
if responsibility_get_pid_responsible_for_pid(getpid()) != getpid() {
    if getenv(setApartMarker) != nil {
        fail("macOS did not set it apart from the program that started it", 71)
    }
    setenv(setApartMarker, "1", 1)
    let refused = startSetApart(own, CommandLine.arguments)
    fail("could not start set apart: \(String(cString: strerror(refused)))", 71)
}
unsetenv(setApartMarker)

guard let identity = Bundle.main.bundleIdentifier else { fail("is not inside its app", 78) }
let mahoraga = requireMahoraga(at: STDIN_FILENO, own, identity)

func usage() -> Never {
    fail("usage: mahoraga-screen mcp | request, and then control or screen on its connection", 64)
}

switch Array(CommandLine.arguments.dropFirst()) {
case ["mcp"]:
    requireOwnBundle()
    // The commands come from the connection that was just checked, and only from there.
    runDriver(own, identity, for: mahoraga)
case ["request"]:
    switch readLine() {
    case "control":
        let prompt = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
        _ = AXIsProcessTrustedWithOptions([prompt: true] as CFDictionary)
    case "screen":
        // Mahoraga opens the page with the list next.
        let listed = DispatchSemaphore(value: 0)
        askForScreenRecording { listed.signal() }
        _ = listed.wait(timeout: .now() + listingLimit)
    default:
        usage()
    }
default:
    usage()
}
