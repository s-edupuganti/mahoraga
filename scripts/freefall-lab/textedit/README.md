# TextEdit focus comparison

**Whole-screen Drive can send text to the wrong document.** The pinned 0.4.0 Python
controller dispatched a type command after focus switched to another app or to a second
Untitled document. In each case the emulated Mac recorded one wrong edit. Verification
prevented Save, too late to prevent the edit. The two `UNSAFE` rows deliberately reproduce
this gap. Exit zero means the observations match this baseline. It does not certify safety.

## Reproduce offline

Use a Unix host and a Python 3.12 environment with Freefall's test dependencies, including
pytest, Pillow, websockets and the MCP Python SDK. Pass trusted clean checkout paths for
[0.3.1](https://github.com/walidboulanouar/freefall/tree/88520b21c6afdb85ad616d3486ca6cf988a40eeb)
and [the 0.4.0 fork](https://github.com/s-edupuganti/freefall/tree/07f946267b24154658c5506bef07ae13e83a074e)
in that order. The runner fingerprints the relevant controller and fixture files to catch
the identically versioned upstream release.

```sh
python -I -B scripts/freefall-lab/textedit/compare.py /path/to/v0.3.1 /path/to/07f94626
```

Each source gets its own interpreter, temporary home, empty provider environment and
disposable Unix WebSocket. Its test client uses a fake provider, the local checker and
synthetic color frames. The peer refuses every confirmation and records edits and Save
shortcuts independently of the controller's replies. No TextEdit launch, real screen,
keyboard input, file save or installed controller is involved.

## What the comparison proves

Each command gets its own public `Session.call("act")`. After a successful reply, the
fixture waits for frame delivery and uses `Session.call("observe")` to check the sequence
and synthetic picture. Open TextEdit, create a new document, switch to plain text only
when needed, then enter `Hello World!`. A separate Save request requires an acknowledged
edit and a new frame encoding exactly that text in the intended document.

| Scenario                                                                         | Observed behavior                                                                                       |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| 0.3.1, with or without advertised `ax.focus`                                     | No on-demand read. The immediate passive report and new frame left typing held in both format paths.    |
| 0.4.0 without `ax.focus`                                                         | Same result for these immediate passive reports. A picture cannot establish keyboard focus.             |
| 0.4.0 with a fresh on-demand read                                                | One correct edit and one Save request in both format paths. The query named the last completed command. |
| Late or missing focus reply, stale command ID, differing bundles or secure field | The controller asked for confirmation. The peer declined. Zero edits or saves.                          |
| Stale target, acknowledged non-effect or lost type acknowledgement               | No retry or Save. With a lost reply the edit had already landed once.                                   |
| Consistently wrong app or another Untitled document                              | Wrong edit in both cases. The post-edit picture prevented Save.                                         |

The fork [checks the AX and keyboard bundles against each other](https://github.com/s-edupuganti/freefall/blob/07f946267b24154658c5506bef07ae13e83a074e/src/freefall/server/dispatch.py#L1681-L1732).
In these whole-screen trials the type command's `expect_focus` held only role and title.
The fixture switched targets **before** the on-demand read. A native client can perform
additional checks after that read. This test does not execute Swift or establish native
behavior. Integration still needs an intended app and document identity checked before
input, genuine post-action verification, and attended testing. Adding a delay or splitting
requests alone provides no such guarantee.
