"""Build a disposable, input-free Swift comparison against the pinned controller."""
from argparse import ArgumentParser
from hashlib import sha256
from pathlib import Path
from subprocess import DEVNULL, run
import sys
from tempfile import TemporaryDirectory


def replace(path, old, new):
    text = path.read_text()
    if text.count(old) != 1:
        raise SystemExit(f"Unexpected {path.name} at {old}")
    path.write_text(text.replace(old, new))


def isolate(folder, revision):
    # Both arms run the same Swift controller with a recording sink. No CG poster,
    # AX handles, pointer, workspace, or installed app is needed for either arm.
    session = folder / "ClientSession.swift"
    if revision == "e2644207":
        # Stock reads trust directly. Give its fixture the same injected reader as the fork.
        replace(session, "var focusReadTrusted: () -> Bool",
                "var axTrusted: () -> Bool = { fatalError() }\n    var focusReadTrusted: () -> Bool")
        replace(session, "else if AXPermission.trusted, !readingFocus",
                "else if axTrusted(), !readingFocus")
    replace(folder / "Executor.swift",
            "(mode == .dryRun || mode == .guide ? RecordingPoster() : CGEventPoster())",
            "RecordingPoster()")
    replace(session, "public init(config: SessionConfig, overlay:",
            "public init(config: SessionConfig, sink: EventPoster, overlay:")
    replace(session, "targetApp: config.targetApp, clock: clock)",
            "targetApp: config.targetApp, poster: sink, clock: clock)")
    replace(session, "let front = Apps.frontmost\n        let p = Displays.pointer",
            "let front: NSRunningApplication? = nil\n        let p = CGPoint.zero")
    replace(session, "s.keys_bundle = Self.keysBundle(keysPID.flatMap { NSRunningApplication(processIdentifier: $0)?.bundleIdentifier })",
            "s.keys_bundle = keysBundleNow()")
    replace(session, "let f = AXSearch.focus(of: app)", "let f = self?.readFocusNow(app)")
    replace(session, "let bundle = app?.bundleIdentifier\n        let keys = keysBundleNow()",
            "let bundle = keysBundleNow()\n        let keys = keysBundleNow()")
    replace(session, "let pid = app?.processIdentifier, pid > 0 else { return nil }",
            "let pid = frontPID(), pid > 0 else { return nil }")
    # CFEqual still compares opaque references. Native AX is never called.
    support = folder / "LiveSupport.swift"
    replace(support, "public let element: AXUIElement", "public let element: AnyObject")
    replace(support, "public init(_ element: AXUIElement, role:", "public init(_ element: AnyObject, role:")


pins = {
    "07f94626": {
        "FreefallCore": "aa31712587b3243e7c3a0d00dae40efc8a73a3b0cb6a8cbb607085aad4895cdc",
        "FreefallClient": "7a73ce3f9fda6168dd24147ae14d872d89c2232c0add7fc07fba39ec52da010e",
    },
    "e2644207": {
        "FreefallCore": "54a863be2faf09dd2c3e23ee4476e9c37529c76a8295ff7dd16c5e0b5f16032f",
        "FreefallClient": "74b8853262c4ff344f1daf12a64cf23ac4b1425f7862c4378e58da71a112b2de",
    },
}
parser = ArgumentParser(description=__doc__)
parser.add_argument("root", type=Path)
parser.add_argument("--revision", choices=pins, default="07f94626")
args = parser.parse_args()
if sys.platform != "darwin":
    parser.error("Run on macOS with Swift command-line tools")

kit = Path(__file__).resolve().parent
source = args.root / "app/Sources"
modules = pins[args.revision]
with TemporaryDirectory() as home:
    work = Path(home)
    env = dict(HOME=home, TMPDIR=home, PATH="/usr/bin:/bin")
    swift = ["/usr/bin/swiftc", "-swift-version", "5", "-module-cache-path", work / "modules",
             "-whole-module-optimization", "-I", work, "-L", work]
    # Check both snapshots before invoking patch or swiftc. Build only the bytes checked.
    for module, pin in modules.items():
        folder = work / module
        folder.mkdir()
        digest = sha256()
        for path in sorted((source / module).rglob("*.swift")):
            data = path.read_bytes()
            digest.update(str(path.relative_to(source)).encode() + b"\0" + data + b"\0")
            (folder / path.name).write_bytes(data)
        if digest.hexdigest() != pin:
            raise SystemExit(f"Expected {module} from Freefall {args.revision}")
    print(f"Verified Freefall {args.revision}: FreefallCore and FreefallClient.", flush=True)
    for module in modules:
        folder = work / module
        if module == "FreefallClient":
            run(["/usr/bin/patch", "-p0", "-F0", "-i", kit / "anchor.patch"],
                cwd=folder, env=env, check=True, stdin=DEVNULL)
            # Check the candidate with real AX types before adding any test seams.
            run(swift + ["-typecheck", "-module-name", module, *sorted(folder.glob("*.swift"))],
                cwd=work, env=env, check=True)
            print("Pinned controller patch typechecked before fixture substitutions.", flush=True)
            isolate(folder, args.revision)
        run(swift + ["-module-name", module, "-emit-module", "-emit-library", "-static",
                     "-enable-testing", "-o", f"lib{module}.a", *sorted(folder.glob("*.swift"))],
            cwd=work, env=env, check=True)
    run(swift + ["-lFreefallClient", "-lFreefallCore", "-parse-as-library", kit / "Trial.swift",
                 "-o", "check"], cwd=work, env=env, check=True)
    run([work / "check", args.revision], cwd=work, env=env, timeout=15, check=True)
