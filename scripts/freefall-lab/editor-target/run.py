"""Build only the two pinned libraries and the offline trial, without SwiftPM or an app."""

from hashlib import sha256
from pathlib import Path
from subprocess import run
import sys
from tempfile import TemporaryDirectory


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
            copy = folder / path.name
            copy.write_bytes(data)
            sources.append(copy)
        if digest.hexdigest() != pin:
            raise SystemExit(f"Expected {module} from Freefall 07f94626")
        run(swift + ["-module-name", module, "-emit-module", "-emit-library", "-static",
                     "-enable-testing", "-o", f"lib{module}.a", *sources], cwd=work, env=env, check=True)
    run(swift + ["-lFreefallClient", "-lFreefallCore", kit / "Editor.swift", kit / "main.swift",
                 "-o", "check"], cwd=work, env=env, check=True)
    run([work / "check"], cwd=work, env=env, check=True)
