"""Compile the 0.3.1 passive publisher in isolation and test its real receiver."""
from hashlib import sha256
from pathlib import Path
from subprocess import run
import sys
from tempfile import TemporaryDirectory


if len(sys.argv) != 2 or not __debug__:
    raise SystemExit("Use python -I -B run.py /path/to/freefall-at-88520b21")

kit = Path(__file__).resolve().parent
source = Path(sys.argv[1]).resolve()
with TemporaryDirectory() as home:
    root = Path(home)
    env = dict(HOME=home, TMPDIR=home, PATH="/usr/bin:/bin")
    digest = sha256()
    for path in sorted((source / "src/freefall").rglob("*.py")):
        name = path.relative_to(source)
        data = path.read_bytes()
        digest.update(str(name).encode() + b"\0" + data + b"\0")
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_bytes(data)
    if digest.hexdigest() != "8b2f86ebd78eb64acb0d32a2f1de1e937328a3c21ed0ef9c2889627d4af64d67":
        raise SystemExit("Expected Freefall Python sources at 88520b21")

    def swift(file, pin):
        data = (source / "app/Sources" / file).read_bytes()
        if sha256(data).hexdigest() != pin:
            raise SystemExit(f"Expected {file} at 88520b21")
        return data.decode().splitlines(keepends=True)

    protocol = swift("FreefallCore/Protocol.swift",
                     "1d74072a9e0c3c0066f5d98bed91f1ca97c76a1921259335c33ac596e8047a2d")
    client = swift("FreefallClient/ClientSession.swift",
                   "5b88d78057a94cc7b477031a79e24a579259342742959b2fc0a2a04034d09152")
    # ClientState and publishState's queued read, prior result and coarse dedup.
    # Supply the synthetic editor instead of native discovery. No AX code is linked.
    trial = (kit / "Trial.swift").read_text()
    trial = trial.replace("// CLIENT_STATE", "".join(protocol[410:445]))
    queued = "            let app = editor\n            pending = (now, editor)\n"
    trial = trial.replace("// READ", "".join(client[850:852] + [queued] + client[853:867]))
    trial = trial.replace("// COARSE", "".join(client[877:879]))
    trial = trial.replace("// DEDUP", "".join(client[879:881]))
    (root / "main.swift").write_text(trial)
    run(["/usr/bin/swiftc", "-swift-version", "5", "-module-cache-path", "modules",
         "main.swift", "-o", "trial"], cwd=root, env=env, check=True, timeout=90)
    run([sys.executable, "-I", "-B", kit / "test.py"], cwd=root, env=env, check=True, timeout=20)
