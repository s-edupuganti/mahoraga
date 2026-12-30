"""Run the official 0.4.0 controller against an inert client only."""
from hashlib import sha256
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

if len(sys.argv) != 2 or sys.platform == "win32":
    raise SystemExit("On Unix, run python -I -B run.py /path/to/freefall-at-e2644207")

source = Path(sys.argv[1]).resolve()
trial = Path(__file__).with_name("trial.py").resolve()
with TemporaryDirectory() as home:
    root = Path(home)
    digest = sha256()
    files = sorted((source / "src/freefall").rglob("*.py"))
    for name in ("test_server.py", "ws_test_server.py", "brain_host.py"):
        files.append(source / "tests" / name)
    for file in files:
        name = file.relative_to(source)
        data = file.read_bytes()
        digest.update(str(name).encode() + b"\0" + data + b"\0")
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_bytes(data)
    if digest.hexdigest() != "48dc879652098b24b6fcd0f967c695d8145be1544c061f2d48d4982209ce69a5":
        raise SystemExit("Expected official Freefall e2644207 Python sources and test helpers")
    subprocess.run([sys.executable, "-I", "-B", trial], cwd=root, check=True, timeout=90,
                   env=dict(HOME=home, TMPDIR=home, PATH="/usr/bin:/bin"))
