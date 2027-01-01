# Mahoraga

Mahoraga is a standalone Mac app that brings chat, a terminal and screen control into one thread. You decide when the AI agent can act on its own and when it has to ask.

![Mahoraga connects a model, fixes a ZIP code bug in the terminal, then checks out with 02139 in a local camera shop.](docs/assets/mahoraga-demo.gif)

_Concept demo._

Mahoraga includes the [Pi](https://github.com/earendil-works/pi) coding agent, so you don’t need to install Pi separately.

We forked [pi-gui](https://github.com/minghinmatthewlam/pi-gui) by Matthew Lam and contributors, who built the chat, terminal and review tab. We added permission levels and screen control, which uses [cua-driver](https://github.com/trycua/cua) inside the app.

## Run it on your Mac

For now, you’ll need to run Mahoraga from source. On a Mac with Apple silicon, install Git, Node.js 22.19 or later and [pnpm](https://pnpm.io/installation) 10.25.0.

```sh
git clone https://github.com/s-edupuganti/mahoraga.git
cd mahoraga
pnpm install --frozen-lockfile
node scripts/ensure-electron.mjs
node apps/desktop/scripts/build-screen-helper.mjs --from-source
pnpm dev
```

The fourth step builds the helper for screen control, once. It needs Apple’s command line tools. Without it everything except the screen works.

On first launch, pick a project folder and connect a model. Setup offers OpenAI, Google, OpenRouter and Anthropic. Use your own API key or sign in if your provider supports it. You’ll find more providers in **Settings → Models**.

**New installs start at Drive.** The agent can edit files and run commands without asking first. If you enable screen control, it can also use your mouse and keyboard. Choose **Look** in setup if you’d like to approve edits first.

Screen control is optional and requires macOS 15.4 or later. In setup, allow the two permissions it needs, Screen Recording and App control. While the agent uses your screen, Mahoraga shows a small bar with a **Stop** button. On an older macOS, setup offers [Freefall](docs/using-mahoraga.md#freefall), a separate app, instead. You can also ask for Freefall with `MAHORAGA_SCREEN_DRIVER=freefall`.

<details>
<summary>Build Mahoraga.app for your Mac</summary>

```sh
pnpm --filter @pi-gui/desktop run package:dir
open apps/desktop/release/mac-arm64/Mahoraga.app
```

</details>

## Permission levels

> Checkout won’t accept `02139`. Can you look at the error in my browser and find the ZIP code check in this repo?

With screen access enabled, **Look** lets the agent inspect the page and read the code. Say it finds that the form converts `02139` to the number `2139`.

> Keep ZIP codes as strings. Add a test for `02139` and run it.

Now the agent needs your approval to edit the files. Press <kbd>⌘</kbd> <kbd>R</kbd> to review the diff.

The level you choose in **Settings → General** applies to the next step in every chat. Each row shows what the next level adds.

| Level | What the agent can do without asking                    |
| ----- | ------------------------------------------------------- |
| Talk  | Chat only. All tools are blocked.                       |
| Look  | Read files, run read-only commands and see your screen. |
| Point | Point to something on your screen.                      |
| Write | Edit files, run other commands and use other tools.     |
| Act   | Click and type in supported apps in the background.     |
| Drive | Use your mouse and keyboard.                            |

Above Talk, Mahoraga asks before the agent goes beyond your level. Your approval can cover similar steps until your next message.

Even at Drive, Mahoraga asks every time it recognises a step that deletes files, publishes something, sends a message or changes its own settings. For example, approving one `git push` won’t approve the next one. Steps on the screen are different: at Drive none of them asks, so a click there can send, delete or pay at once.

These checks [have limits](docs/using-mahoraga.md#what-the-levels-do-not-do). Mahoraga can miss actions hidden inside scripts, and a command you approve can affect files outside your project folder.

## Where your data goes

Your model provider receives your messages and any file contents the agent reads. Screenshots go to the model you [choose for screen work](docs/using-mahoraga.md#another-model-for-the-screen). Mahoraga also saves them in a `.captures` folder beside the thread on your Mac.

Pi stores API keys in plain text in `~/.pi/agent/auth.json`. [See where Mahoraga stores your data](docs/using-mahoraga.md#where-your-data-is).

## Working on Mahoraga

We started from pi-gui commit [`faf8edd`](https://github.com/minghinmatthewlam/pi-gui/commit/faf8edd6d7a7e3bf3c508d6f600a22d3821ac108) and kept its Git history and `@pi-gui` package names.

- The [user guide](docs/using-mahoraga.md) covers setup, shortcuts and troubleshooting.
- [How Mahoraga works](docs/how-mahoraga-works.md) explains what happens before Pi runs a tool.
- [Contributing](CONTRIBUTING.md) and the [repo guidelines](AGENTS.md) cover branches, tests and pull requests.

[All docs](docs/README.md) · [MIT licence](LICENSE) © Matthew Lam, Sidharth Edupuganti and Sameer Hussain.
