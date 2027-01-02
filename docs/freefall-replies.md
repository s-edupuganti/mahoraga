# Reading a Freefall step

A tool can return successfully while Freefall refuses the requested click. Check the step's `outcome` in the run log and the matching words in the thread. The `ok` field reports tool transport success. The `decision` field records Mahoraga's permission check. Freefall can still ask or refuse after an `allowed` decision. `not-run` means that the run ended while the question was still open, so nobody decided.

The [setup pin](../apps/desktop/contracts/setup.ts) is 0.3.2. The reference below covers its [MCP tools](https://github.com/walidboulanouar/freefall/blob/v0.3.2/src/freefall/mcp/__init__.py#L136-L206) and the [0.4.0 tools](https://github.com/walidboulanouar/freefall/blob/v0.4.0/src/freefall/mcp/__init__.py#L162-L237). The installed version and model determine which tools are available.

## Tools and modes

The [shared tool and mode definitions](../apps/desktop/contracts/screen-tools.ts) use the prefix `mcp__freefall__freefall_`. The table omits it. The [permission classifier](../apps/desktop/electron/mahoraga/surface.ts) checks the request before execution. Reply wording never grants permission.

| Tool                   | What the reply means                                                                 |
| ---------------------- | ------------------------------------------------------------------------------------ |
| `observe`              | Frame metadata, including the mode and frame sequence, plus a picture.               |
| `decide`               | Answers to questions about the screen.                                               |
| `act`                  | Ordered command replies. Check each line, including refusals.                        |
| `point`                | A model may take actions. Read the underlying lines before its pointer summary.      |
| `set_mode`             | A requested mode can be refused. Only the app can grant Drive consent.               |
| `run_task`             | Starts a task and returns its ID. Launch alone does not prove completion.            |
| `task_status`, `tasks` | One task or a list. An outcome can be pending, completed, stopped or awaiting input. |
| `stop`                 | Cancels work. A successful look or wait does not establish that acting has resumed.  |

Mahoraga's `screen_do` combines an action and a look, or just looks when given no lines. Only its action replies determine the action outcome. `screen_task` waits for a whole task, and `screen_work` reports work delegated to the chosen screen model. Their inner calls retain their own permission checks.

| Freefall mode | Effect                                                                                                           |
| ------------- | ---------------------------------------------------------------------------------------------------------------- |
| `guide`       | Draws overlays. A real click contradicts this mode.                                                              |
| `dry-run`     | Simulates input. A plain click acknowledgement needs corroboration from the immediate look to count as practice. |
| `background`  | Can change an app without taking the foreground.                                                                 |
| `drive`       | Can use the real pointer and keyboard. Freefall may still ask about an unknown target.                           |

An unknown mode requires Drive for an acting step. A coordinate point, a drawing or a wait can use Point. A natural-language pointing instruction can act.

## Replies and the thread

The [reply reader](../apps/desktop/contracts/screen-outcome.ts) reads the final balanced parenthesis group. It ignores quoted parentheses and Mahoraga's own stop note. The thread and log use the same aggregate outcome. For direct `act` and `point` steps the old line-by-line `outcome` values move to `replies`, a comma-separated list of fixed diagnostic words. Commands, field contents and refusal explanations stay out of this field.

| Evidence                                                                                                                | Outcome and row                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `(ok)` or recognised selection, menu or focus acknowledgement                                                           | `ran`. The row can say Waited, Pointed, Clicked or Acted.                                                                                                           |
| `(ok, simulated)` or a dry-run “would ask user” response                                                                | `practised` when no live action ran. The row says Only practised.                                                                                                   |
| `denied`, `refused`, `skipped`, `not drawn`, `not run`, `not pressed` or a known pre-input error such as `stale_target` | `stopped` if nothing substantive ran. The row says Not done.                                                                                                        |
| Drawing or action followed by a refusal or missing later reply                                                          | `partly`. Only a drawing followed by an explicit refusal can be shown as Partly pointed without a warning about an app change. A completed click keeps its warning. |
| Unconfirmed input, failed readback, missing acknowledgement, malformed reply or contradictory mode                      | `unclear`. Check what actually happened before attempting another input.                                                                                            |
| A failed inner tool call                                                                                                | The wrapper reports `failed`, or `stopped` for a step Mahoraga held back.                                                                                           |

For example, `click 10 20 (denied: risk 1.00 (not confirmed))` yields `outcome=stopped replies=denied`. A prior successful click changes this to `outcome=partly replies=ok,denied`. A wait or overlay alone has no app change to undo. Missing replies for a requested action remain uncertain.

For changes, compare Freefall's [0.4.0 acknowledgements](https://github.com/walidboulanouar/freefall/blob/v0.4.0/src/freefall/brain/loop.py#L7753-L7791) and [readback notes](https://github.com/walidboulanouar/freefall/blob/v0.4.0/src/freefall/brain/readback.py#L339-L424) with the [log and thread fixtures](../apps/desktop/tests/unit/run-log.spec.ts) and [background Electron test](../apps/desktop/tests/core/screen-fast-tools.spec.ts).
