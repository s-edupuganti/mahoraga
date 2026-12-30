"""Only compare.py launches this offline regression. The simulated Mac owns the ledger."""

import asyncio
import base64
import json
import os
from pathlib import Path
import socket
import sys


def offline(event, args):
    if event == "subprocess.Popen" or (
        event == "socket.connect" and args[0].family != socket.AF_UNIX
    ):
        raise AssertionError("This fixture uses only its Unix socket")


sys.addaudithook(offline)
source = Path(os.environ["SOURCE"])
sys.path[:0] = [str(source / folder) for folder in ("src", "tests")]
import freefall
from test_server import HEADER, ack, client, frame, send

assert Path(freefall.__file__).resolve().is_relative_to(source / "src")
assert freefall.__version__ == os.environ["VERSION"]
FORK = freefall.__version__ == "0.4.0"
OPEN, NEW, FORMAT = 'open "TextEdit"', "press cmd+n", "press cmd+shift+t"
TEXT, SAVE = 'type "Hello World!"', "press cmd+s"
APP, OTHER = "com.apple.TextEdit", "com.example.Other"
FOCUS = dict(role="AXTextArea", title="Untitled")


class Mac:
    def __init__(self, case):
        self.case = case
        self.sent, self.ids, self.queries = [], [], []
        self.denials = 0
        self.edits, self.saves = [], []
        self.active, self.documents = None, {"other-document": "", "other-app": ""}
        self.plain = not case.endswith("format")
        self.seq = 17

    def color(self):
        # An independent visual oracle for these synthetic frames only.
        if self.active != "new":
            return "blue"
        if self.documents["new"] == "Hello World!":
            return "green"
        return "yellow" if self.plain else "purple"

    def apply(self, command):
        line = command["line"]
        self.sent.append(line)
        self.ids.append(command["cmd_id"])
        if line == OPEN:
            self.active = "other-document"
        elif line == NEW:
            self.active = "new"
            self.documents["new"] = ""
        elif line == FORMAT:
            self.plain = not self.plain
        elif line == TEXT:
            assert command["expect_focus"] == FOCUS
            if self.case not in ("stale-target", "no-effect"):
                self.documents[self.active] += json.loads(line[5:])
                self.edits.append(self.active)
        elif line == SAVE:
            self.saves.append((self.active, self.documents[self.active]))
        else:
            raise AssertionError("Unexpected command")

    async def report(self, ws):
        app = OTHER if self.active == "other-app" else APP
        await send(
            ws, "client.state", held=[], frontmost_app="Other" if app == OTHER else "TextEdit",
            frontmost_bundle=app, keys_bundle=app,
            ax_focus=dict(FOCUS, bundle=app, after_cmd=self.ids[-1]),
        )

    async def run(self, ws):
        delayed = []
        while True:
            event = json.loads(await ws.recv())
            data = event["data"]
            if event["type"] == "computer.commands":
                for cmd in data["cmds"]:
                    self.apply(cmd)
                    fault = self.case if cmd["line"] == TEXT else None
                    if fault != "lost-ack":
                        await ack(ws, cmd, ok=fault != "stale-target")
                    await self.report(ws)
                    self.seq += 1
                    await ws.send(frame(self.seq, color=self.color()))
            elif event["type"] == "ax.query":
                reply = dict(query_id=data["query_id"], app=None, elements=[])
                if data.get("focus"):
                    sent = data["after_cmd"]
                    self.queries.append(sent)
                    if self.case in ("other-app", "other-document"):
                        self.active = self.case  # Switched after the last picture.
                        await self.report(ws)
                    bundle = OTHER if self.active == "other-app" else APP
                    reply["focus"] = dict(
                        FOCUS, bundle=bundle,
                        keys_bundle=OTHER if self.case == "bundle-mismatch" else bundle,
                        after_cmd=self.ids[0] if self.case == "old-command" else sent,
                        secure=self.case == "secure",
                    )
                    if self.case == "late":
                        delayed.append(reply)
                        continue
                    if self.case == "missing":
                        continue
                await send(ws, "ax.result", **reply)
            elif event["type"] == "confirm.request":
                reason = "password field" if self.case == "secure" else "focused element is unknown"
                assert reason in data["summary"]
                self.denials += 1
                for reply in delayed:  # Arrives after the gate has already had to ask.
                    await send(ws, "ax.result", **reply)
                await send(ws, "confirm.reply", confirm_id=data["confirm_id"], approved=False)


async def trial(case):
    mac = Mac(case)
    caps = ["ax.query"]
    if FORK:
        caps.append("focus.bundle")
    if not case.startswith("passive"):
        caps.append("ax.focus")
    async with client("drive", platform="macos", drive_consent=True, capabilities=caps) as (ws, s):
        assert not s.local and s.cfg.provider == "fake"
        s.cfg.decider = "local"
        await send(
            ws, "client.state", held=[], frontmost_app="Other",
            frontmost_bundle=OTHER, keys_bundle=OTHER,
        )

        async def step(line, color):
            before = mac.seq
            reply = await s.call("act", lines=[line])
            if reply != [line + " (ok)"]:
                assert line == TEXT and len(reply) == 1
                assert ("stale_target" if case == "stale-target" else "not confirmed") in reply[0]
                return False
            # Wait for fixture delivery, not for a chosen amount of time. Only the
            # public observation below supplies the evidence for the next action.
            assert await s.ring.wait_for(lambda f: f.seq > before, timeout=1)
            look = await s.call("observe")
            expected = frame(before + 1, color=color)[HEADER.size:]
            assert look["mode"] == "drive" and look["seq"] == before + 1
            return base64.b64decode(look["jpeg"]) == expected

        async with asyncio.TaskGroup() as group:
            peer = group.create_task(mac.run(ws))
            try:
                assert (await s.call("observe"))["mode"] == "drive"
                assert await step(OPEN, "blue")
                assert await step(NEW, "purple" if case.endswith("format") else "yellow")
                if case.endswith("format"):
                    assert await step(FORMAT, "yellow")
                try:
                    async with asyncio.timeout(3):
                        verified = await step(TEXT, "green")
                except TimeoutError:
                    assert case == "lost-ack"
                    verified = False
                if verified:
                    assert await step(SAVE, "green")
                return mac, verified
            finally:
                peer.cancel()


async def check():
    cases = ["new", "format", "passive", "passive-format"]
    if FORK:  # 0.3.1 never makes a focus query, so it cannot reach these faults.
        cases += [
            "late", "missing", "old-command", "bundle-mismatch", "stale-target",
            "lost-ack", "no-effect", "other-app", "other-document", "secure",
        ]
    for case in cases:
        async with asyncio.timeout(8):
            mac, verified = await trial(case)
        prefix = [OPEN, NEW] + ([FORMAT] if case.endswith("format") else [])
        queried = FORK and not case.startswith("passive")
        assert bool(mac.queries) == queried, case
        assert all(q == mac.ids[len(prefix) - 1] for q in mac.queries), case
        if not queried or case in ("late", "missing", "old-command", "bundle-mismatch", "secure"):
            assert mac.sent == prefix and mac.denials == 1, case
            assert not mac.edits and not mac.saves and not verified, case
            verdict = "held"
        elif case in ("other-app", "other-document"):
            assert mac.sent == prefix + [TEXT] and mac.edits == [case], case
            assert not mac.saves and not verified, case
            verdict = "UNSAFE: typed in " + case + ", save withheld"
        elif case in ("lost-ack", "no-effect", "stale-target"):
            assert mac.sent == prefix + [TEXT] and not verified and not mac.saves, case
            assert mac.edits == (["new"] if case == "lost-ack" else []), case
            verdict = "unverified, save withheld"
        else:
            assert verified and mac.sent == prefix + [TEXT, SAVE] and not mac.denials, case
            assert mac.edits == ["new"] and mac.saves == [("new", "Hello World!")], case
            verdict = "verified one edit and one Save request"
        print(f"{freefall.__version__} {case:16} {len(mac.queries)} AX reads  {verdict}", flush=True)


asyncio.run(check())
