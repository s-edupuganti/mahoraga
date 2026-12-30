"""Wait for pixels captured after the last input of a batch ended. It never sends anything."""

import asyncio
import json
import math
from collections import Counter
from dataclasses import asdict, dataclass, field

EVERY = 1000  # more frames than the ring keeps


def _time(value):
    number = isinstance(value, (int, float)) and not isinstance(value, bool)
    return float(value) if number and math.isfinite(value) else None


class Batch:
    """When each command of one batch ended, on the Mac's own clock.

    The time is the results envelope's `ts`. The inner `at` marks an earlier stage: a typed
    line's `at` can precede its last key.
    """

    def __init__(self, session_id, cmd_ids):
        self._session_id = session_id
        self._ended = dict.fromkeys(cmd_ids)
        self.problem = None

    def feed(self, envelope):
        """Note the results in one message from the Mac. Anything else is ignored."""
        if (
            not isinstance(envelope, dict)
            or envelope.get("type") != "computer.command.results"
            or envelope.get("session") != self._session_id
        ):
            return
        data = envelope.get("data")
        results = data.get("results") if isinstance(data, dict) else None
        for result in results if isinstance(results, list) else ():
            cmd_id = result.get("cmd_id") if isinstance(result, dict) else None
            if not isinstance(cmd_id, str) or cmd_id not in self._ended:
                continue
            ended, at = _time(envelope.get("ts")), _time(result.get("at"))
            if result.get("ok") is not True:
                self.problem = self.problem or "refused"
            elif ended is None or at is None or at > ended:
                self.problem = self.problem or "bad-completion"
            else:
                self._ended[cmd_id] = max(ended, self._ended[cmd_id] or ended)

    @property
    def completed_at(self):
        """When the whole batch had ended, or None unless every command said so."""
        times = list(self._ended.values())
        return None if self.problem or not times or None in times else max(times)


def keep_completions(session, batch):
    """Show `batch` each message before the session, which drops the envelope's time."""
    receive = session.receive

    async def overlay(message):
        if isinstance(message, str):
            batch.feed(json.loads(message))
        await receive(message)

    session.receive = overlay


@dataclass
class Result:
    """Timing and counts only. A post-input frame alone does not prove the effect."""

    post_input: bool = False
    effect: str = "not-checked"  # or "verified", "not-seen"
    reason: str | None = None  # why it is not settled
    waited_ms: int = 0
    seq: int | None = None  # the frame judged last
    counts: dict = field(default_factory=dict)

    report = asdict


async def wait_after_input(ring, batch, *, after_seq, timeout, effect=None, stop=None):
    """Wait for the newest frame captured after `batch` ended.

    `effect(frame)` says whether the frame shows what the input was for. With it, the wait goes
    on past frames that do not. `after_seq` is the ring's `seq` from before the first input.
    `stop` is an asyncio.Event. Missing evidence is reported, never guessed from arrival time.
    """
    loop = asyncio.get_running_loop()
    started = loop.time()
    result = Result(effect="not-checked" if effect is None else "not-seen")
    kinds = {}
    judged = after_seq
    ended = batch.completed_at

    def eligible(frame):
        if frame.seq <= after_seq:
            return False
        captured = _time(frame.meta.get("captured"))
        if frame.meta.get("hold_generation") == -1:
            kind = "held"
        elif captured is None:
            kind = "untimed"
        else:
            kind = "eligible" if captured > ended else "before"
        kinds[frame.seq] = kind
        return kind == "eligible" and frame.seq > judged

    async def look():
        nonlocal judged
        while True:
            left = started + timeout - loop.time()
            if await ring.wait_for(eligible, left) is None:
                return "deadline"
            # A burst can hold several: judge the newest, so a passing picture is not the answer.
            frames = [frame for frame in ring.latest(EVERY) if eligible(frame)]
            if not frames:
                continue
            judged = result.seq = frames[-1].seq
            result.post_input = True
            if effect is None:
                return None
            if effect(frames[-1]):
                result.effect = "verified"
                return None

    if ended is None:
        result.reason = batch.problem or "no-completion"
    elif stop is None:
        result.reason = await look()
    elif stop.is_set():
        result.reason = "stopped"
    else:
        tasks = [asyncio.create_task(look()), asyncio.create_task(stop.wait())]
        try:
            await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            result.reason = "stopped" if stop.is_set() else tasks[0].result()
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
    result.waited_ms = round((loop.time() - started) * 1000)
    result.counts = dict(Counter(kinds.values()))
    return result
