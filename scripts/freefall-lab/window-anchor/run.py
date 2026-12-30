"""Build a disposable, input-free Swift comparison against the pinned controller."""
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


def isolate(folder):
    # Both arms run the same Swift controller with a recording sink. No CG poster,
    # AX handles, pointer, workspace, or installed app is needed for either arm.
    session = folder / "ClientSession.swift"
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


if len(sys.argv) != 2 or sys.platform != "darwin":
    raise SystemExit("On macOS, run python3 -I -B run.py /path/to/freefall-at-07f94626")

kit = Path(__file__).resolve().parent
source = Path(sys.argv[1]) / "app/Sources"
pins = {
    "FreefallCore": "aa31712587b3243e7c3a0d00dae40efc8a73a3b0cb6a8cbb607085aad4895cdc",
    "FreefallClient": "7a73ce3f9fda6168dd24147ae14d872d89c2232c0add7fc07fba39ec52da010e",
}
with TemporaryDirectory() as home:
    work = Path(home)
    env = dict(HOME=home, TMPDIR=home, PATH="/usr/bin:/bin")
    swift = ["/usr/bin/swiftc", "-swift-version", "5", "-module-cache-path", work / "modules",
             "-whole-module-optimization", "-I", work, "-L", work]
    for module, pin in pins.items():
        folder = work / module
        folder.mkdir()
        digest = sha256()
        for path in sorted((source / module).rglob("*.swift")):
            data = path.read_bytes()
            digest.update(str(path.relative_to(source)).encode() + b"\0" + data + b"\0")
            (folder / path.name).write_bytes(data)
        if digest.hexdigest() != pin:
            raise SystemExit(f"Expected {module} from Freefall 07f94626")
        if module == "FreefallClient":
            run(["/usr/bin/patch", "-p0", "-F0", "-i", kit / "anchor.patch"],
                cwd=folder, env=env, check=True, stdin=DEVNULL)
            # Check the candidate with real AX types before adding any test seams.
            run(swift + ["-typecheck", "-module-name", module, *sorted(folder.glob("*.swift"))],
                cwd=work, env=env, check=True)
            print("Pinned controller patch typechecked before fixture substitutions.", flush=True)
            isolate(folder)
        run(swift + ["-module-name", module, "-emit-module", "-emit-library", "-static",
                     "-enable-testing", "-o", f"lib{module}.a", *sorted(folder.glob("*.swift"))],
            cwd=work, env=env, check=True)
    run(swift + ["-lFreefallClient", "-lFreefallCore", "-parse-as-library", kit / "Trial.swift",
                 "-o", "check"], cwd=work, env=env, check=True)
    run([work / "check"], cwd=work, env=env, timeout=15, check=True)
