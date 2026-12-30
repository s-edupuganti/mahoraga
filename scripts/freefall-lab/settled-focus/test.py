"""Exercise the real 0.3.1 state receiver and selector, never a command path."""
import asyncio
import json
from pathlib import Path
from subprocess import check_output
import sys
from types import SimpleNamespace

sys.path.insert(0, str(Path.cwd() / "src"))
from freefall.server import session
from freefall.server.dispatch import FOCUS_REPORT_LAG_S, SessionBrain


async def replay(case):
    stream = check_output(["./trial", case, str(FOCUS_REPORT_LAG_S)], text=True)
    s = session.Session(SimpleNamespace(ring_size=3))
    brain = SimpleNamespace(executor=SimpleNamespace(s=s))
    s.serial = s.focus_moved_serial = 1
    s.focus_moved_t = 10.0
    seen, selected = [], []
    for line in stream.splitlines():
        event = json.loads(line)
        t = event["ts"]
        if case in ("command", "second") and t >= 11.75:
            s.serial = s.focus_moved_serial = 2
            s.focus_moved_t = 11.3
        session.time = SimpleNamespace(monotonic=lambda: t)
        await s.receive(line)
        if focus := s.state.get("ax_focus"):
            seen.append((t, focus["after_cmd"]))
        if result := SessionBrain.client_focus(brain):
            selected.append((t, result))
    return seen, selected


async def test():
    early = (10.75, "c_000000000001")
    seen, selected = await replay("stock")
    assert seen == [early] and not selected, (seen, selected)
    print("Stock: 60 s of stable polls. One early report at +0.75 s. No usable focus.", flush=True)
    seen, selected = await replay("stable")
    assert seen == [early, (11.75, early[1])], seen
    field = {"role": "AXTextArea", "title": "First Text View"}
    assert selected == [(11.75, field)], selected
    print("Trial: a new read at +1.25 s, selected once at +1.75 s.")
    seen, selected = await replay("second")
    second = "c_000000000002"
    assert seen == [early, (12.25, second), (13.25, second)], seen
    assert selected == [(13.25, field)], selected
    print("Rebound after command 2: discarded the in-flight read, selected only command 2.")
    for case in ("command", "app", "window", "returned", "document", "unknown", "frame", "stop", "secure",
                 "missing", "late", "stalled", "early", "untrusted"):
        seen, selected = await replay(case)
        assert seen == [early] and not selected, (case, seen, selected)
        print(f"{case}: no settled focus")


asyncio.run(test())
