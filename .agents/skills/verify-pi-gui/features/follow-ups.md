# Queued follow-ups and steering

Users can queue another prompt while an agent works or steer the current run. These are important advanced conversation paths and are separate from ordinary send/stop proof.

## Sub-features

- `follow-up-queue`: Enter queues a prompt during an active run.
- `follow-up-at-once`: a prompt sent right after the first one of a new thread queues as well, before the thread shows as running, and stays in the queue list until it is sent (core `second-message-waits.spec.ts`).
- `follow-up-steer`: the platform-modified Enter shortcut redirects the current run.
- `follow-up-order`: queued work runs after the current response, with no stuck queue entries. A message queued just as a reply ends starts as the next turn once the thread is idle; a queued steer goes before follow-ups.
- `follow-up-left-over`: what waited, or was on its way, when the app was closed or killed is in the queue list again, and what waits when Stop is pressed stays there, with "Not sent, because the agent was stopped or Mahoraga closed. Send it or delete it." A steer that the agent had not read is there too. Nothing of it is sent by itself, also not with the next message. Until all of them are sent or deleted, the sidebar shows a letter beside the title of the thread, also before it is opened (core `unsent-sign.spec.ts`).
- `follow-up-layout`: long queued text, even one unbroken token, wraps and scrolls inside a height-capped queue list so the composer and send button stay on screen.

## How to get to it (user POV)

- While a thread runs, type in its composer and press Enter to queue.
- Use Cmd+Enter on macOS (Control+Enter elsewhere) to steer the active run. A steer is added to the transcript at once. If Stop comes before the agent read it, it leaves the transcript and waits in the queue list.
- Clicking the send button with text in the composer also queues. Each queued item has Send now, Edit and Delete buttons, except that a queued message carrying Add to Chat annotations reads "<text> · N annotations" (or "1 annotation") and has no Edit, as does a message another project's agent sent, which reads "From project <name> · <text>"; its Delete label uses the raw message text, not that preview. Stop run keeps the whole queue, the change that is going on and what is in the composer. On an item left over from a Stop or from before the app closed, Send takes the place of Send now: it starts a turn, or lets the item wait like the others while one runs. The second click of a double click does nothing in the list, and a key that is held down presses once. Images pasted while a thread runs stay in the composer and show as previews on the queued row.

## Driving it with Playwright

Preconditions: explicitly enabled real auth and a working provider/model. Default conversation proof covers ordinary send/stop, not queue/steer. Visible maintenance proof is `scripts/prove.sh --maintenance`.

- **Visible recipe:** `.agents/skills/verify-pi-gui/scripts/prove.sh --maintenance` launches without test mode or test hooks. After a long tool run starts, type a follow-up and press Enter; require a `queued-composer-message` containing that prompt. Type a steer marker and press the platform-modified Enter shortcut (`Control+Enter` here, `Cmd+Enter` on macOS). Require `STEER_DONE` and `FOLLOW_UP_DONE` once each in assistant-only timeline text, the steered reply before the follow-up, idle, and no remaining queued messages. The per-item Send now/Edit/Delete buttons and Stop keeping the queue are not driven.
- **Existing live spec:** `pnpm --filter @pi-gui/desktop run test:e2e:runner apps/desktop/tests/live/queued-messages.spec.ts` uses `PI_APP_REAL_AUTH=1` and `PI_APP_REAL_AUTH_SOURCE_DIR`. It currently launches in background mode; do not treat it as the visible proof.
- **Queue edge cases:** `pnpm --filter @pi-gui/desktop run test:e2e:runner -- apps/desktop/tests/core/queued-messages.spec.ts` covers per-item editing, follow-ups versus steers in the timeline, and the long-token layout. `waiting-after-quit.spec.ts` quits and kills the app while messages wait, are sent or are on their way, and presses Stop while some wait; the driver test of the same name looks at every moment at which the thread's files are written. The end-of-reply queue race is proven only by the driver test `packages/pi-sdk-driver/test/queue-after-settle.test.mts`; live UI timing cannot force it. `composer-attachments-while-running.spec.ts` covers an image pasted during a run staying in the composer and being queued with the next message (checked through app state; the queued-row thumbnail is not checked). `cross-project-thread-messages.spec.ts` covers the "From project <name>" label on the transcript bubble; no spec checks the queued-row preview or its missing Edit button.

## Gotchas

- A skipped real-auth spec is not a pass. Capture the unmet precondition.
- Do not infer steering success from prompt text appearing in the transcript; check assistant-only content.
- Treat this map entry as required when changing queue/steering behavior, and report it separately if not run.
