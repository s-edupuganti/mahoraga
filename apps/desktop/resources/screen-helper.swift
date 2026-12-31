import ApplicationServices
import CryptoKit
import Darwin
import Darwin.bsm.libbsm
import Foundation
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
var mahoragaWatch: DispatchSourceProcess?

func fail(_ message: String, _ code: Int32) -> Never {
    FileHandle.standardError.write(Data("mahoraga-screen: \(message)\n".utf8))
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
#endif

func start(
    _ path: String, _ arguments: [String], setApart: Bool, input: Int32 = STDIN_FILENO
) -> (error: Int32, pid: pid_t) {
    var files: posix_spawn_file_actions_t?
    posix_spawn_file_actions_init(&files)
    defer { posix_spawn_file_actions_destroy(&files) }
    posix_spawn_file_actions_adddup2(&files, input, STDIN_FILENO)
    var attributes: posix_spawnattr_t?
    posix_spawnattr_init(&attributes)
    defer { posix_spawnattr_destroy(&attributes) }
    if setApart {
        posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_SETEXEC))
        let refused = responsibility_spawnattrs_setdisclaim(&attributes, 1)
        if refused != 0 { return (refused, 0) }
    }
    var argv: [UnsafeMutablePointer<CChar>?] = arguments.map { strdup($0) } + [nil]
    defer { argv.forEach { free($0) } }
    var pid = pid_t(0)
    let error = posix_spawn(&pid, path, &files, &attributes, &argv, environ)
    return (error, pid)
}

/// The helper and the driver are a process group of their own.
func endBoth() -> Never {
    kill(0, SIGKILL)
    _exit(137)
}

func isCancel(_ line: String) -> Bool {
    let message = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any]
    return message?["method"] as? String == "notifications/cancelled"
}

/// The driver reads nothing while it works, so it cannot hear that a step was cancelled or that
/// Mahoraga is gone. The helper hears it, and ends both.
func passOn(from mahoraga: pid_t, to driver: FileHandle) {
    let watch = DispatchSource.makeProcessSource(
        identifier: mahoraga, eventMask: .exit, queue: .global())
    watch.setEventHandler { endBoth() }
    watch.activate()
    mahoragaWatch = watch
    // Writing waits while the driver works and the pipe is full. Reading may not.
    let writing = DispatchQueue(label: "commands")
    Thread.detachNewThread {
        while let line = readLine(strippingNewline: false) {
            if isCancel(line) { endBoth() }
            writing.async { try? driver.write(contentsOf: Data(line.utf8)) }
        }
        writing.async { try? driver.close() }
    }
}

func runDriver(_ own: String, _ identity: String, for mahoraga: pid_t) -> Never {
    let driver = URL(fileURLWithPath: own).deletingLastPathComponent()
        .appendingPathComponent("cua-driver").path
    for name in ProcessInfo.processInfo.environment.keys where name.hasPrefix("CUA_") {
        unsetenv(name)
    }
    setenv("CUA_DRIVER_EMBEDDED", "1", 1)
    setenv("CUA_DRIVER_HOST_BUNDLE_ID", identity, 1)
    setenv("CUA_DRIVER_ALLOW_CAPTURE_CONSENT_ALERT", "1", 1)
    setenv("DO_NOT_TRACK", "1", 1)
    setenv("CUA_TELEMETRY", "0", 1)
    // Pi starts the helper as the first of a group. Setup starts it inside Mahoraga's own.
    guard setpgid(0, 0) == 0 || getpgrp() == getpid() else {
        fail("could not get a process group of its own", 71)
    }
    for number in [SIGTERM, SIGINT, SIGHUP] { signal(number) { _ in endBoth() } }
    var commands: [Int32] = [0, 0]
    guard pipe(&commands) == 0 else {
        fail("could not make a way to the driver: \(String(cString: strerror(errno)))", 71)
    }
    for end in commands { _ = fcntl(end, F_SETFD, FD_CLOEXEC) }
    let started = start(
        driver,
        ["cua-driver", "mcp", "--embedded", "--direct", "--host-bundle-id", identity],
        setApart: false, input: commands[0]
    )
    if started.error != 0 {
        fail("could not start the driver: \(String(cString: strerror(started.error)))", 71)
    }
    close(commands[0])
    signal(SIGPIPE, SIG_IGN)
    passOn(from: mahoraga, to: FileHandle(fileDescriptor: commands[1]))
    var status = Int32(0)
    while waitpid(started.pid, &status, 0) == -1 {
        if errno != EINTR { fail("lost the driver", 71) }
    }
    let killedBy = status & 0x7f
    exit(killedBy == 0 ? (status >> 8) & 0xff : 128 + killedBy)
}

let own = ownPath()
if responsibility_get_pid_responsible_for_pid(getpid()) != getpid() {
    if getenv(setApartMarker) != nil {
        fail("macOS did not set it apart from the program that started it", 71)
    }
    setenv(setApartMarker, "1", 1)
    let refused = start(own, CommandLine.arguments, setApart: true).error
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
    // The commands come from the connection that was just checked, and only from there.
    runDriver(own, identity, for: mahoraga)
case ["request"]:
    switch readLine() {
    case "control":
        let prompt = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
        _ = AXIsProcessTrustedWithOptions([prompt: true] as CFDictionary)
    case "screen":
        _ = CGRequestScreenCaptureAccess()
    default:
        usage()
    }
default:
    usage()
}
