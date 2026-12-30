# Keep the typing window across a focus check

Run on macOS with Swift command-line tools and a local copy of
[Freefall `07f94626`](https://github.com/s-edupuganti/freefall/tree/07f946267b24154658c5506bef07ae13e83a074e).

```sh
python3 -I -B scripts/freefall-lab/window-anchor/run.py /path/to/freefall
```

The runner fingerprints the Swift sources, copies them to a temporary directory and applies
a private opt-in patch there. It type-checks the patched client with the original AX types
before adding test substitutions. Both arms use the same recording sink and synthetic readings.
Opaque objects stand in for AX elements and retain the original `CFEqual` comparison. The
test drives `publishState`, `answerFocus`, `ClientSession.pump` and the Drive executor without
starting an app, connecting a brain, reading Accessibility, capturing the screen or posting
OS events. No installation or checkout changes.

| Synthetic history                                                       | Baseline                                | Guard enabled     |
| ----------------------------------------------------------------------- | --------------------------------------- | ----------------- |
| Stable window A                                                         | One greeting in A                       | One greeting in A |
| Switch to B before the query, original table only covers A              | Held                                    | Held              |
| Same switch, table covers both Untitled windows                         | One greeting in B                       | Held              |
| Switch to another app, gate refers to a table after the query           | One greeting in the other app           | Held              |
| Window changes while the executor verifies the text field               | One greeting in B                       | Held              |
| Passive read starts before the preceding command and completes after it | One greeting despite the stale evidence | Held              |

The existing check can start its comparison at the later answer when the table covers
that answer. The trial also requires the last passive read at or before the command frame
to name a standard window, in the same process and after the last completed command.
It uses the existing session clock, stop generation and command IDs. The window check expires
after one insertion attempt. A switch between chunks stops the remaining text, leaves the
already posted prefix in A and reports failure.

**Scope.** Only whole-screen Drive plain typing is exercised. No Save, document or tab
identity, native timing, or end-to-end Python guarantee follows. The frame is the one named
in `WireCommand.frame_seq`. Python's `Session.call("act")` normally chooses the newest frame
at dispatch, which may differ from what the caller saw. A window switch before that frame
can therefore still change the destination. No new wire field is assumed.
