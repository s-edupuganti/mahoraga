"""Wait for pixels captured after the last input of a batch ended. It never sends anything."""

import asyncio
import json
import math
from collections import Counter
from dataclasses import asdict, dataclass, field


def _time(value):
    number = isinstance(value, (int, float)) and not isinstance(value, bool)
    return float(value) if number and math.isfinite(value) else None


class Batch:
    """When each command of one batch ended, on the Mac's own clock.

    The time is the results envelope's `ts`. The inner `at` marks an earlier stage: a typed
    line's `at` can precede its last key.
    """

    def __init__(self, session_id, cmd_ids):
        self.session_id = session_id
        self._ended = dict.fromkeys(cmd_ids)
        self.problem = None

    def feed(self, envelope):
        """Note the results in one message from the Mac. Anything else is ignored."""
        if (
            not isinstance(envelope, dict)
            or envelope.get("type") != "computer.command.results"
            or envelope.get("session") != self.session_id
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

    post_input: bool = False  # the newest frame was captured after the input
    effect: str = "not-checked"  # or "verified", "not-seen"
    reason: str | None = None  # why it is not settled
    waited_ms: int = 0
    seq: int | None = None  # the frame judged last
    counts: dict = field(default_factory=dict)

    report = asdict


async def wait_after_input(session, batch, *, after_seq, timeout, effect=None, stop=None):
    """Wait until the newest frame was captured after `batch` ended.

    `effect(frame)` says whether the frame shows what the input was for. With it, the wait goes
    on past frames that do not. `after_seq` is the ring's `seq` from before the first input.
    `stop` is an asyncio.Event. Only the newest frame counts: an older match may already be
    replaced. Missing evidence is reported, never guessed from arrival time.
    """
    if batch.session_id != session.id:
        raise ValueError("the batch belongs to another session")
    ring = session.ring
    loop = asyncio.get_running_loop()
    started = loop.time()
    deadline = started + timeout
    result = Result(effect="not-checked" if effect is None else "not-seen")
    kinds = {}
    ended = batch.completed_at

    def proven(frame):
        if frame is None or frame.seq <= after_seq:
            return False
        captured = _time(frame.meta.get("captured"))
        # The session's own rule: held now, or captured before the last hold ended.
        if session.frame_hold(frame) is not None:
            kind = "held"
        elif captured is None:
            kind = "untimed"
        else:
            kind = "eligible" if captured > ended else "before"
        kinds[frame.seq] = kind
        return kind == "eligible"

    def unjudged(frame):
        # The ring calls this under its lock, so read its newest frame directly.
        return frame is ring._frames[-1] and proven(frame) and frame.seq != result.seq

    def stopped():
        return stop is not None and stop.is_set()

    async def next_frame():
        """The next frame to judge, or None at the deadline or on Stop."""
        found = ring.wait_for(unjudged, deadline - loop.time())
        if stop is None:
            return await found
        tasks = [asyncio.create_task(found), asyncio.create_task(stop.wait())]
        try:
            await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            return tasks[0].result() if tasks[0].done() else None
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

    frame, matched = None, False
    if ended is None:
        result.reason = batch.problem or "no-completion"
    while ended is not None and not matched and not stopped():
        frame = await next_frame()
        # The ring looks for a frame before it looks at the time, so it can hand over a late one.
        if frame is None or loop.time() >= deadline:
            result.reason = "deadline"
            break
        # Another frame, a hold or Stop may have come while the wait was cleaned up.
        if stopped() or frame is not ring.newest() or not proven(frame):
            continue
        result.seq = frame.seq
        matched = effect is None or bool(effect(frame))
    # No await from the judgement to the return, so the answer is still true when it is given.
    newest = ring.newest()
    result.post_input = ended is not None and proven(newest)
    if ended is not None and stopped():
        result.reason = "stopped"
    elif matched and loop.time() >= deadline:
        result.reason = "deadline"
    elif matched and not (result.post_input and frame is newest):
        result.reason = "superseded"
    elif matched and effect is not None:
        result.effect = "verified"
    result.waited_ms = round((loop.time() - started) * 1000)
    result.counts = dict(Counter(kinds.values()))
    return result
