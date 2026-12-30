"""Load the pinned Freefall source from FREEFALL_SRC, or refuse to run."""

import hashlib
import os
import sys
from pathlib import Path

COMMIT = "07f946267b24154658c5506bef07ae13e83a074e"
VERSION = "0.4.0"
# The two files this trial depends on, as they are in COMMIT.
FILES = {
    "capture/ring.py": "c097dcd09488488d314a51c11c6632f483b580669c27d11e007823ad981f6768",
    "server/session.py": "73abf6ef52091f74271206b3b4b3d92550e1323a3a2f4d59df5b738669b850a5",
}


def check(root):
    """The package folder of a source tree, once it is known to be the pinned one."""
    package = Path(root) / "src" / "freefall"
    for name, expected in FILES.items():
        path = package / name
        if not path.is_file():
            raise SystemExit(f"FREEFALL_SRC has no src/freefall/{name}")
        if hashlib.sha256(path.read_bytes()).hexdigest() != expected:
            raise SystemExit(f"src/freefall/{name} is not the one in {COMMIT[:8]}")
    return package


def load():
    root = os.environ.get("FREEFALL_SRC")
    if not root:
        raise SystemExit(f"Set FREEFALL_SRC to a disposable copy of Freefall {COMMIT[:8]}")
    package = check(root).resolve()
    sys.path.insert(0, str(package.parent))
    import freefall

    if Path(freefall.__file__).resolve().parent != package or freefall.__version__ != VERSION:
        raise SystemExit(f"Python loaded another Freefall than {VERSION} from FREEFALL_SRC")
