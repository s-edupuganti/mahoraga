# Using Mahoraga

## First launch

Setup has four short parts. You can skip it, and open it again from **Settings > General > Open setup**.

1. **Choose a folder.** This is where the agent starts working. It is a starting point, not a fence: the permission level decides what the agent may change.
2. **Connect a model.** Paste an API key from your AI provider. Mahoraga tries the key before saving it. Some providers also offer a sign-in.
3. **Let it use your screen (optional).** You can chat without it. macOS has to allow two things, and setup shows whether it has:
   - **Screen Recording**, to see what is on your screen. macOS lists it as “Mahoraga”. With this on, commands that run in Mahoraga can take pictures of your screen too, without asking.
   - **App control**, to click and type for you. macOS lists it as “Mahoraga Screen”, a small helper inside the app. Before macOS 27 this page is called Accessibility.

   Each button asks macOS or opens the right page in System Settings. Pictures of your screen go only to the model you connect. This needs macOS 15.4 or later. On an older one, setup offers [Freefall](#freefall) instead.

4. **Choose a permission level.** You can change it later.

### Claude

Mahoraga needs an Anthropic API key to use Claude. Keys are billed separately from a Claude plan. Anthropic does not let other apps offer Claude sign-in without its approval, so there is no such button.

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

When a step needs more than your level, the agent stops and asks. The question names the step and the level it needs.

- **Yes** covers steps of that kind until your next message, also one you queued or one from another thread. Files and commands are one kind of step; other tools need their own yes. A command that takes a picture of the screen, or clicks in another app, is a kind of its own.
- **Yes to a screen step** also covers screen steps that need less: after a yes to a click, pointing does not ask. It covers no files, commands or other tools.
- **No** stops that step. The agent is told, and carries on without it.
- At **Talk** there is no question. The step is blocked, and the agent is not offered the screen at all. If you go down to Talk while a question is open, the question stays, but a yes no longer runs the step, and the steps waiting behind it are blocked.

### Commands that use the screen

A command can also click, type or take a picture of the screen by itself. Once Screen Recording is on for Mahoraga, macOS lets it take pictures. For clicking and typing, macOS may ask you to give Mahoraga itself a permission, which it does not need: only “Mahoraga Screen” does. The agent is told not to use the screen this way. If the screen is not connected, it should do the rest of the job and tell you what it left out.

If it tries anyway, a command known to click, type or change something in another app needs **Drive**, and one that captures the screen needs **Write**. At those levels it runs without a question. This goes by known commands, so it can miss one.

### Steps that always ask

A step that deletes, publishes or sends something asks **every time, at every level from Look to Drive**. A yes covers only that one step. Examples are `rm`, `git push`, throwing away uncommitted changes, posting to GitHub, and an email tool. The question says what the step does.

- For commands, this works from a list of known ones. For other tools it goes by the tool's name and what its maker says about it, so it can miss one, or ask when nothing would be lost.
- Changing a file does not count as deleting it.
- **No step on the screen asks at Drive**, also when a click sends, deletes or pays. Choose a lower level if you want to be asked. (Only Freefall has a question of its own there.)

A step that may change Mahoraga's or Pi's own settings also asks **every time, at every level from Look to Drive**, and a yes covers only that one step. It goes by the folder, `~/.pi/agent` or Mahoraga's own: any command that names a file there asks, unless it is known to only read. So running a script of a skill you keep there asks too.

### Scheduled tasks

A scheduled task may run while you are away. When one of its steps needs a yes:

1. You get a notification that names the task. Click it to open the thread and answer. It follows your settings in **Settings > Notifications**, and does not come when you already have that thread in front of you.
2. The question waits up to **10 minutes**. A yes or a no in that time works as usual.
3. With no answer the question closes and the step does not run. Its row says that nobody answered. The agent finishes what it can and tells you what it could not do.

After one question goes unanswered, the rest of that run does not ask again: every later step that needs a yes is skipped for the same reason. The task's next run asks again. When you write in the thread yourself, its questions wait for you without a limit.

### What the levels do not do

- They are a check on each step, not a sandbox. A command you allow can do anything your Mac account can do.
- The check on Mahoraga's own settings sees a path written in a command, or given to another tool under a usual name such as `path` or `destination`. It does not see one that a script builds or reaches by itself.
- The 10 minutes are for the scheduled run itself. A question in another thread that it started waits until you answer.

## Another model for the screen

One model does everything, unless you choose otherwise. To give the screen to another one, go to **Settings > Models > Screen model**, or open **Use a different model for the screen** in setup once a model is connected. Only connected models that can see pictures are in the list.

- **Who gets the pictures.** Pictures of your screen then go to the company of the screen model. Your chat's model hands over the job in words and gets a short written report back, never a picture.
- **What stays the same.** Your level, the questions, the rows in the thread, and Stop. A message you send with <kbd>⌘</kbd> <kbd>Enter</kbd> ends the screen work at once.
- **Limits.** One job ends after 40 steps, 10 minutes of work or $2, whichever comes first. The time you take to answer a question does not count. The agent then tells you what was done.
- **If that model is not connected,** the screen work does not run and the agent says so. Mahoraga never gives the pictures to another model instead.
- **To go back,** press **Same as chat**.

## Reading a thread

- **chat, shell, screen** say what kind of step it was. The thread header counts the shell and screen steps.
- **cannot be undone** marks steps such as deleting a file or clicking something live. It is a warning, not a promise that every other step can be reversed.
- A screen step that did not happen reads **Not done**, and its row says why.

## Where your data is

| What                                      | Where                                      |
| ----------------------------------------- | ------------------------------------------ |
| App settings, your level, scheduled tasks | `~/Library/Application Support/Mahoraga`   |
| Threads                                   | `~/.pi/agent/sessions`                     |
| Screen pictures the agent took            | Beside the thread, in a `.captures` folder |
| API keys and sign-ins                     | `~/.pi/agent/auth.json`                    |

- Threads, keys and skills are shared with the `pi` command-line tool if you use it.
- Keys are saved in a plain file for now, not in the Mac keychain.
- What you type, and what the agent reads or sees, is sent to the AI provider you chose. That includes pictures of your screen when it looks. If you chose another [screen model](#another-model-for-the-screen), the pictures go to that company.

## Shortcuts

| Shortcut                                                 | Does                              |
| -------------------------------------------------------- | --------------------------------- |
| <kbd>⌘</kbd> <kbd>K</kbd>                                | Search chats, folders and actions |
| <kbd>⌘</kbd> <kbd>P</kbd>                                | Open a file in the current folder |
| <kbd>Ctrl</kbd> <kbd>Tab</kbd>                           | Switch between recent threads     |
| <kbd>⌘</kbd> <kbd>1</kbd> to <kbd>9</kbd>                | Jump to a thread in the sidebar   |
| <kbd>⌘</kbd> <kbd>J</kbd>                                | Show or hide the terminal         |
| <kbd>⌘</kbd> <kbd>R</kbd>                                | Show or hide the Review tab       |
| <kbd>⌘</kbd> <kbd>⌥</kbd> <kbd>B</kbd>                   | Show or hide the workbench        |
| <kbd>Enter</kbd> while the agent is working              | Queue a follow-up                 |
| <kbd>⌘</kbd> <kbd>Enter</kbd> while the agent is working | Steer the current run             |

## Logs

Each run of the app writes a log to `~/Library/Logs/Mahoraga/`. Settings > General > **Open log folder** takes you there. The newest file is the run you have open now, and files older than two weeks are removed.

It has one line per event: the version, the level, how a model was connected, each step's name, decision and outcome, what uses the screen and how it is doing, and errors in the provider's own words. It leaves out your messages, the commands and files in a step, and keys. Read it before you send it to someone: it has your folder names, and an error can quote more than we expect.

## If something is wrong

- **The agent cannot use the screen.** The row of the step says why and what to do. Most often macOS has not allowed it: **Settings > General > Open setup** shows which of the two permissions is missing. After an update of Mahoraga, macOS may want to be asked again.
- **The agent is using the screen and should stop.** Press **Stop** on Mahoraga's small bar. The row then says that the step may have acted, because nobody knows how far it got.
- **The level cannot be changed.** Mahoraga was started with `MAHORAGA_LEVEL` set. Restart it without that.
- **It opened with empty settings.** Builds from before the rename kept settings in `~/Library/Application Support/pi`. That folder is still there and untouched, and your threads are not affected.

## Freefall

Mahoraga used to work the screen through [Freefall](https://github.com/walidboulanouar/freefall), a separate free app. Now it does that by itself. It still uses Freefall on a macOS before 15.4, and whenever you ask for it.

### Go back to Freefall

1. Quit Mahoraga.
2. In Terminal, run `open --env MAHORAGA_SCREEN_DRIVER=freefall -a Mahoraga`. If you run it from source, use `MAHORAGA_SCREEN_DRIVER=freefall pnpm dev`.

This counts for that one start. Opened the usual way, Mahoraga uses the screen by itself again.

### What is different without it

- **Freefall stays as it is.** Mahoraga does not open, change or remove it. The mode you chose is still there when you go back. If you use Freefall for nothing else, you can delete it.
- **Its mode no longer counts.** Only your level does. On **Background**, Freefall left your mouse and keyboard to you. Without Freefall the agent works in the background too, but at Drive it may take them over without asking. Choose **Act** to be asked first.
- **Its own questions are gone.** Freefall asked before it sent, deleted or paid on the screen. Now nothing asks there at Drive.
- **Esc twice does not stop it.** Use **Stop** on Mahoraga's small bar.
- **A server named `freefall` in your own `mcp.json` stays yours.** Mahoraga does not touch that file, so the server still starts with each chat, and its tools need the same levels as before. Take it out of the file if you do not want two ways to the screen.

### Set it up

If you do not have it, press **Install Freefall** in setup: Mahoraga downloads version 0.3.2, checks that it is the exact file its makers published, and puts it in Applications. It never replaces a copy you already have; if yours is older, setup asks you to update it. After an update, macOS may need you to turn its permissions off and on again. Apple has not checked Freefall, and installed this way macOS does not warn you about that. Setup shows whether macOS has allowed it Screen Recording and Accessibility, and opens the right settings page.

You also pick how it works: **Drive** (recommended) uses your real mouse and keyboard while it works, and Esc twice stops it; **Background** leaves them to you, but does not work in every app. Mahoraga sets Freefall up for you, so you never have to open it. If you have not used Freefall before, it is set to a model on this Mac: it sends nothing itself, and pictures of your screen go only to the model you connect in Mahoraga. Your agent then does the clicking and typing itself. It can also hand Freefall a whole screen task, but only once that model is installed on this Mac. One yes then covers the whole job.

If you once gave Freefall an AI company of its own in Freefall's settings, Freefall may still use that one for its own safety check.

### If something is wrong with Freefall

- **The agent cannot use the screen.** If a line above the message box says why, use its button. It goes away when the screen is back, and × hides it in that chat until the screen is lost again. Otherwise go to **Settings > General > Open setup** and look at the Freefall part. macOS may need you to quit and reopen Freefall after you allow it.
- **It says Freefall is in practice mode.** Go to **Settings > General > Open setup** and choose **Turn on Drive**.
- **Every screen step says Not done.** Freefall was most likely stopped, with Esc twice or its Stop button. It listens for Esc twice within a second in every app, Mahoraga included. When you want it to go on, press **Reopen Freefall to continue** under the newest refused step, then tell the agent to go on. It closes Freefall and opens it again in the same mode. Mahoraga never does this by itself, and the agent is told not to. If the connection drops, the button returns when the same Freefall reconnects. After restarting Mahoraga, use Setup to check Freefall instead of repeating a step to get the button back.
- **Freefall is closed.** After your next message the chat says so and offers **Open Freefall**. If you closed it on purpose, press ×: everything except the screen still works.
- **Freefall is open but not connected.** Freefall does not always connect again by itself after you quit and reopen it. Press **Restart Freefall** above the message box, or in **Settings > General > Open setup**: it closes Freefall and opens it again in the same mode. Mahoraga never restarts it by itself. When it connects, open chats can use the screen again.
