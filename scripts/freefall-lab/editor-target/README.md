# Editor target trial

From the Mahoraga root on macOS with Swift command-line tools and an existing local copy of the Freefall fork at `07f94626`, run

```sh
python3 -I -B scripts/freefall-lab/editor-target/run.py /path/to/freefall
```

The runner checks the source fingerprints, compiles unmodified `FreefallCore` and `FreefallClient` copies in a temporary directory, and runs a standalone test. It uses synthetic accessibility readings and a recording event poster. It never starts Freefall or TextEdit. No model, screen, permissions, downloads or real input are needed.

The proposed binding is for one initially blank, writable TextEdit document. Each attempted insertion consumes the binding. A successful executor result and exact readback on the same target permit one **separate** Save request after the insertion is the latest completed command. An independent fake document can reject, duplicate or alter posted text or make it unreadable. Each case leaves the edit unknown and blocks replay and Save. Stop after the Command modifier records a partial attempt and permits only key release. A recorded shortcut does not prove a file was saved.

The test exercises the fork’s Drive `Executor` and `InputFocus`. It checks `ClientSession.FocusCheck.same` and `FocusGuard` separately with synthetic container history. A space in the greeting already triggers the native guard. A container change **after** an on-demand read can already be refused. If the target has changed **before** that read, a stable new container and matching role and title alone cannot prove the original intent.

This is a private proposal. `expect_focus` carries role, title and optional table sequence. The trial supplies the original process identity, window, document and control tokens, explicit foreground and writability evidence, and local command numbers. Their availability and lifetime on macOS remain unverified. This does not run the full client session, model concurrent OS delivery or establish that any unsafe edit occurred.
