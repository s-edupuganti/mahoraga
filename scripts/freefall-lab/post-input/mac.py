"""An emulated Mac for the real Freefall Session. No screen, input, network or model."""

import asyncio
import json
from io import BytesIO
from tempfile import TemporaryDirectory

import pinned

pinned.load()

from freefall.config import Config  # noqa: E402
from freefall.server.session import HEADER, Session  # noqa: E402
from PIL import Image  # noqa: E402

# What the emulated screen shows. The lab compares colours, never real pixels.
BEFORE, PARTIAL, FINAL, SPINNER = (0, 0, 0), (200, 0, 0), (0, 200, 0), (0, 0, 200)


def jpeg(color):
    out = BytesIO()
    Image.new("RGB", (64, 48), color).save(out, "JPEG")
    return out.getvalue()


def shows(color):
    """An effect check: is the frame this colour?"""

    def check(frame):
        with Image.open(BytesIO(frame.jpeg)) as image:
            pixel = image.convert("RGB").getpixel((32, 24))
        return all(abs(a - b) < 12 for a, b in zip(pixel, color))

    return check


class Mac:
    """Answers each command and sends frames, stamped on a clock of its own."""

    def __init__(self, *, clock_offset=5000.0, run_s=0.01, answer=None):
        self.data = TemporaryDirectory(prefix="ff-trial-")  # never the person's own ~/.freefall
        self.session = Session(Config(data_dir=self.data.name), ws=self)
        self.offset = clock_offset
        self.run_s = run_s
        self.answer = answer  # may change or drop (None) a results envelope
        self.received = []
        self.seq = 0
        self.jobs = []

    def now(self):
        return asyncio.get_running_loop().time() + self.offset

    async def send(self, message):
        """The session's socket: what the brain sends to the Mac."""
        event = json.loads(message)
        if event["type"] == "computer.commands":
            for command in event["data"]["cmds"]:
                self.received.append(command["cmd_id"])
                self.later(0, self.run(command["cmd_id"]))

    def later(self, delay, work):
        async def job():
            await asyncio.sleep(delay)
            await work

        self.jobs.append(asyncio.create_task(job()))

    async def run(self, cmd_id):
        # As ClientSession.finish: `at` is an earlier stage, the envelope's ts is the end.
        at = self.now()
        await asyncio.sleep(self.run_s)
        envelope = {
            "type": "computer.command.results",
            "session": self.session.id,
            "ts": self.now(),
            "data": {"results": [{"cmd_id": cmd_id, "ok": True, "at": at}]},
        }
        if self.answer is not None:
            envelope = self.answer(envelope)
        if envelope is not None:
            await self.session.receive(json.dumps(envelope))

    async def frame(self, color, *, captured=None, meta_delay=0.0, timed=True):
        """Send a JPEG, then its metadata, as the Mac client does."""
        captured = self.now() if captured is None else captured
        self.seq += 1
        seq = self.seq
        await self.session.receive(HEADER.pack(1, self.now(), seq) + jpeg(color))
        await asyncio.sleep(meta_delay)
        data = {"seq": seq, "display": 7, **({"captured": captured} if timed else {})}
        await self.session.receive(json.dumps({"type": "media.frame.meta", "data": data}))

    async def command(self, cmd_id, timeout=1.0):
        """Send one command through the session's own request and wait for its result."""
        self.session.cmd_id = cmd_id
        return await self.session.request(
            cmd_id, "computer.commands", timeout, cmds=[{"cmd_id": cmd_id}]
        )

    async def close(self):
        for job in self.jobs:
            job.cancel()
        await asyncio.gather(*self.jobs, return_exceptions=True)
        await self.session.close()
        self.data.cleanup()
