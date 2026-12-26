# Contributing to Mahoraga

This is how we make a change. [`AGENTS.md`](AGENTS.md) has the full rules, for people and agents.

Something that belongs in the desktop app underneath may fit better in [pi-gui](https://github.com/minghinmatthewlam/pi-gui) itself. We can then bring it in from there.

## Set up

You need Node 22.19 or newer and [pnpm](https://pnpm.io) through `corepack`.

```bash
corepack enable
pnpm install
pnpm dev
```

If Electron is missing afterwards, run `node scripts/ensure-electron.mjs`.

## Make a change

1. **Find or add a card** on the [board](https://github.com/users/s-edupuganti/projects/3), bugs and small fixes included, and claim it.
2. **Make one branch** from the latest `main`. Its prefix says which folders it may change:
   - `shell/…`: the Freefall connection and setup
   - `core/…`: the permission levels
   - anything else, such as `fix/…` or `docs/…`: neither of those
3. **Write the test first** where you can.
4. **Run `pnpm check`.** CI runs the same command.
5. **Look at it in the real app.** Unit tests alone are not enough for desktop work.
6. **Open one pull request** that names the card. Say what changed for a person using the app, and how you checked it. We squash-merge.

A change to `apps/desktop/contracts/mahoraga.ts` needs the other person's review, with `contract:` at the start of the title.

## Tests

```bash
pnpm check                                       # format, lint, types, guards and unit tests
pnpm test                                        # each workspace's tests, with the core app tests
pnpm --filter @pi-gui/desktop run test:e2e:all   # core, live and native app tests
```

`live` tests need a real model and `native` tests take over the foreground. See the [desktop README](apps/desktop/README.md).

## Licence

Contributions are under the [MIT licence](LICENSE).
