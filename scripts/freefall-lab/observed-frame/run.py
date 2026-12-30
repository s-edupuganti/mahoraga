"""Run the private comparison against a temporary, fingerprinted 07f94626 copy."""
from hashlib import sha256
import os
from pathlib import Path
from subprocess import run
import sys
from tempfile import TemporaryDirectory


if os.name != "posix" or len(sys.argv) != 2:
    raise SystemExit("Use python -I -B run.py /path/to/freefall-at-07f94626 on Unix")

source = Path(sys.argv[1]).resolve()
kit = Path(__file__).resolve().parent
with TemporaryDirectory() as home:
    root = Path(home)
    paths = sorted((source / "src/freefall").rglob("*.py"))
    paths += [source / "tests" / name for name in ("test_server.py", "ws_test_server.py", "brain_host.py")]
    digest = sha256()
    for path in paths:
        name = path.relative_to(source)
        data = path.read_bytes()
        digest.update(str(name).encode() + b"\0" + data + b"\0")
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_bytes(data)
    if digest.hexdigest() != "67b1ed62e3f08a7adfd338b2ec49910206605d11ac1e7b6d868dde781949300d":
        raise SystemExit("Expected the 07f94626 controller and test sources")

    # Only the copied Session opts in. All four hooks run on the original
    # observe, focus query and act paths. No changes to the control protocol.
    path = root / "src/freefall/server/session.py"
    text = path.read_text().replace(
        "                f = self.ring.newest()\n                return dict(",
        "                f = self.ring.newest()\n                result = dict(",
    )
    for needle, hook in [
        ("    async def call(self, op, **args):",
         '        trial = getattr(self, "_one_edit", None)\n        if trial:\n            trial.begin(self, op)'),
        ('                    tasks=await self.call("tasks"),\n                )',
         "                if trial:\n                    trial.observe(self, f)\n                return result"),
        ('        f = reply.get("focus") if isinstance(reply, dict) else None',
         '        if trial := getattr(self, "_one_edit", None):\n            trial.focus = f'),
        ("                async def act():\n                    await self.fresh()",
         '                    if trial:\n                        return await trial.act(self, args["lines"])'),
    ]:
        if text.count(needle) != 1:
            raise SystemExit("Expected the pinned session call sites")
        text = text.replace(needle, needle + "\n" + hook)
    path.write_text(text)
    run([sys.executable, "-I", "-B", kit / "trial.py"], cwd=root,
        env=dict(HOME=home, TMPDIR=home, PATH="/usr/bin:/bin"), check=True, timeout=60)
