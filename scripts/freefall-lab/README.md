# Freefall lab

Checks a real, running Freefall in a few seconds, without an agent: how fast it looks, whether a
click lands where it was aimed, whether the picture after a click is new, whether several steps in
one call arrive in order, and whether pointing only points.

```sh
node scripts/freefall-lab/run.mjs
```

- `--settle-ms`: how long to wait between a click and the look after it (default 350, as in the app).
- `--pace-ms`: how long to wait between typing and a key press in one call (default 100, as in the
  app; 0 for none).
- `--batch-repeats`: how many times to repeat the typing check, up to 100 (default 1). The table and
  the file say how many arrived.
- `--out card.json`: also write the numbers to a file.

It needs a Mac, an installed checkout (`pnpm install`) and an open Freefall. It ends with an error
when a check fails or no Freefall answers. It is run by hand only; CI runs `protocol.test.mjs`,
which uses a stand-in for Freefall.

## What it does to your Mac

It opens a page of its own in your default browser, on the display Freefall sees. Leave that window
in front, with nothing over it.

- **Drive**: it takes your mouse and keyboard. It clicks the page's button four times and its text
  field twice, then types there, once more for each repeat. **Keep your hands off until the table is there**: about ten seconds,
  or up to half a minute when a model judges each step (see below).
- **Background**: the same steps, and your mouse stays where it is. Keep the page in view, and do not
  use that browser meanwhile.
- **Guide and Dry-run**: it only looks and points. Steps that act are skipped, and the lab checks
  that the page was not touched.

The lab never changes Freefall's mode or settings, and never starts or stops Freefall. It finds the
page in Freefall's own picture before each step, and stops at the first step that does not arrive.
Nothing is typed before a click alone has put the cursor in the page's field. If you switch windows
right then, the keys can still go to the window you chose. Ctrl+C ends the lab; a step Freefall has
already been given may still finish.

The lab asks no AI model. Freefall itself may: in Drive and Background it has the model chosen in its
settings judge each click and typed line, with a picture of the screen. That adds time and a
little cost, and Freefall may ask you to confirm a step.

No picture or token is printed or saved.

## Seeded Drive series

Use this separate runner to compare controllers on the same targets. It makes 20 clicks across
four buttons, two adjacent lookalike fields, a canvas and a modal, then sends a scroll and a drag.
It never types. The same unsigned 32-bit seed repeats the order. The fixture sees no plan, and
the runner sends Freefall only `tasks`, `observe` and one coordinate command at a time. Keep the
seed, fixture reports and results out of model prompts. This measures controller behavior only.

Run the offline tests anywhere with the repository dependencies installed. They use synthetic
pictures and local sockets, without opening a browser or using screen permissions.

```sh
node --test scripts/freefall-lab/protocol.test.mjs
```

**Only on a reserved Mac**, use one already running Freefall in Drive with a verified offline
configuration. Freefall can otherwise send screenshots to a paid model. Use a clean browser
without real accounts, give the fixture at least 960 × 650 CSS pixels on the captured display,
and leave the desktop untouched. The command below sends real input. The output path must be new.

```sh
node scripts/freefall-lab/run-series.mjs --drive --seed 123 --out trials-123.jsonl
```

Each action requires two advancing pictures that agree on the target, a matching receipt in
the pixels, and a fresh report from the foreground tab. The runner stops on blur, a hidden tab,
a mode change, unexpected activity or missing evidence. It never retries an action. These checks
cannot recall input already handed to Freefall or prevent a last-moment focus switch. After an
interruption, wait for Freefall to be idle and inspect the fixture before starting a fresh run.

### Reading a run

The runner writes one version 1 JSON line per trial as it finishes. Each includes the seed,
trial number, action, expected target, observed hit, result and correctness. A successful click
requires a trusted event on the exact target, one increment, a clean acknowledgement and a
newer JPEG showing the run-specific receipt for that target and action number. The receipt is
separate from an unrelated changing frame counter. The fields must acquire focus, the scroll
box must move downward, and the drag must start and end in the right boxes.

- `dispatchMs` is elapsed time from runner startup to the action request. Preparation is excluded
  from each subsequent interval. All intervals use the runner's monotonic clock.
- `replyMs` measures time from dispatch to a parsed action reply. `ackMs` is populated only for
  the exact command with an `(ok)` result. A missing or uncertain reply yields `unknown` even
  if the correct visual change was observed. This includes Freefall 0.3.2's `error: no acknowledgement`.
  Inspect the fixture before any further input. Explicit refusals, simulations and recognized
  pre-input errors count as failures. The series omits controller error text and local paths
  from its output.
- `eventMs` measures time from dispatch to the first browser report of the event. It includes
  local HTTP delivery. `visibleMs` measures time from dispatch to receipt of the first matching
  JPEG. The observer runs concurrently with the action, so visibility can precede acknowledgement.
  This includes capture, polling (30 ms between misses) and transport. It cannot establish the
  exact instant of OS input injection or display scanout.
- `beforeSeq`, `lastSeq`, `visibleSeq`, `staleFrames` and `unrelatedFrames` distinguish repeated
  frames from newer frames missing the expected change. When the controller omits `capturedAtMs`,
  `captureMs` is null and `sourceTimestampMissing` is true. A supplied source value stays on its
  own clock. Missing timings are never filled with zero.
- `fail` and `unknown` stop the series. Remaining rows say `skip` with null correctness.
  A hard interruption can leave a partial file. The 30-second action budget bounds a stuck run.

Compare the same seed, Mac, display, browser and controller settings. Record the build alongside
the file. Report all outcomes and the 20-click denominator separately from the scroll and drag.
Compute latency summaries only for verified clicks and retain the unsuccessful rows. There is no
speed cutoff for passing.

### Summarize saved Drive trials offline

Read one version 1 JSONL file from stdin per condition. The command opens no browser or
controller. For example, compare the same seed and setup using separate saved runs.

```sh
node scripts/freefall-lab/summary.mjs < before-sleep.jsonl
node scripts/freefall-lab/summary.mjs < after-wake.jsonl
node scripts/freefall-lab/summary.mjs < after-restart.jsonl
```

Keep lock and unlock trials separate too. The files contain no run ID, so never concatenate
or splice them. Keep the condition and build with each file.

Read `clicks.within350Ms` out of **20 planned clicks** in every condition. The 350 ms
comparison is diagnostic. `visibleMs` reports the median, nearest-rank p95 and maximum for
verified clicks only, or nulls if there were none. A visible hit with an unknown outcome stays
unknown. Scroll and drag are reported separately. These numbers alone cannot establish wake
recovery or physical input latency.

Exit 0 means all 22 trials passed. Exit 1 still prints a report for a failed, uncertain or
interrupted run. `firstProblem` identifies the first failure or uncertainty. `complete` means
all rows were recorded, including skips. Absent rows in an interrupted sequence are missing.
Exit 2 rejects malformed or inconsistent input without printing any rows or controller errors.

### Compare two saved series offline

```sh
node scripts/freefall-lab/summary.mjs --compare baseline.jsonl candidate.jsonl
```

Use two sanitized runs from the same Mac, display, browser, input policy, model and
controller settings. Record the versions and run order beside the files. Keep cold, warm
and post-wake pairs separate. The files cannot confirm those conditions. The command checks
each complete 22-row schedule against the same seed, trial order, actions, targets and
destination. Skips after a problem count as recorded rows. Use the single-file command for
an interrupted file with missing rows.

The baseline and candidate counts each cover all 20 clicks. `clicks` groups those trials by
which runs verified them. A visible hit with a missing acknowledgement stays unknown. A skip
cannot match a success. Scroll and drag keep their own outcomes.

Only clicks verified in both runs contribute to `visibleMs`, measured from command dispatch
to receipt of the first newer JPEG showing the matching action and target. For each pair,
subtract the baseline from the candidate before computing the median (p50) and nearest-rank
p95. Negative differences mean earlier visibility. With zero pairs all three distributions
are null. Check the matched sample size and both failure counts before interpreting speed.

Exit 0 means both runs passed. Exit 1 prints the comparison with at least one unsuccessful
run. Exit 2 rejects invalid or unmatched files without printing rows or paths. This sets no
speed threshold. Time to final verification, duplicate counts, operator interventions, Stop,
model turns and cost remain unmeasured, as do live-model, video and Skydive comparisons.
