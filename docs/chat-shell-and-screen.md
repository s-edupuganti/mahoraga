# One layer over chat, the terminal and the screen

An agent in Mahoraga can talk, run commands and act on the screen in one thread. This page explains how those three are made to look the same to the rest of the app: to the permission check, the thread, the counts and the saved history.

## The idea

**Every action the agent takes is a Pi tool call.** Running `ls`, editing a file and clicking a button on the screen all arrive as the same thing: a tool name, an input, and later a status and an output. We call one of these a **step**.

The screen is used by the driver inside Mahoraga or by the Freefall app, never by both of ours at once: see [what uses the screen](how-mahoraga-works.md#what-uses-the-screen). Much on this page is about Freefall, which has modes, questions of its own and an app that can go away. [The driver inside Mahoraga](#the-driver-inside-mahoraga) has none of these.

So the layer is not a framework with an adapter for each world. It is a few small functions that take a step and answer a question about it. The permission check, the thread and the counts all ask the same functions, so they cannot disagree about a step.

```mermaid
flowchart TD
  A[Agent asks to run a tool] --> B[Which surface? What kind of action?]
  B --> C{Is the level high enough?}
  C -- no, and the level is Talk or the person says no --> H[Held back, with a reason]
  C -- yes --> K{Does it delete, publish or send?}
  C -- no, and nobody answers a scheduled run --> H
  C -- no, but the person says yes --> D[Tool runs]
  K -- no, or the person says yes --> D
  K -- yes, and the person says no --> H
  D --> E[Files and commands: Pi's own tools]
  D --> F[Screen: the driver inside Mahoraga, or Freefall, over MCP]
  D --> G[Everything else: extensions, other MCP servers]
  E --> R[One row in the thread]
  F --> R
  G --> R
  H --> R
```

## The three surfaces

A step's **surface** is chat, shell or screen. `surfaceOf` in `apps/desktop/contracts/tool-surface.ts` decides from the tool's name alone:

| Surface | Which tools                                                               | Who runs them               |
| ------- | ------------------------------------------------------------------------- | --------------------------- |
| shell   | `read`, `grep`, `find`, `ls`, `bash`, `powershell`, `edit`, `write`       | Pi, on this Mac             |
| screen  | Any tool of the MCP server `mahoraga_screen` (`mcp__mahoraga_screen__…`)  | The driver inside Mahoraga  |
| screen  | Any tool of the MCP server named `freefall` (`mcp__freefall__…`)          | The Freefall app            |
| chat    | Every other tool: extensions, other MCP servers, threads that run threads | Whoever registered the tool |

The agent's plain replies are messages, not steps. They have no surface and are never checked.

## The questions the layer answers

| Question                         | Function                                                              | Used by                          |
| -------------------------------- | --------------------------------------------------------------------- | -------------------------------- |
| Which surface is this?           | `surfaceOf` in `contracts/tool-surface.ts`                            | The check, the row, the count    |
| What kind of action is it?       | `classifyToolCall` in `electron/mahoraga/surface.ts`                  | The check                        |
| May it run?                      | `decide` in `electron/mahoraga/levels.ts`                             | The check                        |
| Does it ask every time?          | `everyTimeReason` in `electron/mahoraga/every-time.ts`                | The check                        |
| Was it held back?                | `wasHeldBack` in `contracts/held-step.ts`                             | The undo mark                    |
| Can it be undone?                | `undoMarkOf` in `contracts/undo-mark.ts`                              | The row                          |
| What do we call a screen step?   | `screenRowWords`, `screenRequestWords` in `contracts/screen-words.ts` | The row, the permission question |
| Did a screen step really happen? | `screenOutcomeOf` in `contracts/screen-outcome.ts`                    | The row, the undo mark           |
| How many so far?                 | `countSurfaces` in `src/features/threads/count-surfaces.ts`           | The thread header                |

Paths are inside `apps/desktop`. The functions in `contracts/` are plain and need neither Electron nor Node, so the main process and the window share one answer.

## From action to permission

The seven kinds of action line up with the permission levels, whatever the surface:

| Kind    | Level it needs | Shell                                                            | Screen                                                                                     | Chat                      |
| ------- | -------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------- |
| read    | Look           | Reading files, `git status`                                      |                                                                                            | `codemode`, `tool_search` |
| observe | Look           |                                                                  | Looking at the screen, asking about it, stopping                                           |                           |
| point   | Point          |                                                                  | Only drawing or pointing, in any mode; anything while Freefall is in dry-run or guide mode |                           |
| write   | Write          | Any other command or edit                                        |                                                                                            | Every other tool          |
| capture | Write          | A command that captures the screen                               |                                                                                            |                           |
| act     | Act            |                                                                  | Acting in background mode                                                                  |                           |
| drive   | Drive          | A command that clicks, types or changes something in another app | Acting in drive mode, or in an unknown mode                                                |                           |

Below the level a step needs, the person is asked. A yes lasts until the person's next message, and covers what its question said:

- **Screen:** every screen step up to the level the question named. A yes to a click in drive mode also covers acting in background mode and pointing.
- **Shell and chat:** that kind of action only. A yes to a command also covers `edit`, but not an MCP tool. A yes to a command that clicks or captures the screen covers no ordinary command, though that needs the same level or less: someone who allows a click has not agreed to changed files.

Exceptions:

- At Talk, nothing is asked: every step is refused.
- Above Talk, each recognised risky shell or chat step needs fresh approval. See below.
- A shell or chat step that may change Mahoraga's or Pi's own settings is asked about every time too, at every level, Drive included. If it also deletes something, there is still one question. With nobody to ask, it is held back.

"The person's next message" is Pi's `message_start` event for a user message. Pi sends it when the agent takes a message up: a prompt, a queued follow-up, a steering message, or a message from another thread. A retry or a compaction restarts the agent without one, so a yes lasts through those. `unit/mahoraga-yes-lasts.spec.ts` runs the real Pi to check this.

A yes is for the level the question named. Freefall's mode and the person's level can change while a question waits or is open, so each step is judged when its turn comes and again after the yes. If it now needs a higher level than the yes was for, it does not run: the person is asked once more, for that level. If the level is Talk by then, it is refused, a yes does not run it and is not remembered.

A screen task handed to Freefall (`run_task`, also through `screen_task`) is one step, however long the job. The question says that one yes covers the whole job.

Switching Freefall's mode needs the level of the mode it switches to.

A `freefall_act` step needs only Point when every one of its lines draws, points, waits or tells: `point X Y`, `point #N`, the drawing lines such as `circle` and `clear`, and `wait`, `inspect`, `say`, `note` and `done`. `onlyPoints` in `contracts/screen-tools.ts` keeps the one list, which the row and the undo mark use too. Any other line, or one that cannot be read with certainty, leaves the whole step at the level of the mode. So does `point "some words"`, and so do `freefall_point` and `freefall_run_task`: they hand the work to a model that can click.

A shell command is a read only when that can be proved. `classifyBash` and the undo mark share one reader, `contracts/shell-commands.ts`, which takes quotes and backslashes away first, so `find . "-delete"` is a write and `grep 'a|b' file` is a read. Every command in the line must be on a short list, with no option that writes or starts another program. A line that cannot be read plainly is a write: one with a variable, a substitution, a word that starts with `*`, an unclosed quote, a background job, or a redirect to anything but `/dev/null`. So is Git in another folder (`git -C x status`, `cd x && git status`), because that folder's Git settings can start programs.

In code mode, the agent writes a script that calls other tools. Those inner steps go through the same check and get their own rows. A bash script does not work this way: it is one step, whatever it runs.

### Questions in a scheduled run

A question in a run that a schedule started waits 10 minutes (`SCHEDULED_ANSWER_MINUTES` in `contracts/held-step.ts`). With no answer it closes and the step is held back, with the reason that nobody answered. In every other run a question waits without a limit. Leaving the thread or closing its window is no answer: the question is there again when the thread is shown, and until then a question mark in the sidebar says which thread waits.

- **Which runs count.** The scheduler answers this with `scheduledTaskBehind`: the newest user message in the thread is one that a schedule sent. It uses the same matching as the "Sent by scheduled task" label, plus the runs still in flight, so nothing extra is saved. When a person or another thread writes there, the run that follows is an ordinary one.
- **One unanswered question ends the asking.** Until the next user message, each later step that needs a yes is held back at once with the same reason, also one that was waiting its turn. Otherwise a run with six such steps would wait an hour. Steps that need no yes, or that an earlier yes covers, still run.
- **The notification** is the one every waiting question sends (`electron/platform/notification-manager.ts`). For a scheduled run it names the task.

### Steps that ask every time

| Surface | How we know                                                                                                                        | Left out on purpose                                                                                             |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| shell   | The undo mark's own reading of the command: deletes, discards, publishes, sends, another computer, `dd`                            | "May overwrite files" (`cp -f`, `rsync`), "Stops running programs", "Runs as administrator", `edit` and `write` |
| chat    | The maker's `destructiveHint`, or a word such as send, delete, publish or pay in the tool's name                                   | Mahoraga's own thread tools                                                                                     |
| screen  | Not asked by us. Freefall has its own question before it sends, deletes or pays on the screen. The driver inside Mahoraga has none | Ordinary clicks and typing                                                                                      |

The shell check also recognises common cleanup, deployment and cloud commands, inline Python file deletion and AppleScript sends. A move can replace a file, so `mv` asks unless it specifies no clobber. A shell invoked with a script file, such as `bash cleanup.sh`, asks about the whole script without opening it. Approval covers the entire command. Actions inside other scripts can go undetected.

The chat check recognises phrases such as `create_issue`, `add_issue_comment` and `share_file` in the tool name, excluding the MCP server name. A tool with a harmless name can still send, and `get_post` asks though it only reads. A maker's hint can add a question but never take one away, because nothing checks it. With nobody to ask, such a step is held back at every level.

### Commands that reach the screen

Some shell commands use the screen without Freefall, and macOS then asks the person to give Mahoraga itself new permissions. `commandScreenUse` in `contracts/shell-screen.ts` names the known ones, on the same walk through a command that finds the undo marks:

- **Drive:** `cliclick` when it clicks, moves or types, and an `osascript` script that names an app and clicks, types, selects, makes or closes something, or sets something in it. The script is read from `-e`, a heredoc, a pipe, or anywhere else on the same line.
- **Capture:** `screencapture`. It looks at the screen, but it also saves the picture, so it still needs Write, as before. A yes to ordinary commands does not cover it.
- **Neither:** a script that only reads or shows a notification, `open -a`, and `activate`, which does the same. A recognised AppleScript send still needs fresh approval.

These steps still ran in the terminal, so the row, the count and the run log say shell. The log's `kind` says `drive` or `capture`, and a step that drives is marked "Acts in a live app".

The agent is also told not to do this (`electron/mahoraga/screen-guide.ts`): with the screen tools, to use those; without them, to do the rest of the job, say what was not done and name **Settings > General > Open setup**.

**Drive can run unrecognised actions without a question.** Examples include a script assembled from pieces, a `do shell script` inside AppleScript, a JavaScript property assignment, a shortcut or Python code that moves the mouse or captures the screen.

## Which screen tools the agent is offered

The agent is told only about screen tools that can work. `electron/freefall/extension.ts` decides, before each message and after each step:

| Tools                                          | Offered                                                           |
| ---------------------------------------------- | ----------------------------------------------------------------- |
| All of them                                    | Only while Freefall is ready, and never at Talk                   |
| `freefall_run_task`, and `screen_task` with it | Not while Freefall is on "Local" and its model is not on this Mac |
| `freefall_point`                               | Never: it needs a separate pointing model, and it can click       |

- **Offering is not permission.** The check still judges every step, so a tool that is offered may still be refused or asked about.
- **A local model** is one that Ollama lists. `electron/freefall/local-model.ts` asks the address Freefall would use, which starts no model. A server the person set up on another computer is trusted, not contacted.
- **Freefall stays connected at Talk**, so a higher level counts from the very next message.
- **A `freefall` server in the person's own `mcp.json`** keeps its own settings, so it can offer `freefall_point`. The other two rules cover it too, for tools it declares directly.

### The driver inside Mahoraga

`electron/screen-driver/extension.ts` offers its tools, and `contracts/screen-driver-tools.ts` has the level of each one:

- **The tool and its input decide the level,** not a mode. Looking needs Look, a click in the background needs Act, and taking the person's pointer or the window in front needs Drive.
- **At Drive nothing asks on the screen,** neither Mahoraga nor the driver. The level texts say so while this driver is used.
- **A thread starts with one tool, `start_session`.** The others come once it is called. At Talk there is none.
- **Only Stop ends it.** Esc twice is Freefall's own.

## Where the three really differ

See the [Freefall tool, mode and reply reference](freefall-replies.md) to match a thread row with the corresponding run log entry.

The layer does not hide these, because hiding them would be wrong:

- **Freefall has a mode, and it changes what a step means.** The same click may be refused, only practised or really made. The extension remembers the last mode Freefall reported, one for all threads. It forgets it when a step may have changed it, when a screen step fails (a look too), and when Freefall goes away or comes back. The mode is then unknown and the next action counts as Drive, until a look settles it. A look that began before the newest change or look is ignored, since what it saw is older.
- **A screen step's name is not enough afterwards.** The mode it ran in is saved with its result as `screenMode`, so the row still tells pointing from clicking after a restart.
- **Freefall can answer "success" for something it refused.** `screenOutcomeOf` reads its reply line by line, so a refused click says "Not done" instead of "Clicked".
- **A person can stop Freefall, and only a person may lift that.** Esc twice, or its Stop button, makes Freefall's app answer every line with `error: mode_unavailable`, before it sends any input. Looking still works. See below.
- **Freefall's reply counts for more than the remembered mode.** In guide mode it refuses every click, so a click it accepted proves the mode was old. The row then says "Screen step", never "Pointed", and is marked "May have acted in a live app". The same goes for dry-run, unless the reply says "simulated" or the look right after it, in `screen_do`, still reports dry-run: then it says "Only practised".
- **The screen can go away.** Freefall is a separate app that may be closed or lose a macOS permission. `electron/freefall/companion.ts` watches it, and `electron/freefall/extension.ts` adds and removes its tools to match, as above. Shell tools are always there.
- **Freefall can move.** When another program has Freefall's usual port, 8765, it uses the next free one, up to 8775. `electron/freefall/host.ts` asks the port that worked last, and tries the others only when that one stops working, so two that answer do not take turns. The tools are given the same port as `FREEFALL_PORT`, and open threads get new ones when it changes. On a wrong port, `freefall mcp` would not reach the app and would capture the screen itself.
- **A lost connection is not repaired automatically.** After 40 seconds the state is "failed". Mahoraga keeps checking every 2 seconds, so a Freefall that connects later is used at once, also in open threads. Restarting it is the person's click, in setup or in the notice above the message box. The run log has the port of each connection.
- **Screen steps carry pictures.** Only the newest few go to the model, and older ones leave in batches (`electron/mahoraga/captures.ts`). When another model works the screen, none goes to the chat's model. See below.

### When Freefall was stopped

`foundFreefallStopped` in `contracts/screen-outcome.ts` reads the stop from the reply. Freefall's label "Paused" is not used: it also follows an ordinary interruption by the mouse or keyboard.

- **The rows** say "Not done", without the undo mark. If an earlier line of the same step did run, the row says "Partly done" and keeps the mark.
- **The agent** gets a note under the reply: Freefall was most likely stopped, stop trying, and tell the person about the button. The note starts with "Mahoraga: ", so the row and the log do not take it for one of Freefall's lines.
- **The person** gets a button under the newest refused step. It uses the same restart as setup, in the mode Freefall is in now. In guide or practice mode, which setup cannot restore, it leads to setup instead.
- **Nothing else lifts the stop.** `StoppedScreen` in `electron/mahoraga/stopped-screen.ts` does the restart, and only the window's button reaches it. The extension, which runs on the agent's side, can only report what a step found. An agent that may run commands could still restart Freefall from the shell; the note tells it not to.
- **It is remembered only while Mahoraga runs.** It is forgotten when Freefall closes or takes a step again.
- **A whole task handed to Freefall** (`screen_task`) does not show the reason: Freefall reports only that the task stopped. The next single step does.

### When the screen is lost

A run without Freefall looks like any other run, so the chat says it above the message box, with one button. `lost-screen-notice.tsx` in `src/features/conversation` decides when:

| Freefall                                     | When the notice shows                                                                                          | The button                                               |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Failed to open or connect                    | At once                                                                                                        | Restarts it                                              |
| Closed                                       | After the next message in that chat, and only if it was ready since Mahoraga opened: people quit it on purpose | Opens it                                                 |
| Waits for a permission                       | After the next message in that chat: the person may still be in System Settings, or may not want to allow it   | Opens setup, because a restart cannot grant a permission |
| Starting                                     | Never, except after a click on the button                                                                      |                                                          |
| Not installed, or waiting for its first mode | Never                                                                                                          |                                                          |

- **At Talk it never shows.** The agent is not offered the screen there, so nothing is lost.
- **A "next message"** is any user message that reaches the chat, also one from a schedule or another thread: that run has no screen either. It is the time the sidebar sorts by, compared with the time of the loss.
- **One loss** lasts until Freefall is ready again. The notice is dismissed for one loss in one chat, and only while the window stays open.
- **The button** uses the same `openScreenApp` as setup. When Freefall then fails, the notice says so and leads to setup.
- **Never two notices for one problem.** While the row of a stopped Freefall reopens it, or says that failed, a style rule in `timeline.css` hides this one.
- **What the window is told** is only the status and when the loss began (`electron/application/lost-screen.ts`), not Freefall's message, port or paths.
- **The New thread page** does not show it. The chat that opens from there does.

### When another model works the screen

The person may choose a screen model in Settings > Models. Without that choice, or when it is the chat's own model, nothing here applies: the tools and the instructions are the same as ever. Otherwise `electron/mahoraga/screen-work.ts` does this:

- **The chat's model gets one screen tool, `screen_work`,** which takes a job in words. Freefall's own tools stay callable but are not declared to it. `screen_do` and `screen_task` are hidden, and a screen step it makes anyway is refused.
- **The job runs in a small Pi session on the screen model** (`startSideSession` in the driver, which thread titles use too). It lives in memory and has one tool, `screen_do`.
- **Each of its steps is a step of the person's thread.** That tool calls Freefall's tools through the thread's `executeTool`, as code mode does. So the check, the questions, a yes given earlier, the rows, marks, counts, the screen bar and the log are the ordinary ones.
- **Pictures go only to the screen model.** The `context` hook takes every screen picture out of what the chat's model gets, those from before the choice too. The thread's folder still keeps them all. Reading one back with `read` is refused, which is a tripwire, not a wall: a shell command can still open the file.
- **Nothing that uses a model inside Freefall runs:** `freefall_run_task`, and act lines such as `point "Save"` that name a thing instead of a place. Freefall's own safety check is outside Mahoraga's reach, and uses the model set in Freefall, if there is one.
- **It ends at once** on Stop, on a steering message, and when the person changes the choice. The choice is checked before every step and every request to the model.
- **Limits:** `LIMITS` in that file, for steps, working time and cost by Pi's prices. They are checked between steps, so a step is never cut in half. At a limit the model may only report. One more try ends the job.
- **The result does not rest on the model's word.** It has the report, marked as text that may quote the screen, and Mahoraga's own count of what ran. If it says "Done" but took no step, or every acting step failed or was refused, the row says only "Screen work".
- **A model that is gone, cannot see pictures or fails is named,** with what the person can do. No other model takes over.

## What is saved

Pi saves each step in the thread's session file: tool name, input, status and output. Surfaces, marks, words and counts are **not** saved. They are worked out again each time from the step, so live and reopened threads agree, and a better rule also improves old threads.

Two things are added to a step's saved result, because they could not be worked out later:

- `screenMode`, as above, and for `screen_do` and `screen_task` whether the look right after confirmed it (`modeConfirmed`)
- `nestedOutputs`: the replies of screen steps that ran inside a script, up to 32 KB, since Pi keeps only their input, status and error

## What the layer does not cover

- **The Terminal panel is yours, not the agent's.** Commands you type there are not steps. They are not checked, marked or counted.
- **It is a check, not a sandbox.** Once a command runs, the layer does not see what it does.
- **A mode picked in Freefall's own menu is not noticed at once.** Freefall does not announce it. Until the next look or failed step, an action is still checked by the old mode, so a click can run without a question. The row does not hide it. Asking Freefall before each step is issue #132.
- **"Cannot be undone" is a list of known cases.** For the shell it knows commands such as `rm` and `git push`. A step without the mark may still be hard to undo.
- **Git's own settings are trusted in the thread's folder.** `git diff` or `git status` there counts as a read, though that project's Git settings can name a program for Git to start.
- **It trusts the name `freefall`.** An MCP server the person adds under that name is treated as the screen.
- **One level covers every thread.** It is an app setting, not a thread setting.
- **Mahoraga's and Pi's settings have a tripwire, not a wall.** The extra question comes only when a step names the path plainly: in a command, or in one of the arguments in `PATH_KEYS` (`own-settings.ts`), such as `path`, `destination` and `source`. A command that builds the path from a variable, a script that writes there, or a tool that calls its argument something else, is not caught. It also asks when nothing would change, as when an MCP tool only reads a file there or a command runs a script kept there. A project's own `.pi/settings.json` is not covered.
- **Lowering the level does not take back a yes.** A yes given earlier still covers that kind of step until the person's next message, unless the level is lowered to Talk, which refuses everything.

## Changing it

**A new Freefall tool:** add it to `SCREEN_LOOK_TOOLS` or `SCREEN_ACT_TOOLS` in `contracts/screen-tools.ts` and give it words in `screen-words.ts`. Until then it needs Drive, and its row says "Screen step". If it needs a model of its own, add it to the rules in `electron/freefall/extension.ts` that say when it is offered.

**A new Freefall line that only draws:** add it to `DRAWS` in `contracts/screen-tools.ts`. Until then it needs the level of the mode.

**A new surface,** for example a browser:

1. Add it to `SURFACES` in `contracts/mahoraga.ts`. That is a `contract:` change, so the other person reviews it.
2. Teach `surfaceOf` its tool names.
3. Give its tools a kind in `classifyToolCall`. Treat anything unknown as needing more permission.
4. Say what cannot be undone in `undoMarkOf`. To show a count in the thread header, add it to `countSurfaces` and to the list in `src/features/threads/chat-header-actions.tsx`.
5. If its tools can come and go, register and unregister them the way `electron/freefall/extension.ts` does.

The permission question, the thread row and the saved history then work without changes.

## Tests to read

In `apps/desktop/tests`:

- `unit/tool-surface.spec.ts`, `unit/mahoraga-surface.spec.ts` and `unit/mahoraga-levels.spec.ts`: the rules
- `unit/mahoraga-extension.spec.ts`: the check on each step
- `unit/mahoraga-yes-lasts.spec.ts`: how long a yes lasts, on the real Pi
- `core/mahoraga-levels.spec.ts`: the questions in the app, at Look and at Drive
- `core/mahoraga-scheduled-yes.spec.ts`: a scheduled run that nobody answers, and one that gets its yes
- `unit/freefall-host.spec.ts` and `core/freefall-reconnect.spec.ts`: Freefall on another port, and connected again after a failure
- `unit/freefall-extension.spec.ts` and `core/freefall-offered-tools.spec.ts`: which screen tools the model is offered
- `unit/stopped-screen.spec.ts` and `core/mahoraga-freefall-stopped.spec.ts`: Freefall was stopped, and the person lets it continue
- `unit/lost-screen.spec.ts` and `core/freefall-lost.spec.ts`: the chat says that the screen is lost
- `unit/screen-work.spec.ts` and `core/screen-model.spec.ts`: another model works the screen
- `core/mahoraga-stale-screen-mode.spec.ts`: Freefall changes its mode on its own, in the app
- `unit/undo-mark.spec.ts`, `unit/screen-words.spec.ts` and `core/mahoraga-undo-mark.spec.ts`: marks and words, and a script that clicks while the screen is not connected
- `core/mahoraga-mvp-walkthrough.spec.ts`: all three surfaces in one thread, then again after a restart
