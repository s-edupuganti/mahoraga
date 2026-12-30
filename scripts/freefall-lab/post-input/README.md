# Post-input frame trial

Can a controller tell a picture taken after the last input from one that only arrived after it?
This private trial wraps the real `Session` and `FrameRing` of
[Freefall `07f94626`](https://github.com/s-edupuganti/freefall/tree/07f946267b24154658c5506bef07ae13e83a074e)
with an emulated Mac. It sends no desktop input, captures no screen and asks no model. Neither
Mahoraga nor an installed Freefall uses it.

## Run it

Use a disposable copy of that commit and a Python 3.11+ that has its pinned dependencies, such as
the copy's own virtual environment. The trial refuses to run if `ring.py` or `session.py` differ
from the pinned commit. It installs and downloads nothing.

```sh
export FREEFALL_SRC=/path/to/freefall-copy
python3 -I -B -m unittest discover -v -s scripts/freefall-lab/post-input
python3 -B scripts/freefall-lab/post-input/compare.py
```

## What it found

The Mac sends each result with two times on its own clock. The result's `at` can precede the end
of the command. The envelope's `ts` is taken when the command has ended, and `Session.receive`
drops it. The pinned ring compares a frame's `captured` with `at`, so it accepts a picture taken
halfway through a command. If a frame's metadata is late, it can also fall back to arrival time.

The adapter keeps `ts` for every command of a batch. A frame counts only if its `captured` is
later than the last of those times and its number is newer than before the batch. Swift and the
wire protocol stay as they are.

Only the newest frame counts. An older match may already be replaced, so a newer frame without a
capture time makes the answer uncertain until a proven one arrives. The session's own
`frame_hold` decides whether a frame is held, or dates from before the last hold ended.

The frame that passed the check must still be the newest one when the answer is given. The adapter
judges it after its own clean-up and gives the answer without yielding in between. A frame that
is replaced or held before then is not judged. If Stop was pressed, or the deadline passed before
the answer was ready, the effect is never `verified`. The ring can hand over a frame that arrived
too late when the event loop was busy, so the adapter checks the time itself.

`compare.py` sends seven clicks and a document change. One picture from before the last input
ended is delivered late. Times are from one run:

| Final picture | Fixed 350 ms wait         | Adapter, 1 s deadline   |
| ------------- | ------------------------- | ----------------------- |
| after 60 ms   | final                     | verified after 61 ms    |
| after 620 ms  | intermediate, as if final | verified after 621 ms   |
| never         | intermediate, as if final | uncertain after 1001 ms |

## Reading a result

- `post_input`: the newest frame was captured after the batch ended. This alone says nothing about
  the effect: an unrelated animation or an unchanged screen gives one too.
- `effect`: `verified` only if the caller's own check passed on such a frame. Otherwise `not-seen`,
  or `not-checked` without a check.
- `reason`: why it is not settled. `deadline`, `stopped`, `superseded` (the frame stopped
  counting while it was judged), `no-completion`, `bad-completion` or `refused`. The last three
  return at once, since no later frame can fill in a missing time.
- `counts`: the frames looked at while they were the newest, as `before`, `untimed`, `held` or `eligible`.

It returns timing and counts only, and never sends or repeats a command.

## Not shown here

These are synthetic frames and times. The trial does not measure a real Mac, wake from sleep
(#181) or whether an app has finished drawing. Production use still needs the chosen controller,
readiness, Stop and both owners' review.
