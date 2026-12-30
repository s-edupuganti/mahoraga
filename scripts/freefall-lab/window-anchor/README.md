# Keep the typing window across a focus check

Use macOS, Swift command-line tools and local sources. The default stays on the
[Mahoraga fork `07f94626`](https://github.com/s-edupuganti/freefall/tree/07f946267b24154658c5506bef07ae13e83a074e).
Select [official Freefall 0.4.0 `e2644207`](https://github.com/walidboulanouar/freefall/tree/e2644207)
explicitly. Each command runs independently.

```sh
python3 -I -B scripts/freefall-lab/window-anchor/run.py /path/to/freefall
python3 -I -B scripts/freefall-lab/window-anchor/run.py --revision e2644207 /path/to/official
python3 -I -B scripts/freefall-lab/window-anchor/check_pins.py /path/to/freefall /path/to/official
```

The last command checks both wrong pins and both mixed trees without compiling anything.
Before a build, the runner checks the relative paths and bytes of all Swift files in
`FreefallCore` and `FreefallClient` against the selected SHA-256 pair. It builds only the
verified copies in a temporary home. It does not verify an installed app or the rest of a checkout.

The same private patch type-checks against each client's original AX types before any fixture
substitutions. Both arms use the same fake editor, recording sink and synthetic readings.
Baseline leaves the guard off. The official client reads AX trust directly, so its test copy
gets the same fake trust reader the fork exposes. Opaque objects stand in for AX elements and
retain the original `CFEqual` comparison. The trial drives `publishState`, `answerFocus`,
`ClientSession.pump` and the Drive executor without starting an app, connecting a brain,
reading Accessibility, capturing the screen or posting OS events.

## Results

One of the 33 checks per revision differed. With the guard off, we asked `publishState`
to run while a synthetic wait was still in flight. Official `e2644207` skipped the passive
focus read because the session was busy. The fork `07f94626` started it. Neither posted
any text. A wait alone does not prove that the next target is ready. The guard still
requires evidence from after the preceding command completed.

The 32 typing cases agreed across the two revisions. These are the paired cases.

| Synthetic history                                                       | Baseline                                | Guard enabled     |
| ----------------------------------------------------------------------- | --------------------------------------- | ----------------- |
| Stable window A                                                         | One greeting in A                       | One greeting in A |
| Switch to B before the query, original table only covers A              | Held                                    | Held              |
| Switch to B after the focus answer                                      | Held                                    | Held              |
| Switch to B before the query, table covers both Untitled windows        | One greeting in B                       | Held              |
| Switch to another app, gate refers to a table after the query           | One greeting in the other app           | Held              |
| Window changes while the executor verifies the text field               | One greeting in B                       | Held              |
| Passive read starts before the preceding command and completes after it | One greeting despite the stale evidence | Held              |

The existing check can start its comparison at the later answer when the table covers
that answer. The trial also requires the last passive read at or before the command frame
to name a standard window, in the same process and after the last completed command.
It uses the existing session clock, stop generation and command IDs. In the guarded arm,
a stable target received exactly one 12-character greeting. A switch between chunks left
the first 20 characters of a longer message in A, sent nothing to B and reported failure.
In both cases a second request with the same evidence posted nothing.

**Scope.** This tests whole-screen Drive plain typing only. The guard requires
`lastClickForFocus == nil`. A synthetic pending click was refused without input. The trial
never sends a click. It does not verify real typing, Save, document or tab identity,
server binding, permission recovery, native timing, a release or a Python round trip.
Any controller change still needs human review. The frame is the one named
in `WireCommand.frame_seq`. Python's `Session.call("act")` normally chooses the newest frame
at dispatch, which may differ from what the caller saw. A window switch before that frame
can therefore still change the destination. No new wire field is assumed.
