"""Fail unless wrong and mixed Swift trees are refused before any subprocess."""
from pathlib import Path
from runpy import run_path
import sys
from tempfile import TemporaryDirectory
from unittest.mock import patch


def refused(root, module, revision=None):
    runner = Path(__file__).with_name("run.py")
    args = [str(runner), str(root)]
    if revision:
        args.extend(["--revision", revision])
    expected = f"Expected {module} from Freefall {revision or '07f94626'}"
    early_build = AssertionError("built before checking both modules")
    with patch.object(sys, "argv", args), patch("subprocess.run", side_effect=early_build):
        try:
            run_path(str(runner), run_name="__main__")
        except SystemExit as error:
            if str(error) == expected:
                print(f"Refused before build: {expected}")
                return
            raise
    raise AssertionError(f"Accepted mismatched source: {expected}")


if len(sys.argv) != 3:
    raise SystemExit("Run check_pins.py /path/to/fork /path/to/official")
fork, official = (Path(arg).resolve() for arg in sys.argv[1:])
refused(official, "FreefallCore")  # default must stay on the fork
refused(fork, "FreefallCore", "e2644207")
for core, client, revision in [(fork, official, "07f94626"), (official, fork, "e2644207")]:
    with TemporaryDirectory() as tmp:
        source = Path(tmp) / "app/Sources"
        source.mkdir(parents=True)
        (source / "FreefallCore").symlink_to(core / "app/Sources/FreefallCore")
        (source / "FreefallClient").symlink_to(client / "app/Sources/FreefallClient")
        refused(tmp, "FreefallClient", revision)
