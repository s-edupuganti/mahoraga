"""Real FrameRing and Session at the pinned commit, with an emulated Mac."""

import asyncio
import math
import shutil
import tempfile
import time
import unittest
from pathlib import Path

import mac as emulated
import pinned
from adapter import Batch, keep_completions, wait_after_input
from compare import TRACES, run_trace
from mac import BEFORE, FINAL, PARTIAL, SPINNER, Mac, shows

SEVEN = [f"cmd-{n}" for n in range(7)]


class PostInputTests(unittest.IsolatedAsyncioTestCase):
    async def start(self, ids=("only",), **options):
        mac = Mac(**options)
        self.addAsyncCleanup(mac.close)
        batch = Batch(mac.session.id, ids)
        keep_completions(mac.session, batch)
        await mac.frame(BEFORE)
        self.before = mac.session.ring.seq
        return mac, batch

    async def send(self, mac, ids=("only",), timeout=1.0):
        for cmd_id in ids:
            await mac.command(cmd_id, timeout)

    async def wait(self, mac, batch, timeout=0.3, **options):
        result = await wait_after_input(
            mac.session, batch, after_seq=self.before, timeout=timeout, **options
        )
        self.assertEqual(len(mac.received), len(set(mac.received)), "a command was sent twice")
        self.assertFalse(mac.session.ring._waiters, "a reader was left behind")
        return result

    async def test_seven_clicks_and_document_change_reject_earlier_pixels(self):
        ids = [*SEVEN, "new-document"]
        mac, batch = await self.start(ids)
        await self.send(mac, ids[:-1])
        between = mac.now()
        await self.send(mac, ids[-1:])
        # Pixels from between two inputs arrive after the last acknowledgement.
        await mac.frame(PARTIAL, captured=between)
        mac.later(0.1, mac.frame(FINAL))
        result = await self.wait(mac, batch, effect=shows(FINAL))
        self.assertEqual((result.post_input, result.effect, result.seq), (True, "verified", 3))
        self.assertEqual(result.counts, {"before": 1, "eligible": 1})
        self.assertEqual(mac.received, ids)

    async def test_uses_completion_and_not_the_earlier_stage(self):
        # A frame of half-typed text, captured after `at` and before the command ended.
        mac, batch = await self.start(run_s=0.08)
        mac.later(0.04, mac.frame(PARTIAL))
        reply = await mac.command("only")
        stock = await mac.session.ring.wait_change_after(
            mac.session.clock.now(), 0.05, client_t=reply["at"]
        )
        self.assertTrue(shows(PARTIAL)(stock), "the pinned ring accepts it on `at`")
        result = await self.wait(mac, batch, timeout=0.1)
        self.assertEqual((result.post_input, result.reason), (False, "deadline"))
        self.assertEqual(result.counts, {"before": 1})

    async def test_late_metadata_is_waited_for(self):
        mac, batch = await self.start()
        await self.send(mac)
        # Longer than the ring's own 50 ms grace, after which it trusts arrival time.
        mac.later(0, mac.frame(PARTIAL, captured=batch.completed_at - 0.001, meta_delay=0.12))
        result = await self.wait(mac, batch, timeout=0.25)
        self.assertEqual((result.post_input, result.counts), (False, {"before": 1}))
        mac.later(0, mac.frame(FINAL, meta_delay=0.12))
        result = await self.wait(mac, batch, effect=shows(FINAL))
        self.assertEqual(result.effect, "verified")
        self.assertGreaterEqual(result.waited_ms, 110)

    async def test_clock_offsets_do_not_matter(self):
        for offset in (-50000.0, 0.0, 90000.0):
            with self.subTest(offset=offset):
                mac, batch = await self.start(clock_offset=offset)
                await self.send(mac)
                await mac.frame(PARTIAL, captured=batch.completed_at)  # a tie is not after
                mac.later(0.03, mac.frame(FINAL))
                result = await self.wait(mac, batch, effect=shows(FINAL))
                self.assertEqual((result.effect, result.seq), ("verified", 3))

    async def test_animation_is_a_new_frame_but_not_the_effect(self):
        mac, batch = await self.start()
        await self.send(mac)
        for n in range(12):  # more than the ring keeps
            mac.later(0.01 * n, mac.frame(SPINNER))
        result = await self.wait(mac, batch, timeout=0.2, effect=shows(FINAL))
        self.assertEqual((result.post_input, result.effect), (True, "not-seen"))
        self.assertEqual(result.reason, "deadline")
        mac.later(0, mac.frame(FINAL))
        self.assertEqual((await self.wait(mac, batch, effect=shows(FINAL))).effect, "verified")

    async def test_a_picture_already_replaced_is_not_the_answer(self):
        mac, batch = await self.start()
        await self.send(mac)
        await mac.frame(FINAL)
        await mac.frame(PARTIAL)
        result = await self.wait(mac, batch, timeout=0.05, effect=shows(FINAL))
        self.assertEqual((result.effect, result.seq), ("not-seen", 3))
        self.assertEqual(result.counts, {"eligible": 1})

    async def test_static_screen_counts_as_new_pixels_only(self):
        mac, batch = await self.start()
        await self.send(mac)
        mac.later(0.02, mac.frame(BEFORE))  # an unchanged heartbeat
        result = await self.wait(mac, batch)
        self.assertFalse(mac.session.ring.newest().changed)
        self.assertEqual((result.post_input, result.effect), (True, "not-checked"))
        result = await self.wait(mac, batch, timeout=0.05, effect=shows(FINAL))
        self.assertEqual((result.post_input, result.effect), (True, "not-seen"))

    async def test_held_or_silent_stream_is_uncertain(self):
        mac, batch = await self.start()
        await self.send(mac)
        result = await self.wait(mac, batch, timeout=0.05)
        self.assertEqual((result.post_input, result.counts), (False, {}))
        mac.session.note_frames_held("fixture")
        mac.later(0, mac.frame(FINAL))
        result = await self.wait(mac, batch, timeout=0.05, effect=shows(FINAL))
        self.assertEqual((result.post_input, result.counts), (False, {"held": 1}))

    async def test_a_hold_after_the_match_makes_it_uncertain(self):
        for name, notes in {"held": ("fixture",), "resumed": ("fixture", None)}.items():
            with self.subTest(name):
                mac, batch = await self.start()
                await self.send(mac)
                await mac.frame(FINAL)
                for note in notes:
                    mac.session.note_frames_held(note)
                self.assertIsNotNone(mac.session.frame_hold(mac.session.ring.newest()))
                result = await self.wait(mac, batch, timeout=0.05, effect=shows(FINAL))
                self.assertEqual((result.post_input, result.effect), (False, "not-seen"))
                self.assertEqual((result.reason, result.counts), ("deadline", {"held": 1}))
                # Only a new frame, after the hold ended, settles it.
                mac.session.note_frames_held(None)
                mac.later(0.03, mac.frame(FINAL))
                result = await self.wait(mac, batch, effect=shows(FINAL))
                self.assertEqual((result.effect, result.seq), ("verified", 3))

    async def test_an_unproven_newest_frame_hides_an_older_match(self):
        mac, batch = await self.start()
        await self.send(mac)
        await mac.frame(FINAL)
        await mac.frame(PARTIAL, timed=False)
        result = await self.wait(mac, batch, timeout=0.05, effect=shows(FINAL))
        self.assertEqual((result.post_input, result.effect), (False, "not-seen"))
        self.assertEqual(result.counts, {"untimed": 1})
        mac.later(0.03, mac.frame(FINAL))
        result = await self.wait(mac, batch, effect=shows(FINAL))
        self.assertEqual((result.effect, result.seq), ("verified", 4))

    async def test_a_hold_while_judging_is_not_verified(self):
        mac, batch = await self.start()
        await self.send(mac)
        await mac.frame(FINAL)

        def hold_and_match(frame):
            mac.session.note_frames_held("fixture")
            return shows(FINAL)(frame)

        result = await self.wait(mac, batch, effect=hold_and_match)
        self.assertEqual((result.post_input, result.effect), (False, "not-seen"))
        self.assertEqual(result.reason, "superseded")

    async def test_a_verified_effect_is_still_the_newest_frame(self):
        mac, batch = await self.start()
        await self.send(mac)
        await mac.frame(FINAL)

        def replace_and_match(frame):
            mac.later(0, mac.frame(PARTIAL))  # queued while the match is judged
            return shows(FINAL)(frame)

        result = await self.wait(mac, batch, effect=replace_and_match, stop=asyncio.Event())
        # Nothing ran between the judgement and this line, so the answer still holds.
        self.assertEqual((result.effect, result.seq), ("verified", 2))
        self.assertEqual(mac.session.ring.newest().seq, 2)

    async def test_a_frame_replaced_before_it_is_judged_is_not_the_answer(self):
        for name in ("replaced", "held"):
            with self.subTest(name):
                mac, batch = await self.start()
                await self.send(mac)
                await mac.frame(FINAL)
                ring, found = mac.session.ring, []
                wait_for = ring.wait_for

                async def change_once_found(*args):
                    frame = await wait_for(*args)
                    if not found:
                        found.append(frame.seq)
                        if name == "held":
                            mac.session.note_frames_held("fixture")
                        else:
                            await mac.frame(PARTIAL)
                    return frame

                ring.wait_for = change_once_found
                result = await self.wait(
                    mac, batch, timeout=0.05, effect=shows(FINAL), stop=asyncio.Event()
                )
                self.assertEqual(found, [2])
                self.assertEqual((result.effect, result.reason), ("not-seen", "deadline"))
                self.assertEqual(result.post_input, name == "replaced")
                mac.session.note_frames_held(None)
                mac.later(0.03, mac.frame(FINAL))
                result = await self.wait(mac, batch, effect=shows(FINAL), stop=asyncio.Event())
                self.assertEqual((result.effect, result.seq), ("verified", mac.seq))

    async def test_stop_while_judging_wins_over_a_match(self):
        mac, batch = await self.start()
        await self.send(mac)
        await mac.frame(FINAL)
        stop = asyncio.Event()

        def stop_and_match(frame):
            stop.set()
            return shows(FINAL)(frame)

        result = await self.wait(mac, batch, effect=stop_and_match, stop=stop)
        self.assertEqual((result.effect, result.reason), ("not-seen", "stopped"))

    async def test_a_frame_from_after_the_deadline_is_not_the_answer(self):
        # A busy loop delays the timeout, so the ring finds a frame that came too late.
        for stop in (None, asyncio.Event()):
            with self.subTest(stop=stop):
                mac, batch = await self.start()
                await self.send(mac)

                async def stall():
                    time.sleep(0.05)
                    await mac.frame(FINAL)

                mac.later(0.005, stall())
                result = await self.wait(
                    mac, batch, timeout=0.02, effect=shows(FINAL), stop=stop
                )
                self.assertEqual(mac.session.ring.newest().seq, 2, "the late frame arrived")
                self.assertEqual((result.effect, result.reason), ("not-seen", "deadline"))
                self.assertIsNone(result.seq, "a late frame was judged")

    async def test_a_judgement_that_ends_too_late_is_not_verified(self):
        mac, batch = await self.start()
        await self.send(mac)
        await mac.frame(FINAL)
        stop = asyncio.Event()

        def judge(frame, then=lambda: None):
            time.sleep(0.03)
            then()
            return shows(FINAL)(frame)

        result = await self.wait(mac, batch, timeout=0.02, effect=judge, stop=stop)
        self.assertEqual((result.effect, result.reason), ("not-seen", "deadline"))
        result = await self.wait(
            mac, batch, timeout=0.02, effect=lambda f: judge(f, stop.set), stop=stop
        )
        self.assertEqual((result.effect, result.reason), ("not-seen", "stopped"))

    async def test_frames_that_keep_being_replaced_do_not_outlast_the_deadline(self):
        mac, batch = await self.start()
        await self.send(mac)
        await mac.frame(FINAL)
        ring, wait_for = mac.session.ring, mac.session.ring.wait_for
        end = asyncio.get_running_loop().time() + 0.3  # so a broken wait still ends

        async def replace_each(*args):
            frame = await wait_for(*args)
            if frame and asyncio.get_running_loop().time() < end:
                await asyncio.sleep(0.005)
                await mac.frame(FINAL)
            return frame

        ring.wait_for = replace_each
        result = await self.wait(
            mac, batch, timeout=0.05, effect=shows(FINAL), stop=asyncio.Event()
        )
        self.assertEqual((result.effect, result.reason), ("not-seen", "deadline"))
        self.assertLess(result.waited_ms, 150)

    async def test_another_session_is_refused(self):
        mac, _ = await self.start()
        other, batch = await self.start()
        with self.assertRaisesRegex(ValueError, "another session"):
            await self.wait(mac, batch)

    async def test_arrival_time_is_never_proof(self):
        mac, batch = await self.start()
        await self.send(mac)
        mac.later(0, mac.frame(FINAL, timed=False))
        result = await self.wait(mac, batch, timeout=0.1, effect=shows(FINAL))
        self.assertEqual((result.post_input, result.counts), (False, {"untimed": 1}))

    async def test_missing_or_bad_completion_is_uncertain_without_waiting(self):
        def change(**fields):
            return lambda envelope: {**envelope, **fields}

        def results(**fields):
            return lambda e: {**e, "data": {"results": [{**e["data"]["results"][0], **fields}]}}

        cases = {
            "lost": (lambda _: None, "no-completion"),
            "another session": (change(session="s_other"), "no-completion"),
            "no time": (change(ts=None), "bad-completion"),
            "not finite": (change(ts=math.nan), "bad-completion"),
            "true is not a time": (change(ts=True), "bad-completion"),
            "ended before it began": (change(ts=1.0), "bad-completion"),
            "refused": (results(ok=False, error="stale_target"), "refused"),
        }
        for name, (answer, reason) in cases.items():
            with self.subTest(name):
                mac, batch = await self.start(answer=answer)
                await self.send(mac, timeout=0.05)
                await mac.frame(FINAL)
                result = await self.wait(mac, batch, timeout=5, effect=shows(FINAL))
                self.assertEqual((result.post_input, result.reason), (False, reason))
                self.assertLess(result.waited_ms, 50)
                self.assertEqual(mac.received, ["only"])

    async def test_one_lost_result_in_a_batch_is_uncertain(self):
        def lose_third(envelope):
            lost = envelope["data"]["results"][0]["cmd_id"] == SEVEN[2]
            return None if lost else envelope

        mac, batch = await self.start(SEVEN, answer=lose_third)
        await self.send(mac, SEVEN, timeout=0.05)
        await mac.frame(FINAL)
        result = await self.wait(mac, batch)
        self.assertEqual((result.post_input, result.reason), (False, "no-completion"))
        self.assertEqual(mac.received, SEVEN)

    async def test_stop_ends_the_wait(self):
        mac, batch = await self.start()
        await self.send(mac)
        stop = asyncio.Event()
        asyncio.get_running_loop().call_later(0.03, stop.set)
        result = await self.wait(mac, batch, timeout=5, stop=stop)
        self.assertEqual((result.post_input, result.reason), (False, "stopped"))
        self.assertLess(result.waited_ms, 300)
        await mac.frame(FINAL)  # already there, but Stop still wins
        result = await self.wait(mac, batch, stop=stop, effect=shows(FINAL))
        self.assertEqual((result.effect, result.reason), ("not-seen", "stopped"))

    async def test_task_cancellation_leaves_no_reader(self):
        mac, batch = await self.start()
        await self.send(mac)
        task = asyncio.create_task(self.wait(mac, batch, timeout=5, stop=asyncio.Event()))
        await asyncio.sleep(0.02)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        await asyncio.sleep(0)
        self.assertFalse(mac.session.ring._waiters)

    async def test_result_holds_no_pixels(self):
        mac, batch = await self.start()
        await self.send(mac)
        await mac.frame(FINAL)
        result = await self.wait(mac, batch)
        self.assertEqual(
            set(result.report()), {"post_input", "effect", "reason", "waited_ms", "seq", "counts"}
        )

    async def test_fixed_wait_against_adapter(self):
        rows = {name: await run_trace(name) for name in TRACES}
        self.assertEqual({n: r["fixed"]["shows"] for n, r in rows.items()},
                         {"fast": "final", "delayed": "intermediate", "timeout": "intermediate"})
        self.assertEqual({n: r["adapter"]["effect"] for n, r in rows.items()},
                         {"fast": "verified", "delayed": "verified", "timeout": "not-seen"})
        self.assertLess(rows["fast"]["adapter"]["waited_ms"], 300)
        self.assertEqual({r["commands"] for r in rows.values()}, {8})


class PinTests(unittest.TestCase):
    def test_refuses_a_changed_or_missing_file(self):
        source = Path(emulated.Session.receive.__code__.co_filename).parents[1]
        with tempfile.TemporaryDirectory() as root:
            with self.assertRaisesRegex(SystemExit, "has no"):
                pinned.check(root)
            for name in pinned.FILES:
                path = Path(root) / "src" / "freefall" / name
                path.parent.mkdir(parents=True)
                shutil.copy(source / name, path)
            pinned.check(root)
            path.write_text(path.read_text() + "\n")
            with self.assertRaisesRegex(SystemExit, "is not the one"):
                pinned.check(root)


if __name__ == "__main__":
    unittest.main()
