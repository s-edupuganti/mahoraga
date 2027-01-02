# Using Mahoraga

## First launch

Setup has four short parts. You can skip it, and open it again from **Settings > General > Open setup**.

1. **Choose a folder.** This is where the agent starts working. It is a starting point, not a fence: the permission level decides what the agent may change.
2. **Connect a model.** Paste an API key: a secret code that lets Mahoraga use your account with an AI provider, who may charge for usage. **Get a key from …** opens the provider's page for it. Mahoraga tries the key before saving it. Some providers also offer a sign-in. Providers that are not in the list are in **Settings > Providers**.
3. **Let it use your screen (optional).** This needs [Freefall](https://github.com/walidboulanouar/freefall), a separate free app. If you do not have it, press **Install Freefall**: Mahoraga downloads version 0.3.2, checks that it is the exact file they published, and puts it in Applications. It never replaces a copy you already have; if yours is older, setup asks you to update it. After an update, macOS may need you to turn its permissions off and on again. Apple has not checked Freefall, and installed this way macOS does not warn you about that. Setup shows whether macOS has allowed it Screen Recording and Accessibility, and opens the right settings page. You also pick how it works: **Drive** (recommended) uses your real mouse and keyboard while it works, and Esc twice stops it; **Background** leaves them to you, but does not work in every app. Mahoraga sets Freefall up for you, so you never have to open it. If you have not used Freefall before, it is set to a model on this Mac: it sends nothing itself, and pictures of your screen go only to the model you connect in Mahoraga. Your agent then does the clicking and typing itself. It can also hand Freefall a whole screen task, but only once that model is installed on this Mac.
4. **Choose a permission level.** You can change it later.

### Claude

Mahoraga needs an Anthropic API key to use Claude. Keys are billed separately from a Claude plan. Anthropic does not let other apps offer Claude sign-in without its approval, so there is no such button.

Anthropic keeps a conversation in memory for up to an hour after its last use, so that the next answer starts sooner. An agreement with Anthropic to keep no data does not cover this. To turn it off, set `compat.supportsMessageThreads` to `false` for `anthropic` in Pi's `models.json`.

## Permission levels

Choose the level in setup or in **Settings > General**. A change applies from the agent's next step, in every chat. New installs start at **Drive**, which still asks every time before steps it recognises as deleting, publishing or sending something. The message box always shows the level, and pressing it lets you change it there. Wherever you change it, going up to **Drive** takes a second press.

| Level | Adds                                                                    |
| ----- | ----------------------------------------------------------------------- |
| Talk  | Chat only. Files, commands, the screen and every other tool are blocked |
| Look  | Reading files, commands that only read, and seeing your screen          |
| Point | Pointing things out on your screen                                      |
| Write | Changing files, running other commands, and other tools                 |
| Act   | Clicking and typing in apps in the background                           |
| Drive | Taking over your mouse and keyboard                                     |

When a step needs more than your level, the agent stops and asks. The question names the step and the level it needs. For a change to a file, it shows the new text, and when only a part changes, also the text that goes. Press **Confirm** for yes or **Cancel** for no. If the step is long, scroll to its end first. In the sidebar, a **?** stands beside a thread that waits for your answer.

- **Yes** covers steps of that kind until your next message, also one you queued or one from another thread. Files and commands are one kind of step; other tools need their own yes. A command that takes a picture of the screen, or clicks in another app, is a kind of its own.
- **Yes to a screen step** also covers screen steps that need less: after a yes to a click, pointing does not ask. It covers no files, commands or other tools. When you hand Freefall a whole screen task, one yes covers the whole job.
- **No** stops that step. The agent is told, and carries on without it.
- **If the run ends first,** nobody said yes or no. The question says **This question has ended. No answer was taken.**, and the step does not run.
- At **Talk** there is no question. The step is blocked, and the agent is not offered the screen at all. If you go down to Talk while a question is open, the question stays, but a yes no longer runs the step, and the steps waiting behind it are blocked.

### Commands that use the screen

A command can also click, type or take a picture of the screen, without Freefall. macOS may then ask you to give Mahoraga new permissions, which it does not need. The agent is told not to do this. If the screen is not connected, it should do the rest of the job and tell you what it left out.

If it tries anyway, a command known to click, type or change something in another app needs **Drive**, and one that captures the screen needs **Write**. At those levels it runs without a question. This goes by known commands, so it can miss one.

### Steps that always ask

A step that deletes, publishes or sends something asks **every time, at every level from Look to Drive**. A yes covers only that one step. Examples are `rm`, `git push`, throwing away uncommitted changes, posting to GitHub, and an email tool. Running a script file with `bash` or `sh` asks too, because Mahoraga does not look inside the file. The question says what the step does.

- For commands, this works from a list of known ones. For other tools it goes by the tool's name and what its maker says about it, so it can miss one, or ask when nothing would be lost.
- Changing a file does not count as deleting it.
- Clicking and typing on the screen do not ask at Drive, unless a click may repeat an earlier one or its target may be gone. Freefall has its own question before it sends, deletes or pays there.

A step that may change Mahoraga's or Pi's own settings also asks **every time, at every level from Look to Drive**, and a yes covers only that one step. It goes by the folder, `~/.pi/agent` or Mahoraga's own: any command that names a file there asks, unless it is known to only read. So running a script of a skill you keep there asks too.

### Scheduled tasks

Tasks run only while Mahoraga is open, not after you quit it. If a task was due meanwhile, it runs once as soon as you open Mahoraga again, however often it was missed. A paused task does not.

What you write in the form of a task is there again the next time you open it, also after a restart, until you save it or empty it.

A scheduled task may run while you are away. When one of its steps needs a yes:

1. You get a notification that names the task. Click it to open the thread and answer. It follows your settings in **Settings > Notifications**, and does not come when you already have that thread in front of you.
2. The question waits up to **10 minutes**. A yes or a no in that time works as usual.
3. With no answer the question ends and the step does not run. Its row says **Nobody answered**. The agent finishes what it can and tells you what it could not do.

After one question goes unanswered, the rest of that run does not ask again: every later step that needs a yes is skipped for the same reason. The task's next run asks again. When you write in the thread yourself, its questions wait for you without a limit.

### What the levels do not do

- They are a check on each step, not a sandbox. A command you allow can do anything your Mac account can do.
- The check on Mahoraga's own settings sees a path written in a command, or given to another tool under a usual name such as `path` or `destination`. It does not see one that a script builds or reaches by itself.
- The 10 minutes are for the scheduled run itself. A question in another thread that it started waits until you answer.

## Another model for the screen

One model does everything, unless you choose otherwise. To give the screen to another one, go to **Settings > Models > Screen model**, or open **Use a different model for the screen (optional)** in setup once a model is connected. Only connected models that can see pictures are in the list.

- **Who gets the pictures.** Pictures of your screen then go to the company of the screen model. Your chat's model hands over the job in words and gets a short written report back, never a picture.
- **What stays the same.** Your level, the questions, the rows in the thread, and Stop. A message you send with <kbd>⌘</kbd> <kbd>Enter</kbd> ends the screen work at once.
- **Limits.** One job ends after 40 steps, 10 minutes of work or $2, whichever comes first. The time you take to answer a question does not count. The agent then tells you what was done.
- **If that model is not connected,** the screen work does not run and the agent says so. Mahoraga never gives the pictures to another model instead.
- **To go back,** press **Same as chat**.

If you once gave Freefall an AI company of its own in Freefall's settings, Freefall may still use that one for its own safety check.

## While the agent is working

- **Send more.** Press <kbd>Enter</kbd>, and your message waits above the message box until the agent is done. **Send now** gives it to the agent after its current step. **Edit** and **Delete** change it or take it back.
- **Stop.** Press the square button, or <kbd>⌘</kbd> <kbd>.</kbd>, also while you type a message.
- **Messages left over.** Messages that still wait when you press Stop, or when Mahoraga closes, stay in the list, marked **Not sent, because the agent was stopped or Mahoraga closed. Send it or delete it.** They wait until you press **Send** or **Delete**. If Mahoraga does not know whether one was sent, it says so: check the thread before you send it again. Until none is left, the sidebar shows a small letter beside the thread's title.

## Reading a thread

- **chat, shell, screen** say what kind of step it was. The thread header counts the shell and screen steps.
- **cannot be undone** marks steps such as deleting a file or clicking something live. It is a warning, not a promise that every other step can be reversed.
- A step that was held back says why: **You said no**, **Not allowed at Talk**, **Nobody answered**, or **Not run** with the reason.
- **No result was saved for this step** means that nobody knows whether it ran. Check before you have it done again.
- A screen step that Freefall refused reads **Not done**.
- **Reopen Freefall to continue** shows under a screen step when Freefall has been stopped. See [If something is wrong](#if-something-is-wrong).
- **[image: …]** stands for a picture in an answer. Mahoraga does not load it by itself. If it is a link, press it to open the picture.
- To go back to an earlier point, type `/tree` in the message box. **Thread history** opens: pick a point and go on from there. What came after it stays in the history.

## Where your data is

| What                                      | Where                                      |
| ----------------------------------------- | ------------------------------------------ |
| App settings, your level, scheduled tasks | `~/Library/Application Support/Mahoraga`   |
| Threads                                   | `~/.pi/agent/sessions`                     |
| Screen pictures the agent took            | Beside the thread, in a `.captures` folder |
| API keys and sign-ins                     | `~/.pi/agent/auth.json`                    |

- Threads, keys and skills are shared with the `pi` command-line tool if you use it.
- If `pi` goes on with a thread that is open in Mahoraga, your next message here goes on from there. If it has no answer yet, or went to another branch, Mahoraga tells you first and sends nothing.
- Keys are saved in a plain file for now, not in the Mac keychain.
- What you type, and what the agent reads or sees, is sent to the AI provider you chose. That includes pictures of your screen when it looks. If you chose another [screen model](#another-model-for-the-screen), the pictures go to that company.

## Shortcuts

**Settings > Keyboard shortcuts** has this list too. <kbd>⌃</kbd> is Control, <kbd>⌥</kbd> is Option and <kbd>⇧</kbd> is Shift.

| Shortcut                                                 | Does                                                                    |
| -------------------------------------------------------- | ----------------------------------------------------------------------- |
| <kbd>⌘</kbd> <kbd>N</kbd>                                | Start a new thread                                                      |
| <kbd>⌘</kbd> <kbd>K</kbd>                                | Search chat titles, folders and actions, like **Search** in the sidebar |
| <kbd>⌘</kbd> <kbd>P</kbd>                                | Open a file in the current folder                                       |
| <kbd>⌘</kbd> <kbd>F</kbd>                                | Find in the thread                                                      |
| <kbd>⌃</kbd> <kbd>Tab</kbd>                              | Switch between recent threads                                           |
| <kbd>⌘</kbd> <kbd>1</kbd> to <kbd>9</kbd>                | Jump to a thread in the sidebar                                         |
| <kbd>⌘</kbd> <kbd>,</kbd>                                | Open settings                                                           |
| <kbd>⇧</kbd> <kbd>⌘</kbd> <kbd>N</kbd>                   | Open a new window                                                       |
| <kbd>⌘</kbd> <kbd>B</kbd>                                | Show or hide the sidebar                                                |
| <kbd>⌥</kbd> <kbd>⌘</kbd> <kbd>B</kbd>                   | Show or hide the side panel                                             |
| <kbd>⌘</kbd> <kbd>J</kbd>                                | Show or hide the terminal                                               |
| <kbd>⌘</kbd> <kbd>R</kbd>                                | Show or hide the Review tab                                             |
| <kbd>⌘</kbd> <kbd>T</kbd>                                | Open a new tab in the side panel, or another terminal if you are in one |
| <kbd>⌃</kbd> <kbd>1</kbd> to <kbd>9</kbd>                | Switch to a tab in the side panel                                       |
| <kbd>⌘</kbd> <kbd>W</kbd>                                | Close the side panel tab you are in. Anywhere else it closes the window |
| <kbd>⇧</kbd> <kbd>Enter</kbd>                            | Start a new line in your message                                        |
| <kbd>Enter</kbd> while the agent is working              | Let your message wait until the agent is done                           |
| <kbd>⌘</kbd> <kbd>Enter</kbd> while the agent is working | Send it now: the agent reads it after its current step                  |
| <kbd>⌘</kbd> <kbd>.</kbd> while the agent is working     | Stop the agent                                                          |

## Logs

Each run of the app writes a log to `~/Library/Logs/Mahoraga/`. Settings > General > **Open log folder** takes you there. The newest file is the run you have open now, and files older than two weeks are removed.

It has one line per event: the version, the level, how a model was connected, each step's name, decision and outcome, Freefall's state, and errors in the provider's own words. It leaves out your messages, the commands and files in a step, and keys. Read it before you send it to someone: it has your folder names, and an error can quote more than we expect.

## If something is wrong

- **No answer came.** The chat says why in one line, for example that the provider did not accept your key or could not be reached. If your key was not accepted, **Open Providers** takes you to it. **Send again** sends the same message with its pictures in its own place, also after a restart. When your account cannot use the model, **Switch to … and send again** does that with another one. If the chat has gone on since, for example in another window, nothing is sent and the chat says so. If the agent had already begun a step for it, write what should happen next instead. **Details** shows what the provider sent, without keys.
- **The agent cannot use the screen.** If a line above the message box says why, use its button. It goes away when the screen is back, and × hides it in that chat until the screen is lost again. Otherwise go to **Settings > General > Open setup** and look at the Freefall part. macOS may need you to quit and reopen Freefall after you allow it.
- **It says Freefall is in practice mode.** Go to **Settings > General > Open setup** and choose **Turn on Drive**.
- **Every screen step says Not done.** Freefall was most likely stopped, with Esc twice or its Stop button. It listens for Esc twice within a second in every app, Mahoraga included. When you want it to go on, press **Reopen Freefall to continue** under the newest refused step, then tell the agent to go on. It closes Freefall and opens it again in the same mode. Mahoraga never does this by itself, and the agent is told not to. If the connection drops, the button returns when the same Freefall reconnects. After restarting Mahoraga, use Setup to check Freefall instead of repeating a step to get the button back.
- **Freefall is closed.** After your next message the chat says so and offers **Open Freefall**. If you closed it on purpose, press ×: everything except the screen still works.
- **The level cannot be changed.** Mahoraga was started with `MAHORAGA_LEVEL` set. Restart it without that.
- **Freefall is open but not connected.** Freefall does not always connect again by itself after you quit and reopen it. Press **Restart Freefall** above the message box, or in **Settings > General > Open setup**: it closes Freefall and opens it again in the same mode. Mahoraga never restarts it by itself. When it connects, open chats can use the screen again.
- **It opened with empty settings.** Builds from before the rename kept settings in `~/Library/Application Support/pi`. That folder is still there and untouched, and your threads are not affected.
