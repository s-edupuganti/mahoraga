<img src="./apps/desktop/resources/icon.svg" alt="" width="96" height="96">

# Mahoraga

One Mac app where an AI agent can chat, run terminal commands and act on your screen, all in a single thread. You choose how much it may do before it has to ask you.

**Status:** early and private. It runs on our own Macs from source. There is no public download yet.

> **Mahoraga is built on [pi-gui](https://github.com/minghinmatthewlam/pi-gui) by Matthew Lam and its contributors.** The desktop app underneath, with its threads, composer, terminal, review tab and settings, is their work, used under the MIT licence. [What is ours and what is not](#what-is-ours-and-what-is-not) has the details.

## What it does

- **One thread for everything.** Each step is marked chat, shell or screen, and the header counts the shell and screen steps.
- **A permission level you choose.** The agent asks before any step above your level, and says what it wants to do.
- **Screen control.** With [Freefall](https://github.com/walidboulanouar/freefall) installed, the agent can see your screen, point at things, and click or type if you let it.
- **Marks on steps that cannot be undone,** such as deleting a file or clicking a live button.
- **Threads that last.** Quit, reopen, and the thread and its steps are still there.
- **Your choice of model.** Paste an API key, which is tested before it is saved, or sign in where the provider allows it.

## Permission levels

Each level can do everything the one before it can. New installs start at **Drive**, which still asks every time before steps it recognises as deleting, publishing or sending something. It cannot recognise them all, such as a delete inside a script.

| Level     | What the agent may do without asking                    |
| --------- | ------------------------------------------------------- |
| Talk      | Chat only. Everything else is blocked, not asked about  |
| Look      | Read files, run commands that only read, see the screen |
| Point     | Point things out on the screen                          |
| Write     | Change files, run other commands, use other tools       |
| Act       | Click and type in apps in the background                |
| **Drive** | Take over your mouse and keyboard                       |

At every level above Talk, the agent asks each time before a step that deletes, publishes or sends something, or that may change its own settings.

The levels are a check on each step, not a sandbox. [Using Mahoraga](docs/using-mahoraga.md#what-the-levels-do-not-do) explains the limits.

## Run it

You need a Mac with Apple silicon and Node 22.19 or newer. Freefall is optional and needs macOS 14 or later.

```bash
corepack enable
pnpm install
pnpm dev
```

To build an app you can double-click, for your own Mac:

```bash
pnpm --filter @pi-gui/desktop run package:dir
open apps/desktop/release/mac-arm64/Mahoraga.app
```

The first launch helps you choose a folder, a model and a permission level, and allow screen access. [Using Mahoraga](docs/using-mahoraga.md) covers the rest.

## What is ours and what is not

Mahoraga joins three open-source projects, all under the MIT licence:

| Project                                                 | By                           | What it gives Mahoraga                                                        |
| ------------------------------------------------------- | ---------------------------- | ----------------------------------------------------------------------------- |
| [pi-gui](https://github.com/minghinmatthewlam/pi-gui)   | Matthew Lam and contributors | The desktop app this repo started from. Its code and history are in this repo |
| [Pi](https://github.com/earendil-works/pi)              | Earendil Works               | The agent itself: models, sessions and tools. Installed as a package          |
| [Freefall](https://github.com/walidboulanouar/freefall) | Freefall contributors        | Seeing and acting on the screen. A separate app, not included here            |

What we added:

- the permission levels, and the check on every step
- the join with Freefall, so screen steps share the thread with chat and shell steps
- the chat, shell and screen marks, the counts, and the "cannot be undone" mark
- first-launch setup, and testing an API key before it is saved
- Mahoraga's name, icon and own data folder

The repo began at pi-gui commit [`faf8edd`](https://github.com/minghinmatthewlam/pi-gui/commit/faf8edd6d7a7e3bf3c508d6f600a22d3821ac108), with every earlier commit and its author kept. We still bring in pi-gui's later changes, so its internal package names (`@pi-gui/…`) stay as they are. Some docs are also still pi-gui's. Its website and release setup are not here.

To see only what changed since then:

```bash
git diff --stat faf8edd6d7a7e3bf3c508d6f600a22d3821ac108 HEAD
```

## Documentation

- [Using Mahoraga](docs/using-mahoraga.md): setup, levels, the marks on steps, and where your data is kept
- [How Mahoraga works](docs/how-mahoraga-works.md): what we added to pi-gui, for developers
- [All docs](docs/README.md), with which are ours and which came with pi-gui
- [Contributing](CONTRIBUTING.md) and the [repo guidelines](AGENTS.md)

## Licence

[MIT](LICENSE). Copyright Matthew Lam (pi-gui), Sidharth Edupuganti and Sameer Hussain.
