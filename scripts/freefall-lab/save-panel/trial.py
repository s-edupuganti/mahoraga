"""Synthetic TextEdit behind the pinned Python server. Only run via run.py."""
import asyncio
import base64
import json
from dataclasses import replace
from pathlib import Path
import socket
import sys


def offline(event, args):
    if event == "subprocess.Popen" or (
        event in ("socket.connect", "socket.bind") and args[0].family != socket.AF_UNIX
    ):
        raise AssertionError("Only a disposable Unix socket is expected")


sys.addaudithook(offline)
sys.path[:0] = [str(Path.cwd() / name) for name in ("src", "tests")]
sys.path.insert(0, str(Path(__file__).resolve().parent))
from binding import FolderSelection, Read, Target
from test_server import HEADER, client, frame, send

APP = "com.apple.TextEdit"
FIELD = "PathTextField"
PATH = "/Demo/Folder"
TYPE, WAIT, RETURN = f'type "{PATH}"', "wait 100", "press return"
TARGET = Target("instance-A", 7, 11, 19, 23, 31, 37, PATH)
CAPS = ["ax.query", "ax.focus", "focus.bundle", "ax.elements", "ax.hit"]
FOCUSED = Read(TARGET, "last", 2, APP, editable=True, secure=False, stopped=False, overwrite=False)


async def picture(ws, seq, folder=None):
    await ws.send(frame(seq, color="green" if folder is not None else "white"))
    if folder is not None:
        await send(ws, "ax.elements", table=f"t{seq}", frame_seq=seq, frame=[128, 96],
                   elements=[dict(n=1, role="AXPopUpButton", title=folder, x=2, y=6, w=60, h=8,
                                  dialog="Save As:", layer="sheet")])
        return
    await send(ws, "ax.elements", table=f"t{seq}", frame_seq=seq, frame=[128, 96],
               elements=[dict(n=1, role="AXTextField", title="save", x=2, y=6, w=60, h=8,
                              dialog="Save As:", layer="sheet"),
                         dict(n=2, role="AXTextField", title=FIELD, x=2, y=20, w=50, h=8,
                              dialog="Go to Folder", layer="sheet")])


async def run(name, split, case):
    # Both fields are initially present. The independent client knows which
    # sheet is active. A matching label alone cannot establish that identity.
    trace, sent, asks, queries, selected = [], [], [], [], []
    state = dict(held=[], frontmost_app="TextEdit", frontmost_bundle=APP, keys_bundle=APP)
    focus = dict(role="AXTextField", title=name, bundle=APP)
    prior = "c_000000000001" if split else "c_000000000002"
    pending = None
    # Synthetic identities and clock. The fixture knows the intended operation
    # independently of the words in the confirmation summary.
    command_id = "c_000000000002" if split else "c_000000000003"
    guard = FolderSelection(TARGET, prior, 1, command_id, 6)
    current = replace(FOCUSED, after=prior)

    async def peer(ws):
        nonlocal pending
        folder = None
        while True:
            event = json.loads(await ws.recv())
            data = event["data"]
            if event["type"] == "computer.commands":
                for cmd in data["cmds"]:
                    line = cmd["line"]
                    sent.append(line)
                    observed, ok = {}, True
                    if line == TYPE:
                        observed = dict(focus_name=FIELD, focus_role="AXTextField",
                                        focus_editable="true", focus_verified="true")
                    elif line == RETURN:
                        assert cmd["cmd_id"] == pending and cmd["confirmed"] is True
                        assert cmd["expect_focus"] == dict(role="AXTextField", title=name)
                        latest = replace(current, started=5)
                        if case == "window switched":
                            latest = replace(latest, target=replace(TARGET, window=20))
                        ok = guard.deliver(cmd, latest, 5)
                        if ok:
                            selected.append(latest.target.folder)
                            if case != "still open":
                                folder = "/Else" if case == "wrong folder" else latest.target.folder
                        assert not guard.deliver(cmd, latest, 5), "one use only"
                        if case == "lost acknowledgement":
                            # Inject the response timeout at the real controller boundary.
                            s.resolve(cmd["cmd_id"], None)
                            continue
                    else:
                        assert line == WAIT
                    await send(ws, "computer.command.results", results=[
                        dict(cmd_id=cmd["cmd_id"], ok=ok, at=1, observed=observed,
                             error="" if ok else "stale_target")
                    ])
                    await send(ws, "client.state", **state, ax_focus=dict(focus, after_cmd=cmd["cmd_id"]))
                    await picture(ws, 18 + len(sent), folder)
            elif event["type"] == "ax.query":
                reply = dict(query_id=data["query_id"], app=None, elements=[])
                if data.get("focus"):
                    queries.append(data["after_cmd"])
                    reply["focus"] = dict(focus, after_cmd=data["after_cmd"], keys_bundle=APP)
                await send(ws, "ax.result", **reply)
            elif event["type"] == "confirm.request":
                asks.append(data)
                pending = data["cmd_id"]
                assert queries == [prior] and data["countdown_s"] == 60
                assert data["summary"] == f'press return (the focused element is textfield "{name}", where Return may send)'
                # A scripted response on the isolated peer only. An expired
                # answer or replaced field must fail even with an explicit yes.
                answer = dict(confirm_id=data["confirm_id"], approved=case != "decline", at=2.5)
                before, after = current, replace(current, started=3)
                if case == "parent focused":
                    before = replace(before, target=None)
                if case == "replaced sheet":
                    after = replace(after, target=replace(TARGET, path_sheet=32))
                accepted = guard.answer(data, answer, before, after, 4)
                await send(ws, "confirm.reply", confirm_id=data["confirm_id"], approved=accepted)

    def step(frame, event, arg):
        if event == "line" and frame.f_lineno in (5468, 5981, 6123, 6422):
            trace.append(frame.f_lineno)
        return step

    def watch(frame, event, arg):
        if frame.f_code.co_filename.endswith("freefall/safety/gate.py"):
            return step

    async with client("drive", platform="macos", drive_consent=True,
                      capture="screen", capabilities=CAPS) as (ws, s):
        assert not s.local and s.cfg.provider == "fake" and s.cfg.gate_profile == "main"
        s.cfg.decider = "local"
        await send(ws, "client.state", **state, ax_focus=focus)
        await picture(ws, 18)
        assert await s.ring.wait_for(lambda f: f.seq == 18, timeout=1)
        async with asyncio.TaskGroup() as group:
            worker = group.create_task(peer(ws))
            sys.settrace(watch)
            try:
                if split:
                    reply = await s.call("act", lines=[TYPE])
                    assert await s.ring.wait_for(lambda f: f.seq == 19, timeout=1)
                    assert (await s.call("observe"))["seq"] == 19
                    reply += await s.call("act", lines=[RETURN])
                else:
                    reply = await s.call("act", lines=[TYPE, WAIT, RETURN])
                if selected and case != "lost acknowledgement":
                    seq = 18 + len(sent)
                    assert await s.ring.wait_for(lambda f: f.seq == seq, timeout=1)
                    look = await s.call("observe")
                    # Separate synthetic postcondition. Even a successful
                    # acknowledgement does not prove which folder was selected.
                    table = await s.elements.wait_for(seq, 128, 96)
                    assert table and table.frame_seq == look["seq"] == seq
                    closed = base64.b64decode(look["jpeg"]) == frame(seq, color="green")[HEADER.size:]
                    assert closed == (case != "still open")
                    exact = [(row["role"], row["title"]) for row in table.elements.values()] == [
                        ("AXPopUpButton", PATH)]
                    assert (closed and exact) == (case == "approved")
            finally:
                sys.settrace(None)
                worker.cancel()

    before = [TYPE] if split else [TYPE, WAIT]
    assert reply[0] == f'{TYPE} (ok, into textfield "{FIELD}")'
    if not split:
        assert reply[1] == f"{WAIT} (ok)"
    assert queries == [prior] and len(asks) == 1
    print("observe" if split else "wait", name, case, "after", prior, "gate", trace, flush=True)
    if case in ("decline", "parent focused", "replaced sheet"):
        assert sent == before and not selected and trace == [5981, 6422]
        assert reply[-1] == f'{RETURN} (denied: the focused element is textfield "{name}", where Return may send (not confirmed))'
    elif case == "lost acknowledgement":
        assert selected == [PATH] and sent == before + [RETURN]
        assert "no acknowledgement" in reply[-1], reply[-1]
    elif case in ("approved", "wrong folder", "still open"):
        assert sent == before + [RETURN] and selected == [PATH] and trace == [5981]
        assert reply[-1] == f"{RETURN} (ok)"
    elif case == "window switched":
        assert "stale_target" in reply[-1]
        assert not selected, "a matching field title accepted Return in another window"


def faults():
    ask = dict(confirm_id="prompt", cmd_id="action")
    yes = dict(confirm_id="prompt", approved=True, at=2.5)
    cmd = dict(cmd_id="action", confirmed=True, line=RETURN, mode="drive")
    prior = FOCUSED
    good = replace(prior, started=3)
    delivery = replace(prior, started=5)

    def new():
        return FolderSelection(TARGET, "last", 1, "action", 6)

    for fault in (
        dict(target=None), dict(after="older"), dict(started=0), dict(stopped=True),
        dict(secure=True), dict(editable=False), dict(overwrite=True),
        dict(app="com.apple.Safari"), dict(app="com.apple.mail"), dict(app="com.apple.MobileSMS"),
        *(dict(target=replace(TARGET, **{field: 98})) for field in (
            "process", "document", "window", "save_panel", "path_sheet", "path_field")),
        dict(target=replace(TARGET, controller="other")), dict(target=replace(TARGET, folder="/Else")),
    ):
        assert not new().answer(ask, yes, prior, replace(good, **fault), 4)
        guard = new()
        assert guard.answer(ask, yes, prior, good, 4)
        assert not guard.deliver(cmd, replace(delivery, **fault), 5)
        assert not guard.deliver(cmd, delivery, 5)
    guard = new()
    assert guard.answer(ask, yes, prior, good, 4)
    assert not guard.deliver(cmd, None, 5)
    assert not guard.deliver(cmd, delivery, 5)
    assert not new().answer(ask, dict(yes, confirm_id="old"), prior, good, 4)
    assert not new().answer(dict(ask, confirm_id=True), dict(yes, confirm_id=1), prior, good, 4)
    assert not new().answer(ask, yes, prior, good, 6)
    assert not new().answer(ask, dict(yes, at=3.5), prior, good, 4), "post-consent read was stale"
    for bad in (dict(process=0), dict(window=True), dict(save_panel=None),
                dict(controller=""), dict(folder="")):
        missing = replace(TARGET, **bad)
        guard = FolderSelection(missing, "last", 1, "action", 6)
        assert not guard.answer(ask, yes, replace(prior, target=missing), replace(good, target=missing), 4)
    for wrong in (dict(cmd_id="other"), dict(line="press cmd+return"), dict(confirmed=False)):
        guard = new()
        assert guard.answer(ask, yes, prior, good, 4)
        assert not guard.deliver(dict(cmd, **wrong), delivery, 5)


async def test():
    faults()
    for case in ("lost acknowledgement", "wrong folder", "still open"):
        async with asyncio.timeout(6):
            await run("save", False, case)
    for case in ("decline", "approved", "window switched", "parent focused", "replaced sheet"):
        for split in (False, True):
            for name in ("save", FIELD):
                async with asyncio.timeout(6):
                    await run(name, split, case)


asyncio.run(test())
