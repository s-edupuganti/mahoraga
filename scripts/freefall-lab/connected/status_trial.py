"""Private transport worker for readiness/probe.mjs. Never print socket payloads."""

import asyncio
import json
import sys
from time import monotonic_ns

from bridge import TrialBridge, TrialError

TOKEN = "fixture-current"
REQUEST = {"op": "status", "probe": "fixture-2"}


async def exchange(pairs, replies=None, *, timeout=1.0):
    if any(p["request"] != REQUEST or set(p) != {"request", "reply"} for p in pairs):
        raise ValueError("expected only the proposed status request and fixture reply")
    trial = TrialBridge(token=TOKEN, timeout=timeout, status_replies=[p["reply"] for p in pairs])
    counts = {"status": 0, "act": 0, "capture": 0}
    rows = []

    async def controller(reader, writer):
        try:
            raw = await reader.readline()
            received = json.loads(raw)
            op = received.get("op")
            counts["capture" if op == "observe" else op] += 1
            if received != REQUEST | {"token": TOKEN}:
                raise ValueError("unexpected wire request")
            i = counts["status"] - 1
            row = rows[i]
            row["requestBytes"] = len(raw)
            if replies is not None:
                data = replies[i]
            else:
                value = pairs[i]["reply"]
                data = None if value is None else json.dumps(value).encode() + b"\n"
            if data is not None:
                writer.write(data)
                await writer.drain()
                row["responseBytes"] = len(data)
                if not data:
                    await reader.read()
        finally:
            writer.close()
            await writer.wait_closed()

    try:
        async with asyncio.TaskGroup() as peers:
            def accept(reader, writer):
                peers.create_task(controller(reader, writer))

            async with await asyncio.start_unix_server(accept, trial.socket_path):
                for pair in pairs:
                    row = {"requestBytes": 0, "responseBytes": 0}
                    rows.append(row)
                    start = monotonic_ns()
                    try:
                        row["index"] = await trial.call(**pair["request"])
                    except TrialError as error:
                        row["error"] = error.reason
                    row["ms"] = (monotonic_ns() - start) / 1_000_000
    finally:
        await trial.close()
    return {"counts": counts, "rows": rows}


if __name__ == "__main__":
    try:
        print(json.dumps(asyncio.run(exchange(json.load(sys.stdin)))))
    except Exception:
        sys.exit("offline status trial failed")
