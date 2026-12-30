# TextEdit’s nested Go to Folder sheet

The December 30 run typed once, then stalled before Save. The greeting in an autosave did
not reach the requested file. This offline trial isolates folder selection, starting when
the nested sheet is already open. No native input, settings, files in the target folder,
provider or installation are involved. Exact persisted bytes on both Pi routes are a
separate check under #301.

Use the Python 3.12 environment for the TextEdit lab (pytest, Pillow, websockets and the MCP
Python SDK) and a trusted official 0.4.0 source tree at e2644207 on Unix.

```sh
python -I -B scripts/freefall-lab/save-panel/run.py /path/to/official-freefall
```

The runner checks all Freefall Python sources and the three test helpers before importing
them in a disposable home. Other builds, including the fork which also says 0.4.0, fail
closed. The real Python server uses fake providers, local risk checks and a private Unix
socket. The synthetic peer supplies two fields on two sheets, images, focus and scripted
answers. No actual confirmation is answered.

The one-use consent guards in `binding.py` also have tests of their own. They need neither
Freefall’s sources nor the packages above:

```sh
python3 -I -B -m unittest discover -v -s scripts/freefall-lab/save-panel
```

## What the trial reproduced

| Trial                                                    | Last command named by the fresh focus query | Declined Return |
| -------------------------------------------------------- | ------------------------------------------- | --------------- |
| Type folder, wait 100, Return in one call                | Wait                                        | Held            |
| Type folder, observe a newer frame, Return in a new call | Type                                        | Held            |

Both runs include the Mac’s AX element-table capability and current tables. The type
acknowledgement identifies PathTextField. An independent focus query can name the same
field “save” or PathTextField. Both reported names led to the same confirmation rule.
InputFocus.swift uses an identifier fallback for the typing acknowledgement. The AX
reader in LiveSupport.swift can instead use ancestor text. Different labels alone cannot
prove that focus moved. The original run’s exact AX replies remain unknown.

Under the default main profile, line tracing reached safety/gate.py line 5981 for the
single-line field rule, then 6422 on refusal. It did not reach 5468 or 6123. The existing
save_panel_field exception in another path cannot resolve this result. Splitting the
step or waiting for another picture still leaves a confirmation.

WireGate.ask in server/dispatch.py sends confirm.request with a confirmation ID and a
command ID to the Freefall client. It asks for a 60-second countdown. ClientSession.swift
caps that countdown at the client setting, uses its own overlay when present, ignores
the request during takeover and defaults to denial without an overlay. A final denial
does not establish whether anyone saw a prompt. The MCP screen-question tool cannot
answer that request.

## Candidate and limits

The simulated peer tests an extra client-side check around that exact request. It
requires explicit one-use approval, matching controller, process, document, window,
Save panel, nested sheet, focused editable field, folder and preceding command. It
rechecks after approval and again at delivery. A stale answer, changed target,
unavailable evidence, unsafe field, overwrite or Stop withholds the action. Losing the
acknowledgement after one recorded selection never triggers another Return or Save.
The postcondition checks a new synthetic image for sheet closure and the matching
AX table for the exact destination. A wrong folder and a sheet that stayed open
both fail verification even after an acknowledgement.

The peer has synthetic independent identities and a test clock. The official wire
only supplied the expected field role and title in the approved cases. A real client
must bind native identities and the intended operation before asking, reject
replacement even when labels agree, and verify the selected folder after the sheet
closes. See #302 for the required integration and review. The fixture never grants
a general Return exception or changes the installed controller. A passing result
does not prove the real file was saved.
