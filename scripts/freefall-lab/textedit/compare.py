"""Run each trusted checkout's public-session tests in a new, disposable process."""

from hashlib import sha256
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory


if len(sys.argv) != 3 or os.name != "posix":
    raise SystemExit("Usage on Unix: python -I -B compare.py PATH_TO_0.3.1 PATH_TO_07f94626")

# Both the fork and the upstream release say 0.4.0. Check the code we exercise
# even in exported trees without .git. Use only trusted, clean source copies.
pins = {
    "0.3.1": "be2dfe65b93f719f914edf853aa8cca9804eb22206c7ed003427c502047c182c",
    "0.4.0": "03d01b9cb72c8adecb487baae83cd731b5aac24e7a1f9cddb9210e8df139ed34",
}
files = (
    "src/freefall/server/session.py", "src/freefall/server/dispatch.py",
    "src/freefall/brain/loop.py", "tests/test_server.py",
)
for root, (version, pin) in zip(sys.argv[1:], pins.items()):
    source = Path(root).resolve()
    if sha256(b"".join((source / name).read_bytes() for name in files)).hexdigest() != pin:
        raise SystemExit(f"Expected the pinned Freefall {version} source and test fixtures.")
    with TemporaryDirectory() as home:
        subprocess.run(
            [sys.executable, "-I", "-B", Path(__file__).with_name("trial.py").resolve()],
            cwd=home,
            env=dict(
                HOME=home, TMPDIR=home, PATH="/usr/bin:/bin",
                SOURCE=str(source), VERSION=version,
            ),
            check=True,
        )
