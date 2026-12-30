"""Reproduce the three offline prerequisites. No product process reads this snapshot."""

from hashlib import sha256
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory


if len(sys.argv) != 4 or sys.platform != "darwin":
    raise SystemExit("Usage on macOS: python -I -B verify.py FREEFALL_031 FORK_07F94626 POST_INPUT_DIR")

here = Path(__file__).resolve().parent
legacy, fork, adapter = (Path(arg).resolve() for arg in sys.argv[1:])
# The other two trials ship with this checkout. #235 can come from a separate worktree.
pins = {
    "adapter.py": "e18392b431b906aca3e15d730ae8f9ebcd5dd9e44575b0020ef7c664285d50e6",
    "compare.py": "adb52f89c8d3ae200a30fb97f7f5147c7d385f583fe4c84963a3ac7de8e84706",
    "mac.py": "2ef700afe23cb6e6bea7e1bc0c98324ba01fc653b98dd6a01795993bb69acf09",
    "pinned.py": "f2474280a24a35ffc0fd141889299f4122d6547344f1ae7da631e5e8c5dac37a",
}
for name, digest in pins.items():
    if sha256((adapter / name).read_bytes()).hexdigest() != digest:
        raise SystemExit(f"Expected {name} from #235 at 6e10f305")


def run(script, *args):
    with TemporaryDirectory() as home:
        # Only #235 imports adjacent Python modules. Run its four pinned files in isolation.
        if script.parent == adapter:
            for name in pins:
                (Path(home) / name).write_bytes((adapter / name).read_bytes())
            script = Path(home) / script.name
        return subprocess.run(
            [sys.executable, "-B", script, *args], check=True, text=True,
            stdout=subprocess.PIPE, cwd=home, timeout=180,
            env=dict(HOME=home, TMPDIR=home, PATH="/usr/bin:/bin", FREEFALL_SRC=str(fork)),
        ).stdout.splitlines()


controller = run(here.parent / "textedit/compare.py", legacy, fork)
swift = run(here.parent / "editor-target/run.py", fork)
frames = {}
for line in run(adapter / "compare.py"):
    row = json.loads(line)
    frames[row["trace"]] = {key: row["adapter"][key] for key in ("post_input", "effect", "reason")}

actual = {
    "controller": {" ".join(row.split()[:2]): row.split("AX reads  ")[1] for row in controller},
    "swift": swift,
    "frames": frames,
}
if actual != json.loads((here / "evidence.json").read_text()):
    print(json.dumps(actual, indent=2))
    raise SystemExit("Trial results differ from the Pi replay fixture")
print("Matched 18 controller cases, the Swift editor trial and three post-input traces.")
