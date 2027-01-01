# How Mahoraga works

This covers what Mahoraga adds. The desktop app underneath is pi-gui's, described in [architecture.md](architecture.md).

## The three parts

```text
Mahoraga.app (Electron, from pi-gui)
  ├─ Pi, the agent           a package, run in the app's main process
  │    └─ Mahoraga extension checks every tool call before it runs
  └─ Mahoraga Screen.app     sees and acts on the screen, over MCP
```

Pi runs the agent. We do not fork it: our code joins through Pi's own extension hooks. Mahoraga Screen is a small helper app inside Mahoraga.app with the screen driver ([cua-driver](https://github.com/trycua/cua)) in it. On an older macOS, or when somebody asks for it, a separate app, Freefall, takes its place: see [what uses the screen](#what-uses-the-screen).

## Where our code is

| Path                                                             | What it does                                                           |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `apps/desktop/contracts/mahoraga.ts`                             | The types both sides build against: levels, surfaces, Freefall's state |
| `apps/desktop/electron/mahoraga/`                                | The level check, screen modes, saved screen pictures                   |
| `apps/desktop/electron/freefall/`                                | Finds, opens and watches Freefall, and registers its tools             |
| `apps/desktop/src/features/setup/`                               | First-launch setup                                                     |
| `apps/desktop/src/features/settings/permission-level-picker.tsx` | The level picker, used in setup and Settings                           |
| `apps/desktop/contracts/tool-surface.ts`                         | Whether a tool counts as chat, shell or screen                         |

## What happens on each step

This is the short version. [One layer over chat, the terminal and the screen](chat-shell-and-screen.md) covers how the three are joined, and how to add another.

1. Pi is about to run a tool, and the extension's `tool_call` hook runs first (`electron/mahoraga/extension.ts`).
2. `classifyToolCall` gives the call a surface (chat, shell or screen) and a kind: read, observe, point, write, act or drive.
3. If it may change Mahoraga's or Pi's own settings, it is treated as needing Drive (`electron/mahoraga/own-settings.ts`).
4. `decide` compares the kind with the current level and answers allow, ask or block.
5. A step that deletes, publishes or sends (`electron/mahoraga/every-time.ts`), or that may change those settings, is asked about even when the level allows it.
6. For ask, the person sees one question. A yes is remembered until their next message, for that kind of step on that surface, and on the screen for lesser steps too. It is never remembered for steps that delete, publish or send and for settings changes.

Two rules keep this on the safe side:

- **Unknown means more permission, not less.** A bash command counts as a read only if every part of it is on a short list of reading commands. An unknown tool counts as a write, and an unknown screen tool as Drive.
- **Freefall's mode decides what a screen action is.** The same tool points in guide mode (where Freefall refuses clicks), acts in background mode, or drives the real mouse in drive mode. When a step may have changed the mode, it counts as unknown, so as Drive, until Freefall reports it again.

### What the levels do not stop

The levels keep an agent honest: every step it takes with its tools goes through this check. They are no wall against a program that runs as the same person. Such a program can change any file that person can, Mahoraga's own included.

- **Mahoraga's own folder**, where the level is saved, is asked about every time. A step that names it asks at every level from Look to Drive, unless it is known to only read, and at Talk it is blocked. The check goes by the path in the step. It does not see one that a script puts together by itself.
- **The level is saved in one place, on purpose.** Whatever can change that place can change a second one too. And after a crash or a restored backup the two could differ, and then lower someone's level for no reason they can see.
- **The packaged app does not start while another program can control its window** (`electron/platform/remote-control.ts`). Started that way, its questions could be answered and its level changed from outside. Only a run from source and a [test build](../apps/desktop/README.md#test-builds) allow it.

## What uses the screen

`chooseScreenDriver` in `electron/application/built-in-screen-driver.ts` decides once, when the app starts. Everything else follows its answer: what is started and offered to the agent, Setup, the level texts and the notices.

| When                                           | What uses the screen      | `because` in the log |
| ---------------------------------------------- | ------------------------- | -------------------- |
| `MAHORAGA_SCREEN_DRIVER=builtin`               | The driver in Mahoraga    | `asked-for`          |
| `MAHORAGA_SCREEN_DRIVER=freefall`              | Freefall                  | `asked-for`          |
| Windows, Linux, or a Mac without Apple silicon | Freefall, if there is one | `other-system`       |
| A macOS older than the helper is for           | Freefall                  | `older-macos`        |
| Anything else, also with another word          | The driver in Mahoraga    | `default`            |

The log says it in the line `screen-driver.chosen`. A driver that is missing, refused or not allowed yet says so itself. Mahoraga never goes over to Freefall for that reason, because nobody would know which of the two acts.

Somebody whose Freefall was installed and set up reads once, at the first start with the driver inside Mahoraga, what is new (`src/features/setup/new-driver-notice.tsx`). Whether that is so is only read, from Freefall's own settings. Freefall is not opened, asked or changed. Its mode stays in its settings and counts for nothing here: it is not turned into a level, because only the person changes their level.

## Freefall

`freefall mcp` passes calls on to the running Freefall app. Without that app it would capture the screen itself, under Mahoraga's macOS permissions. So the tools are offered only while Freefall is connected. Some are left out when they could not work: see [which screen tools the agent is offered](chat-shell-and-screen.md#which-screen-tools-the-agent-is-offered).

The tools are registered in memory. The person's own `mcp.json` is never written, and a server named `freefall` there wins over ours.

Such a server is the person's own, so Pi starts it also while the driver inside Mahoraga uses the screen. Its tools stay screen steps with the same levels. But Mahoraga does not open the Freefall app then. If it is closed, that server takes its pictures itself, under Mahoraga's permission for Screen Recording.

## Screen pictures

Only the newest screen picture goes to the model. Older ones are saved beside the session file, and a line of text with the path takes their place. That keeps long threads from filling the model's context.

## Settings for development and tests

| Variable                      | Effect                                                                                                                                                                  |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MAHORAGA_LEVEL`              | Sets the level and locks the picker                                                                                                                                     |
| `MAHORAGA_SETUP=1`            | Shows setup in automated runs, which skip it otherwise                                                                                                                  |
| `MAHORAGA_FREEFALL_APP`       | The Freefall app to use. Automated runs ignore the real one unless it is set                                                                                            |
| `MAHORAGA_SCREEN_DRIVER`      | `freefall` goes back to Freefall, and `builtin` asks for the driver inside Mahoraga also where it is not the default: see [what uses the screen](#what-uses-the-screen) |
| `MAHORAGA_SCREEN_HELPER_PATH` | The screen helper to start. It counts only in a run from source, and in an automated run of the packed app when it names the helper inside that app                     |
| `PI_APP_USER_DATA_DIR`        | Uses another data folder, so a test leaves your own alone                                                                                                               |

A run that a test starts or Playwright drives makes the same choice, but never reaches the helper's macOS permissions. It gets a stand-in (`electron/application/built-in-screen-driver.ts`). It gets no screen helper either, unless `MAHORAGA_SCREEN_HELPER_PATH` names one.

The screen helper (`resources/screen-helper.swift`) takes commands only from Mahoraga itself. They have to come over its standard input, from the process that started it. That process has to be the main program of the app the helper is in, with its signature intact. If the helper is signed with a certificate, the app needs the same one. Everything else is refused with a reason, also when macOS gives no answer.

So the packed helper refuses a run from source. `node apps/desktop/scripts/build-screen-helper.mjs --from-source` builds one at `apps/desktop/build/native/from-source/Mahoraga Screen.app`, where a run from source looks for it. It takes commands from the Electron in the same checkout, and from nothing else. Until it is built, Setup and the thread say how to build it.

The helper runs only for a thread that uses the screen (`electron/screen-driver/extension.ts`). Until then the agent has one screen tool, `start_session`. When it is called, Pi starts the helper and connects, and the other tools come with the agent's next reply. The helper ends with the thread's session.

`electron/screen-driver/host.ts` keeps one state for the whole app, and the thread and Setup both read it: the driver is missing, needs a newer macOS, refused to start, lacks a permission, or is ready. The helper is asked when a thread first uses the screen, when Setup looks, and after a step that was ended or could not be sent. While the driver cannot work, each step says what is wrong and what to do, and nothing is started. The helper's own reason is only in the log (`screen-driver.permissions`). An answer that does not come changes nothing. When a permission has changed, every thread that uses the screen gets a new driver, because a running one may not see the change. Nobody is told of a change until one of these looks.

The driver reads nothing while it works. So the helper reads for it and passes the commands on. When a step is cancelled, which is what Stop does, or when Mahoraga is gone, the helper ends the driver at once, and then itself. The step's row then says that it may have acted, and the next step starts a new helper. A step that Stop kept from being sent, because the new helper was still starting, says that instead. A driver that crashes, or gives no answer for two minutes, for example after the Mac slept, is said in the same place.

A driver that is ended like this cannot clean up, so the helper does it:

- It lets go of every mouse button and key that macOS reports as down. macOS does not say who holds them, so it does this only when the driver was ended in the middle of a step. It cannot while app control is off, and then the thread says that something may still be held down.
- It ends the browser that the driver started for itself, also after a crash of the driver, and removes that browser's folder if it was for one time only. It knows this browser because the driver started it. The person's own browser was not started by the driver, so it is left alone.

The driver does not get Mahoraga's environment, only the short list in `driverEnvironment` in the helper. Before it starts the driver, the packed helper also checks that itself and the driver are as they were signed, which takes about 20 milliseconds.

`apps/desktop/tests/core/mahoraga-mvp-walkthrough.spec.ts` walks through the whole product in one thread, with a stand-in model and a stand-in Freefall. It is the best place to see the parts working together.

## The screen helper in the package

The helper is `Contents/Helpers/Mahoraga Screen.app` in the packed app, with the pinned driver inside. It is built for macOS 15.4 and later, and `resources/screen-helper.Info.plist` is the only place with that number. macOS does not stop Mahoraga from starting it on an older one, but the helper's check of who started it gets no answer there. So Mahoraga compares the number itself: there Freefall is used, and somebody who asks for the driver reads that it needs a newer macOS.

When Setup asks for Screen Recording, the helper waits until macOS has answered, 3 seconds at most. Only then is Mahoraga on the list that Setup opens next.

The builds we install are signed without a certificate, so macOS can tell an app only by its exact contents. It files Screen Recording under Mahoraga, which changes with every update, so expect to allow that again each time. App control is filed under the helper, which stays the same until the helper or its driver changes. We have not tried this yet. Builds signed with one certificate kept both permissions when a newer one took the place of the older.

## Bringing in pi-gui's changes

Our history contains pi-gui's, so its later commits can be merged. `AGENTS.md` has the steps. This is why pi-gui's package names, folders and docs stay where they are: renaming them would make every import a conflict.
