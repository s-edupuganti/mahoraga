"""Negative wire cases. Nothing from a rejected reply may leave the trial."""

import json
import unittest

from status_trial import exchange


REQUEST = {"op": "status", "probe": "fixture-2"}
REPLY = {"value": {"probe": "fixture-2"}}
PAIR = {"request": REQUEST, "reply": REPLY}


class ProbeTests(unittest.IsolatedAsyncioTestCase):
    async def test_rejected_replies_are_never_returned(self):
        replies = [
            b'not-json\n',
            b'{"value":{"probe":"other","probe":"fixture-2"}}\n',
            b'{"value":{"probe":"fixture-2","jpeg":"private-image"}}\n',
            b'{"error":"private-error"}\n',
            b'{"value":{"probe":"changed"}}\n',
            b'{"value":{"probe":"fixture-2"}}',
            None,  # disconnect
            b"",  # no reply until timeout
        ]
        result = await exchange([PAIR] * len(replies), replies, timeout=0.25)
        self.assertEqual(result["counts"], {"status": len(replies), "act": 0, "capture": 0})
        self.assertEqual(
            [r["error"] for r in result["rows"]],
            ["invalid_reply"] * 5 + ["truncated", "disconnected", "timeout"],
        )
        for row in result["rows"]:
            self.assertEqual(set(row), {"ms", "requestBytes", "responseBytes", "error"})
        for forbidden in ("private", "jpeg", "token", "fixture", "probe", "changed"):
            self.assertNotIn(forbidden, json.dumps(result))

    async def test_integer_one_cannot_substitute_for_true(self):
        case = {"request": REQUEST, "reply": {"value": {"inputReady": True}}}
        result = await exchange([case], [b'{"value":{"inputReady":1}}\n'])
        self.assertEqual(result["rows"][0]["error"], "invalid_reply")

    async def test_result_identifies_received_envelope_not_the_arranged_case(self):
        stale = {"value": {"probe": "fixture-1"}}
        other = {"request": REQUEST, "reply": stale}
        first = json.dumps(stale).encode() + b"\n"
        second = json.dumps(REPLY).encode() + b"\n"
        result = await exchange([PAIR, other], [first, second])
        self.assertEqual([r["index"] for r in result["rows"]], [1, 0])
        expected = json.dumps({"op": "status", "token": "fixture-current", "probe": "fixture-2"})
        for row, wire in zip(result["rows"], [first, second]):
            self.assertEqual(row["requestBytes"], len(expected.encode()) + 1)
            self.assertEqual(row["responseBytes"], len(wire))
            self.assertGreaterEqual(row["ms"], 0)

    async def test_caller_context_cannot_be_sent(self):
        for extra in [{"token": "other"}, {"port": 8765}, {"op": "act"}, {"target": {}}]:
            with self.assertRaises(ValueError):
                await exchange([{"request": REQUEST | extra, "reply": REPLY}])
