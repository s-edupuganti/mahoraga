# One settled focus report on Freefall 0.3.1

Use macOS Swift command-line tools and Python 3.12 with the dependencies for
[Freefall 88520b21](https://github.com/walidboulanouar/freefall/tree/88520b21c6afdb85ad616d3486ca6cf988a40eeb).

```sh
python -I -B scripts/freefall-lab/settled-focus/run.py /path/to/freefall-0.3.1
```

The runner fingerprints the source, compiles a disposable Swift experiment and runs the
copied Python receiver with an empty home. Both arms use the actual `ClientState` and
`ClientSession.publishState` queued read and deduplication code (lines 851–867 and 878–881).
The editor, command completions, queues, clock and transport are synthetic. No system
Accessibility, screen capture, model, input, installation or checkout changes.

## What the receiver sees

In this schedule the command finishes at 0 s. The next 120 polls are 0.5 s apart.

| Time   | Stable editor                                                                    |
| ------ | -------------------------------------------------------------------------------- |
| 0.25 s | Start a read tagged with the completed command.                                  |
| 0.75 s | Report it. Python records the arrival before its 1.2 s cutoff.                   |
| 1.25 s | Start another read. The previous result still equals the last report.            |
| 1.75 s | Stock suppresses the identical result. The trial sends the new measurement once. |

The stock report never becomes usable by waiting. Only another report advances
`Session.receive`'s receipt time, which `SessionBrain.client_focus` checks alongside
`after_cmd`. The trial keeps both checks and allows one duplicate for a read **started**
after the cutoff. Its 250 ms read and 600 ms sample-age limits are fixture bounds.
A second command invalidates an outstanding read. Only an independent new binding
can provide evidence for that command. Unrelated pointer motion cannot refresh the
old measurement. The tests also cover Stop, trust loss, a secure field, missing or
late reads, a different app, equal-title windows, switching away and back, a changed
or unknown document, and a replacement frame.

## Limits

This isolates a possible cause of the refusal. It cannot identify the timing of a
recorded run. The selector can keep accepting its last report, so one publication
does not grant a one-use edit or prove freshness at input time. Window, document and
observed-frame identities come from the fixture and cannot be inferred from the
0.3.1 field label. Any live implementation still needs independent binding
([window](../window-anchor/), [frame](../observed-frame/)), current permissions,
authorization, Stop and [verification of the result](../document-proof/).
No typing or Save is attempted. This experiment does not change installed 0.3.1,
the 0.3.2 installer or the separate 0.4.0 on-demand focus path.
