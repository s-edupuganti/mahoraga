import ApplicationServices
import CryptoKit
import Darwin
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
var driverPid = pid_t(0)

func fail(_ message: String, _ code: Int32) -> Never {
    FileHandle.standardError.write(Data("mahoraga-screen: \(message)\n".utf8))
    exit(code)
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

func ownSigningLeaf() -> String? {
    var running: SecCode?
    var onDisk: SecStaticCode?
    var facts: CFDictionary?
    guard SecCodeCopySelf([], &running) == errSecSuccess, let running,
        SecCodeCopyStaticCode(running, [], &onDisk) == errSecSuccess, let onDisk,
        SecCodeCopySigningInformation(
            onDisk, SecCSFlags(rawValue: kSecCSSigningInformation), &facts) == errSecSuccess,
        let certificates = (facts as? [String: Any])?[kSecCodeInfoCertificates as String]
            as? [SecCertificate],
        let leaf = certificates.first
    else { return nil }
    return Insecure.SHA1.hash(data: SecCertificateCopyData(leaf) as Data)
        .map { String(format: "%02x", $0) }.joined()
}

func auditToken(of pid: pid_t) -> audit_token_t? {
    var port = mach_port_name_t(MACH_PORT_NULL)
    guard task_name_for_pid(mach_task_self_, pid, &port) == KERN_SUCCESS else { return nil }
    defer { mach_port_deallocate(mach_task_self_, port) }
    var token = audit_token_t()
    var count = mach_msg_type_number_t(
        MemoryLayout<audit_token_t>.size / MemoryLayout<natural_t>.size)
    let result = withUnsafeMutablePointer(to: &token) {
        $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
            task_info(port, task_flavor_t(TASK_AUDIT_TOKEN), $0, &count)
        }
    }
    return result == KERN_SUCCESS ? token : nil
}

func refusal(owner: String) -> String? {
    guard let leaf = ownSigningLeaf() else { return nil }
    let parent = getppid()
    var mine = ProcessIdentifiers()
    let size = Int32(MemoryLayout<ProcessIdentifiers>.size)
    guard parent > 1, proc_pidinfo(getpid(), processIdentifiersFlavor, 0, &mine, size) == size,
        let token = auditToken(of: parent)
    else { return "nothing that can be checked started it" }
    guard token.val.5 == UInt32(parent),
        token.val.7 == UInt32(bitPattern: mine.parentVersionAtStart)
    else { return "the program that started it has since become another program" }
    var code: SecCode?
    var requirement: SecRequirement?
    let wanted = "identifier \"\(owner)\" and certificate leaf = H\"\(leaf)\""
    let attributes = [kSecGuestAttributeAudit: withUnsafeBytes(of: token) { Data($0) }]
    guard SecCodeCopyGuestWithAttributes(nil, attributes as CFDictionary, [], &code) == errSecSuccess,
        let code,
        SecRequirementCreateWithString(wanted as CFString, [], &requirement) == errSecSuccess,
        let requirement
    else { return "the program that started it cannot be identified" }
    guard SecCodeCheckValidity(code, [], requirement) == errSecSuccess else {
        return "the program that started it is not \(owner)"
    }
    var onDisk: SecStaticCode?
    guard SecCodeCopyStaticCode(code, [], &onDisk) == errSecSuccess, let onDisk,
        SecStaticCodeCheckValidity(onDisk, [], requirement) == errSecSuccess
    else { return "the app that started it has been changed since it was signed" }
    return nil
}

func start(_ path: String, _ arguments: [String], setApart: Bool) -> (error: Int32, pid: pid_t) {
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
    let error = posix_spawn(&pid, path, nil, &attributes, &argv, environ)
    return (error, pid)
}

func runDriver(_ own: String, _ identity: String) -> Never {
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
    for number in [SIGTERM, SIGINT, SIGHUP] {
        signal(number) { received in
            if driverPid > 0 { kill(driverPid, received) } else { _exit(128 + received) }
        }
    }
    let started = start(
        driver,
        ["cua-driver", "mcp", "--embedded", "--direct", "--host-bundle-id", identity],
        setApart: false
    )
    if started.error != 0 {
        fail("could not start the driver: \(String(cString: strerror(started.error)))", 71)
    }
    driverPid = started.pid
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

guard let identity = Bundle.main.bundleIdentifier, let dot = identity.lastIndex(of: ".") else {
    fail("is not inside its app", 78)
}
if let reason = refusal(owner: String(identity[..<dot])) {
    fail("refused, because \(reason)", 77)
}

switch Array(CommandLine.arguments.dropFirst()) {
case ["mcp"]:
    runDriver(own, identity)
case ["request", "control"]:
    let prompt = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
    _ = AXIsProcessTrustedWithOptions([prompt: true] as CFDictionary)
case ["request", "screen"]:
    _ = CGRequestScreenCaptureAccess()
default:
    fail("usage: mahoraga-screen mcp | request control | request screen", 64)
}
