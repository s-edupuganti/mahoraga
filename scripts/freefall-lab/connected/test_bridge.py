"""Offline controller with a synthetic button. Never load the Freefall package."""

import asyncio
import json
import socket
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

TOKEN = "fixture-current"
CLICK = "click 10 20"
ACK = [CLICK + " (ok)"]


class BridgeTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        # Trip the actual fallback and capture import points in the reference fork.
        self.sessions = Mock(side_effect=AssertionError("local session"))
        self.captures = Mock(side_effect=AssertionError("local capture"))
        backends = {
            "freefall": None,
            "freefall.server": SimpleNamespace(Session=self.sessions),
            "freefall.capture.capturer": SimpleNamespace(Capturer=self.captures),
        }
        self.enterContext(patch.dict(sys.modules, backends))
        from bridge import TrialBridge, TrialError
        self.Bridge = TrialBridge
        self.Error = TrialError
        self.connect = self.enterContext(
            patch("asyncio.open_unix_connection", wraps=asyncio.open_unix_connection)
        )

    def tearDown(self):
        self.sessions.assert_not_called()
        self.captures.assert_not_called()

    def bridge(self, **options):
        trial = self.Bridge(**options)
        self.addAsyncCleanup(trial.close)
        return trial

    async def exchange(
        self, answer, *, reason=None, effects=1, uncertain=False, op="act", token=TOKEN
    ):
        trial = self.bridge(token=token, timeout=0.25 if answer == "stall" else 2)
        self.connect.reset_mock()
        requests = []
        button = 0
        peers = []
        args = {"lines": [CLICK]} if op == "act" else {}

        async def controller(reader, writer):
            nonlocal button
            try:
                request = json.loads(await reader.readline())
                requests.append(request)
                if request["token"] != TOKEN:
                    data = b'{"error":"unauthorized"}\n'
                elif answer == "offline":
                    data = b'{"offline":true}\n'
                elif answer == "denied":
                    data = b'{"value":["click 10 20 (denied: not confirmed)"]}\n'
                elif answer == "drop-before-effect":
                    data = None
                else:
                    if request["op"] == "act":
                        button += 1
                    data = answer
                if data == "shutdown":
                    await trial.close()
                    data = "stall"
                if data == "stall":
                    await reader.read()
                elif data is not None:
                    writer.write(data)
                    await writer.drain()
                    # A complete reply must finish even if the peer keeps its end open.
                    if data.endswith(b"\n"):
                        await reader.read()
            finally:
                writer.close()
                await writer.wait_closed()

        def accept(reader, writer):
            peers.append(asyncio.create_task(controller(reader, writer)))

        server = await asyncio.start_unix_server(accept, trial.socket_path)
        async with server, asyncio.timeout(4):
            if reason:
                with self.assertRaises(self.Error) as error:
                    await trial.call(op, **args)
                self.assertEqual(error.exception.reason, reason)
                self.assertEqual(error.exception.unverified, uncertain)
            else:
                result = await trial.call(op, **args)
                self.assertEqual(result, ACK if op == "act" else [])
            await asyncio.gather(*peers)
        self.assertEqual(self.connect.await_count, 1)
        self.assertEqual(requests, [{"op": op, **args, "token": token}])
        self.assertEqual(button, effects)

    async def test_ack_and_query(self):
        await self.exchange(json.dumps({"value": ACK}).encode() + b"\n")
        await self.exchange(b'{"value":[]}\n', op="tasks", effects=0)

    async def test_missing_and_refused_before_send(self):
        trial = self.bridge(token=TOKEN)
        for attempt, reason in enumerate(("missing", "refused"), 1):
            if reason == "refused":
                with socket.socket(socket.AF_UNIX) as stale:
                    stale.bind(str(trial.socket_path))
            with self.assertRaises(self.Error) as error:
                await trial.call("act", lines=[CLICK])
            self.assertEqual(error.exception.reason, reason)
            self.assertFalse(error.exception.unverified)
            self.assertEqual(self.connect.await_count, attempt)

    async def test_rejected_before_effect(self):
        await self.exchange("offline", reason="offline", effects=0)
        await self.exchange("denied", reason="denied", effects=0)
        await self.exchange(None, token="fixture-old", reason="unauthorized", effects=0)

    async def test_lost_ack_does_not_press_twice(self):
        await self.exchange(None, reason="disconnected", uncertain=True)
        await self.exchange("drop-before-effect", reason="disconnected", uncertain=True, effects=0)

    async def test_close_during_pending_read(self):
        await self.exchange("shutdown", reason="disconnected", uncertain=True)

    async def test_only_the_exact_ack_counts(self):
        for lines in (
            ["click 10 21 (ok)"],
            ACK + ACK,
            [CLICK + " (error: no acknowledgement)"],  # v0.3.2
            [CLICK + " (sent, no acknowledgement: it may have run)"],  # 07f94626
            [CLICK + " (ok, simulated)"],
        ):
            with self.subTest(lines=lines):
                data = json.dumps({"value": lines}).encode() + b"\n"
                await self.exchange(data, reason="invalid_reply", uncertain=True)

    async def test_malformed_or_unfinished_ack(self):
        for data in (
            b"bad json\n",
            b'{"value":[],"offline":true}\n',
            b'{"value":null}\n',
            b'{"value":[],"value":["click 10 20 (ok)"]}\n',
            b'{"value":[]}\n',
        ):
            with self.subTest(data=data):
                await self.exchange(data, reason="invalid_reply", uncertain=True)
        await self.exchange(b'{"value":["click 10 20 (ok)"]}', reason="truncated", uncertain=True)
        await self.exchange(b"x" * 70000 + b"\n", reason="oversized", uncertain=True)

    async def test_stalled_after_send(self):
        await self.exchange("stall", reason="timeout", uncertain=True)

    async def test_deadline_starts_before_connect(self):
        async def stall(*args, **kwargs):
            await asyncio.Event().wait()

        self.connect.side_effect = stall
        trial = self.bridge(token=TOKEN, timeout=0.05)
        async with asyncio.timeout(2):
            with self.assertRaises(self.Error) as error:
                await trial.call("act", lines=[CLICK])
        self.assertEqual(error.exception.reason, "timeout")
        self.assertFalse(error.exception.unverified)
        self.assertEqual(self.connect.await_count, 1)

    async def test_disposable_only(self):
        for token in ("", "other"):
            with self.assertRaises(ValueError):
                self.Bridge(token=token)
        trial = self.bridge(token=TOKEN)
        self.assertTrue(trial.socket_path.parent.is_dir())
        with self.assertRaises(ValueError):
            await trial.call("observe")
        with self.assertRaises(ValueError):
            await trial.call("tasks", token="fixture-old")
        with self.assertRaises(ValueError):
            await trial.call("act", lines=[CLICK, CLICK])
        trial.socket_path.symlink_to("elsewhere")
        with self.assertRaises(self.Error) as error:
            await trial.call("tasks")
        self.assertEqual(error.exception.reason, "invalid_endpoint")
        await trial.close()
        self.assertFalse(trial.socket_path.parent.exists())
        with self.assertRaises(self.Error):
            await trial.call("tasks")
        self.connect.assert_not_awaited()
