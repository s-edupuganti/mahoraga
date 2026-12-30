# Stop between events trial

Can Stop act in the middle of a typed line or a drag, and can it say honestly whether every key and
button is up again? This private trial runs the unmodified Drive `Executor` of
[Freefall `07f94626`](https://github.com/s-edupuganti/freefall/tree/07f946267b24154658c5506bef07ae13e83a074e)
against an emulated Mac. It sends no desktop input, captures no screen and asks no model. Neither
Mahoraga nor an installed Freefall uses it.

## Run it

On macOS with the Swift command-line tools and a disposable copy of that commit:

```sh
python3 -I -B scripts/freefall-lab/interrupt-input/run.py /path/to/freefall-copy
```

It checks the source fingerprints, builds in a temporary folder and downloads nothing. The pinned
source needs Swift 6 and the macOS 15.4 SDK. With Swift 5.9 or the macOS 14 SDK, add `--old-swift`:
in the temporary copy only, it leaves out `UpdateInstall.swift`, removes `nonisolated(unsafe)` and
keeps the older branch of one app name lookup. None of these is input code.

`Fence.swift` ends the trial if anything asks the real Mac for its windows, pointer, focus, clipboard
or running apps, so a default of the pinned executor that was not replaced cannot go unnoticed.

## What it found

The pinned `ClientSession.halt` waits for the executor's queue, then calls `releaseAll`. So a
command that has started still posts all of its events after Stop is pressed. `releaseAll` ignores
an error while posting a release and names the key as released anyway.

`StopGate` is an `EventPoster`, the protocol the executor already posts through. It needs no
Freefall change. Times are from one run:

| Stop pressed             | Pinned                             | Gate                                    |
| ------------------------ | ---------------------------------- | --------------------------------------- |
| during a drag, event 4   | 7 more events, drops on the target | 2 more events, lets go where it started |
| after 3 of 20 segments   | types the other 17                 | types nothing more                      |
| acknowledged in the drag | after 108 ms                       | after 0.1 ms                            |
| a release that fails     | reported as released, carries on   | reported as unknown, stays paused       |

## How it behaves

- `requestStop()` never waits. At most the event being posted at that moment still goes out.
- `stop()` lets go of what this gate pressed, reads each key and button from a source other than
  the poster, and then acknowledges. After that it posts nothing, not even a release.
- Anything not read as up is `unknown`. The gate then stays paused. It never tries again by itself.
- `resume()` is for a person. It sends nothing. It refuses while anything may still be down or the
  stopped command has not returned. A Stop pressed while a resume is under way wins: the gate stays
  closed until someone resumes again. The same goes for a Stop pressed before the resume that
  `stop()` has not acknowledged yet: an older acknowledgement does not answer for it.
- A yes given after Stop starts nothing, even if a person has resumed in between.
- Keys that only another job pressed are neither released nor judged.
- If posting a release fails on an ordinary line, the gate stops by itself.

Without Stop the events, their order and the 100 ms typing pause are the same as without the gate.

## Not shown here

- **The reading on a real Mac.** `CGEventSource.keyState` and `buttonState` are the likely source.
  Whether they show Freefall's own events in time is untested. They may not show keys posted to
  one process (Background and Private Drive); those would then always be `unknown`. A key the
  person holds down also reads as down, so it can keep the gate paused.
- **Stop reaching the gate.** The trial calls the gate directly. It does not run `ClientSession`,
  Freefall's Python side or Mahoraga's Stop button.
- **Two jobs on one key.** A keyboard has one shift key. If two gates hold it, the first to stop
  lets go of it for both. Real use needs one owner for the keyboard and pointer at a time.
- **A release that is accepted but does not land.** On an ordinary line nothing notices, and the next
  lines still run. Only Stop reads the keys; it then reports that key as unknown and stays paused.
- **Undo.** Letting go where a drag began can still count as a click there. A click that is already
  down is completed. Text that was typed stays.
- **Accessibility actions and `open`.** They post no events, so the gate cannot interrupt them.

Production use still needs the chosen controller, device readiness and both owners' review.
