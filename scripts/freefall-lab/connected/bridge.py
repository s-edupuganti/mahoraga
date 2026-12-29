"""A connected-only Freefall bridge for disposable lab controllers. Python 3.11+."""

import asyncio
import json
from pathlib import Path
from tempfile import TemporaryDirectory

CLICK = "click 10 20"


class TrialError(ValueError):
    def __init__(self, reason, *, unverified=False):
        self.reason = reason
        self.unverified = unverified
        super().__init__(f"unverified: {reason}" if unverified else reason)


class TrialBridge:
    def __init__(self, *, token, timeout=1.0, status_replies=()):
        if token not in ("fixture-current", "fixture-old") or not 0 < timeout <= 5:
            raise ValueError("expected a fixture token and a bounded timeout")
        # Only a known synthetic reply can cross back to the JS caller, by table index.
        # Compare JSON encodings because Python considers True equal to 1.
        self._status = {
            json.dumps(reply, sort_keys=True): i
            for i, reply in enumerate(status_replies)
            if reply is not None
        }
        self._token = token
        self._timeout = timeout
        self._lab = TemporaryDirectory(prefix="ff-trial-")
        self._writers = set()
        self._closed = False

    @property
    def socket_path(self):
        return Path(self._lab.name) / "controller.sock"

    async def close(self):
        self._closed = True
        for writer in self._writers:
            writer.transport.abort()
        self._lab.cleanup()

    async def call(self, op, **args):
        if self._closed:
            raise TrialError("closed")
        if (op, args) not in (
            ("tasks", {}), ("act", {"lines": [CLICK]}), ("status", {"probe": "fixture-2"})
        ):
            raise TrialError("unsupported")
        if self.socket_path.is_symlink():
            raise TrialError("invalid_endpoint")
        request = json.dumps(dict(op=op, token=self._token, **args)).encode() + b"\n"

        # A write can reach the peer even when drain fails. Never reconnect or replay.
        uncertain = False
        try:
            async with asyncio.timeout(self._timeout):
                reader, writer = await asyncio.open_unix_connection(
                    self.socket_path, limit=64 * 1024
                )
                self._writers.add(writer)
                try:
                    if self._closed:
                        raise TrialError("closed")
                    uncertain = op == "act"
                    writer.write(request)
                    await writer.drain()
                    raw = await reader.readuntil(b"\n")
                finally:
                    self._writers.discard(writer)
                    writer.transport.abort()
                    await writer.wait_closed()
        except FileNotFoundError:
            raise TrialError("missing", unverified=uncertain) from None
        except ConnectionRefusedError:
            raise TrialError("refused", unverified=uncertain) from None
        except TimeoutError:
            raise TrialError("timeout", unverified=uncertain) from None
        except asyncio.IncompleteReadError as exc:
            reason = "truncated" if exc.partial else "disconnected"
            raise TrialError(reason, unverified=uncertain) from None
        except asyncio.LimitOverrunError:
            raise TrialError("oversized", unverified=uncertain) from None
        except OSError:
            raise TrialError("disconnected", unverified=uncertain) from None

        return _response(raw, op, self._status)


def _unique_fields(pairs):
    # A second "value" must never hide a conflicting reply.
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate field")
    return result


def _response(raw, op, status):
    invalid = TrialError("invalid_reply", unverified=op == "act")
    try:
        reply = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_fields)
    except (ValueError, RecursionError):
        raise invalid from None
    if not isinstance(reply, dict) or len(reply) != 1:
        raise invalid
    if op == "status":
        index = status.get(json.dumps(reply, sort_keys=True))
        if index is None:
            raise invalid
        return index
    if reply.get("offline") is True:
        raise TrialError("offline")
    if reply.get("error") == "unauthorized":
        raise TrialError("unauthorized")
    if "error" in reply:
        raise TrialError("controller_error", unverified=op == "act")

    value = reply.get("value")
    if not isinstance(value, list):
        raise invalid
    if op == "tasks" and all(isinstance(row, dict) for row in value):
        return value
    if op == "act" and len(value) == 1 and isinstance(value[0], str):
        line = value[0]
        if line == CLICK + " (ok)":
            return value
        if line.startswith((CLICK + " (denied:", CLICK + " (refused:")) and line.endswith(")"):
            raise TrialError("denied")
    raise invalid
