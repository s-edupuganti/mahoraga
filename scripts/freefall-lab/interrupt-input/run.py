"""Build the pinned Freefall input code and run the offline Stop trial. No SwiftPM, no app."""

from hashlib import sha256
from pathlib import Path
from subprocess import run
import sys
from tempfile import TemporaryDirectory


args = sys.argv[1:]
old_swift = "--old-swift" in args
args = [arg for arg in args if arg != "--old-swift"]
if len(args) != 1 or sys.platform != "darwin":
    raise SystemExit("On macOS, run python3 -I -B run.py [--old-swift] /path/to/freefall-at-07f94626")

kit = Path(__file__).resolve().parent
source = Path(args[0]) / "app/Sources"
pins = {
    "FreefallCore": "aa31712587b3243e7c3a0d00dae40efc8a73a3b0cb6a8cbb607085aad4895cdc",
    "FreefallClient": "7a73ce3f9fda6168dd24147ae14d872d89c2232c0add7fc07fba39ec52da010e",
}


def for_old_swift(name, text):
    """What Swift 5.9 and the macOS 14 SDK cannot read. None of it is about input."""
    if name == "UpdateInstall.swift":
        return None
    text = text.replace("nonisolated(unsafe) ", "")
    if name == "ApplicationNames.swift":
        start = text.index("if #available(macOS 15.4, *)")
        other = text.index("} else {", start)
        text = text[:start] + "do {" + text[other + len("} else {"):]
    return text


with TemporaryDirectory() as home:
    work = Path(home)
    env = dict(HOME=home, TMPDIR=home, PATH="/usr/bin:/bin")
    swift = [
        "/usr/bin/swiftc", "-swift-version", "5", "-module-cache-path", work / "modules",
        "-whole-module-optimization", "-I", work, "-L", work,
    ]
    for module, pin in pins.items():
        folder = work / module
        folder.mkdir()
        sources = []
        digest = sha256()
        for path in sorted((source / module).rglob("*.swift")):
            data = path.read_bytes()
            digest.update(str(path.relative_to(source)).encode() + b"\0" + data + b"\0")
            text = data.decode()
            if old_swift:
                text = for_old_swift(path.name, text)
            if text is not None:
                copy = folder / path.name
                copy.write_text(text)
                sources.append(copy)
        if digest.hexdigest() != pin:
            raise SystemExit(f"Expected {module} from Freefall 07f94626")
        run(swift + ["-module-name", module, "-emit-module", "-emit-library", "-static", "-parse-as-library",
                     "-enable-testing", "-o", f"lib{module}.a", *sources], cwd=work, env=env, check=True)
    run(swift + ["-lFreefallClient", "-lFreefallCore", kit / "Fence.swift", kit / "Gate.swift", kit / "main.swift",
                 "-o", "check"], cwd=work, env=env, check=True)
    run([work / "check"], cwd=work, env=env, check=True)
