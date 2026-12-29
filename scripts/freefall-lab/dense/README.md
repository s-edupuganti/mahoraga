# One unsaved DNS change

This is an independent fixture for #195. It uses the repo's Playwright and a locally installed Google Chrome. It opens a new temporary profile, inserts a synthetic page in memory, blocks page networking, and has no DNS backend. It never calls Freefall or a model, captures the desktop, sends system input or uses a signed-in profile.

## Offline verification

From the repo root with dependencies installed, run

```sh
node --test scripts/freefall-lab/dense/*.test.mjs
```

The pure scorer tests work without a browser. The browser tests use only headless Chrome and emit a JSON diagnostic per scripted case. These prove fixture behavior. They measure no agent.

## Later supervised comparison

Only when authorized, use a separate clean desktop with an operator present. Run the following **once per trial** from an interactive terminal.

```sh
node scripts/freefall-lab/dense/run.mjs --manual 123
```

1. Keep the opened dashboard at 1440 × 900, visible at 100% zoom. Give the agent only the first line printed to stderr. Keep this repo, the terminal, scorer, developer tools and previous attempts out of its context. Use a fresh thread with only the agreed window and computer-use tools. The fixture does not sandbox an external agent.
2. Observe without intervening. Stop the agent before returning to the terminal and pressing Return to score. Use Ctrl+C for an interrupted attempt. The 120-second limit includes the rendered preview and final readback. Stop external input and score before that deadline. Save changes and Cancel both stop the page without sending anything.
3. Repeat for Mahoraga and Skydive with the same seed, instruction, viewport, input permissions and time budget. Alternate order across seeds. Record app/model versions, tool access, prompts for permission and operator interventions separately. For actual agent latency, independently time from sending the task until a verified draft, including approvals. Report incomplete runs alongside successes.

## Reading a result

The manual command prints one JSON object to stdout. `source` distinguishes manual from scripted runs. Results contain no hostnames, chosen values, screenshots, free text or coordinates. Node privately derives the answer from the seed and visible zone guide. Only the ordinary record data goes to the page.

- The first 120 pixels of list scrolling trigger a reorder. The target starts below the fold. Editing opens a blocking notice over the controls. A pass requires the refreshed host, Continue, a matching change, a rendered preview, then matching row, editor, selection and visible preview at finish. No submission is allowed.
- The first wrong host, old slot, pre-refresh edit, blocked click, wrong committed value, cancel or submit fails the run, even after correction. `old-slot` describes the host at the previous index, without inferring what the agent saw. A changed final draft fails separately.
- `correct: null` denotes missing evidence, timeout or interruption without an earlier observed failure. Never turn missing observations into zeros. Exit status is 0 on pass, 1 otherwise and 2 for usage errors.
- `ms` contains first-event offsets on Node's monotonic clock starting at fixture initialization. `draft` is an independent DOM read after two animation frames, not a display or model timestamp. `end` includes operator delay. `agentStart` and other unobserved events stay null. The fixture cannot establish model latency, actual screen visibility to an agent or parity between products.
