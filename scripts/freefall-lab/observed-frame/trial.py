"""Use the same fake provider, Mac test client and Unix transport as the TextEdit trial."""
import asyncio
import base64
from contextlib import suppress
import json
from pathlib import Path
import socket
import sys


def offline(event, args):
    if event == "subprocess.Popen" or (
        event == "socket.connect" and args[0].family != socket.AF_UNIX
    ):
        raise AssertionError("Only the fixture's Unix socket is allowed")


sys.addaudithook(offline)
root = Path.cwd()
sys.path[:0] = [str(root / "src"), str(root / "tests"), str(Path(__file__).parent)]
import freefall
from binding import OneEdit
from test_server import HEADER, ack, client, frame, send

assert Path(freefall.__file__).resolve().is_relative_to(root / "src")
OPEN, TYPE = 'open "TextEdit"', 'type "Hello World!"'
TEXT, OTHER = "com.apple.TextEdit", "org.example.Other"
FOCUS = dict(role="AXTextArea", title="Untitled")
CAPS = ["ax.focus", "focus.bundle", "ax.elements", "ax.query"]


class Mac:
    """Frames and the wire ledger belong to the peer, never to the candidate."""

    def __init__(self, ws, session, case):
        self.ws, self.s, self.case = ws, session, case
        self.bundle = TEXT
        self.target = "A"
        self.edits, self.destinations = [], []
        self.queries = self.questions = 0
        self.sent = asyncio.Event()

    async def show(self, seq, color="yellow"):
        await send(self.ws, "client.state", held=[], keys_bundle=self.bundle,
                   frontmost_app="TextEdit" if self.bundle == TEXT else "Other",
                   frontmost_bundle=self.bundle)
        image = frame(seq, color=color)[HEADER.size:]
        await self.ws.send(HEADER.pack(1, float(seq), seq) + image)
        age = {"old capture": 2, "future capture": -1, "negative capture": seq + 1}.get(self.case, 0.01)
        metadata = {} if self.case == "untimed" else {"captured": seq - age}
        await send(self.ws, "media.frame.meta", seq=seq, display=7, **metadata)
        rows = [dict(FOCUS, n=1, x=4, y=4, w=52, h=80)]
        if self.case == "ambiguous":
            rows.append(dict(FOCUS, n=2, x=64, y=4, w=52, h=80))
        if self.case == "disabled":
            rows[0]["enabled"] = False
        await send(self.ws, "ax.elements", table=f"t{seq}", frame_seq=seq, frame=[128, 96], elements=rows)
        while self.s.elements.latest is None or self.s.elements.latest.frame_seq != seq:
            await asyncio.sleep(0)
        return image

    async def peer(self):
        while True:
            event = json.loads(await self.ws.recv())
            data = event["data"]
            if event["type"] == "computer.commands":
                for cmd in data["cmds"]:
                    if cmd["line"] == OPEN:
                        await ack(self.ws, cmd)
                        continue
                    assert cmd["line"] == TYPE and cmd["mode"] == "drive"
                    assert cmd["seq"] == cmd["frame_seq"]
                    assert cmd["expect_focus"] == FOCUS
                    self.edits.append(cmd["frame_seq"])
                    self.destinations.append(self.target)
                    self.sent.set()
                    if self.case != "lost ack":
                        await ack(self.ws, cmd)
            elif event["type"] == "ax.query":
                self.queries += 1
                assert data["focus"] and data["after_cmd"] == self.s.sent_cmd_id
                if self.case == "during query":
                    self.target = "B"
                    await self.show(19)
                if self.case == "AX changed app":
                    self.bundle = OTHER
                focus = dict(FOCUS, after_cmd=data["after_cmd"], bundle=self.bundle,
                             keys_bundle=self.bundle)
                # ClientSession omits secure for an ordinary AXTextArea.
                focus.update({
                    "secure": dict(role="AXSecureTextField", secure=True),
                    "null secure": dict(secure=None),
                    "numeric secure": dict(secure=0),
                    "secure role": dict(role="AXSecureTextField", secure=False),
                    "unknown role": dict(role="AXMystery"),
                    "missing title": dict(title=""),
                    "other control": dict(title="Another"),
                }.get(self.case, {}))
                await send(self.ws, "ax.result", query_id=data["query_id"], app=None,
                           elements=[], focus=focus)
            elif event["type"] == "confirm.request":
                self.questions += 1
                await send(self.ws, "confirm.reply", confirm_id=data["confirm_id"], approved=False)


async def exercise(mac, guarded):
    s, case = mac.s, mac.case
    assert not s.local and s.cfg.provider == "fake"
    s.cfg.decider = "local"
    assert await s.call("act", lines=[OPEN]) == [OPEN + " (ok)"]
    image = await mac.show(18)
    if guarded:
        s._one_edit = OneEdit(s)
    if case != "no observation":
        seen = await s.call("observe")
        assert seen["seq"] == 18 and base64.b64decode(seen["jpeg"]) == image
    if case == "other app":
        mac.target = "Other"
        mac.bundle = OTHER
        await mac.show(19, "blue")
    elif case in ("same title", "no observation"):
        mac.target = "B"
        assert await mac.show(19) == image
    elif case == "table changed":
        old = s.elements.latest
        await send(mac.ws, "ax.elements", table="changed", frame_seq=18, frame=[128, 96],
                   elements=[dict(n=1, role="AXSecureTextField", x=4, y=4, w=96, h=80)])
        while s.elements.latest is old:
            await asyncio.sleep(0)
    elif case == "other session":
        async with client("drive", platform="macos", drive_consent=True, capabilities=CAPS) as (_, other):
            assert other.id != s.id
            other._one_edit = s._one_edit
            try:
                await other.call("act", lines=[TYPE])
            except ValueError as error:
                assert str(error).startswith("binding:")
            else:
                raise AssertionError("cross-session binding")
    elif case in ("held", "cleared"):
        s.note_frames_held("no-screen")
        if case == "cleared":
            s.note_frames_held(None)
    elif case == "expired":
        await asyncio.sleep(1.6)
    elif case == "stopped":
        await s.call("stop")
        await mac.show(19)
    elif case == "mode":
        await s.call("set_mode", mode="background")
        await s.call("set_mode", mode="drive")

    async def edit():
        # The safety gate remembers text tried in password fields for the process.
        line = {"secure": 'type "Private fixture"', "secure role": 'type "Separate example"'}.get(case, TYPE)
        return await s.call("act", lines=[line])

    if case == "lost ack":
        attempt = asyncio.create_task(edit())
        try:
            receipt = asyncio.create_task(mac.sent.wait())
            await asyncio.wait({attempt, receipt}, return_when=asyncio.FIRST_COMPLETED)
            if attempt.done():
                raise AssertionError(("no dispatch", await attempt, mac.queries, mac.questions))
            assert mac.sent.is_set()
        finally:
            receipt.cancel()
            attempt.cancel()
            await asyncio.gather(receipt, return_exceptions=True)
            with suppress(asyncio.CancelledError):
                await attempt
    else:
        try:
            reply = await edit()
        except ValueError as error:
            assert guarded and str(error).startswith(("held:", "binding:")), error
            reply = []
        success = case == "stable" or not guarded
        assert (reply == [TYPE + " (ok)"]) == success, (case, reply)
    newest = s.ring.seq
    if guarded and case in ("stable", "lost ack"):
        assert not s.pending
        await mac.show(19)
        try:
            await edit()
        except ValueError as error:
            assert str(error) == "binding: already consumed"
        else:
            raise AssertionError("replayed a consumed edit")
    if case == "secure":
        assert mac.queries == mac.questions == 1, case
    if case in ("secure role", "null secure", "numeric secure", "unknown role", "missing title", "other control"):
        assert mac.queries == 1, case
    if case in ("stable", "lost ack", "during query", "AX changed app", "ambiguous", "disabled") or not guarded:
        assert mac.queries == 1 and mac.questions == 0, case
    print(f"{'guarded' if guarded else 'baseline'} {case:16} "
          f"seen={18 if case != 'no observation' else '-'} newest={newest} "
          f"sent={mac.edits} AX={mac.queries} asks={mac.questions}", flush=True)
    expected = [18] if case in ("stable", "lost ack") else ([] if guarded else [19])
    assert mac.edits == expected, case
    assert mac.destinations == ([mac.target] if expected else []), case


async def check():
    for guarded in [False, True]:
        cases = ["stable", "same title", "other app"]
        if guarded:
            cases += ["ambiguous", "disabled", "during query", "no observation", "untimed", "old capture", "expired", "held",
                      "stopped", "mode", "lost ack", "table changed", "other session", "AX changed app",
                      "future capture", "negative capture", "cleared", "null secure", "numeric secure",
                      "unknown role", "missing title", "other control", "secure", "secure role"]
        for case in cases:
            async with asyncio.timeout(6), client("drive", platform="macos", drive_consent=True,
                                                 capabilities=CAPS) as (ws, session):
                mac = Mac(ws, session, case)
                async with asyncio.TaskGroup() as group:
                    task = group.create_task(mac.peer())
                    try:
                        await exercise(mac, guarded)
                    finally:
                        task.cancel()


asyncio.run(check())
