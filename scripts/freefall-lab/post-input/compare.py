"""Compare a fixed 350 ms wait with the adapter on three emulated traces."""

import asyncio
import json

from adapter import Batch, keep_completions, wait_after_input
from mac import BEFORE, FINAL, PARTIAL, Mac, shows

FIXED_S = 0.35  # what Mahoraga waits today
DEADLINE_S = 1.0
# When the final picture is captured after the last input ended. None: never.
TRACES = {"fast": 0.06, "delayed": 0.62, "timeout": None}


async def run_trace(name):
    """Seven clicks and a document change, then both waits on the same frames."""
    mac = Mac()
    ids = [f"click-{n}" for n in range(7)] + ["new-document"]
    batch = Batch(mac.session.id, ids)
    keep_completions(mac.session, batch)
    ring = mac.session.ring
    try:
        await mac.frame(BEFORE)
        before = ring.seq
        for cmd_id in ids:
            await mac.command(cmd_id)
        # An intermediate picture captured just before the last input ended, delivered late.
        mac.later(0.02, mac.frame(PARTIAL, captured=batch.completed_at - 0.001))
        if TRACES[name] is not None:
            mac.later(TRACES[name], mac.frame(FINAL))

        async def fixed():
            await asyncio.sleep(FIXED_S)
            frame = ring.newest()
            return {
                "waited_ms": round(FIXED_S * 1000),
                "newer_seq": frame.seq > before,
                "shows": "final" if shows(FINAL)(frame) else "intermediate",
            }

        adapter = wait_after_input(
            mac.session, batch, after_seq=before, timeout=DEADLINE_S, effect=shows(FINAL)
        )
        old, new = await asyncio.gather(fixed(), adapter)
        return {"trace": name, "commands": len(mac.received), "fixed": old, "adapter": new.report()}
    finally:
        await mac.close()


async def main():
    for row in await asyncio.gather(*map(run_trace, TRACES)):
        print(json.dumps(row))


if __name__ == "__main__":
    asyncio.run(main())
