# Repo Guidelines

These rules apply for the full session.

## Workflow

- Define success criteria before coding; if unclear, stop and clarify.
- For non-trivial work, plan verification before editing: name the affected user flow, observable result, failure cases, and existing commands that prove them. Start with the checked-in [desktop verification skill](.agents/skills/verify-pi-gui/SKILL.md) for desktop flows and [baseline checks](docs/ci-baseline.md) for repository checks.
- Never commit to `main`. Each task gets its own branch, named for its owner (see Two-person workflow), in its own worktree or Delta thread.
- Commit in small focused checkpoints; don’t batch unrelated changes.
- Before closing non-trivial implementation work, review the diff for unnecessary abstractions, duplicate paths, unsafe escapes, and obsolete code; simplify within scope and rerun affected checks.

## Product

- Mahoraga is one Mac app for chat, a terminal and screen control that share one session. It is built on pi-gui, a Codex-style desktop app for `pi`, and adds Freefall for the screen; keep pi-gui's behaviour unless the task says otherwise.
- Desktop work is not done until it is verified on the real Electron surface, not only by unit tests.
- Transcript/timeline behavior, session correctness, and Codex-style UX are product features, not polish.
- Prefer clean reimplementation over patching around local complexity.

## Safety

- Never delete user session history, cached transcripts, screenshots, or temp artifacts without approval.
- Treat files you didn’t edit as read-only when multiple agents may be working.
- Ask before destructive commands or history rewrites.

## Structure

- Prefer path-scoped guidance in nested `AGENTS.md` files over growing this file.
- Follow the ownership and migration guidance in [docs/architecture.md](docs/architecture.md); target folders are not evidence that a migration is complete.
- Keep the desktop renderer/main/preload boundary tight; avoid broad Node exposure to the renderer.
- Keep `pi-sdk-driver` thin over `pi-mono`; don’t fork or reimplement `pi` runtime behavior unless necessary.

## Two-person workflow

- Two people run agents on this repo at once. One task, one short-lived branch from the latest `main`, one pull request, squash-merged, then delete the branch.
- The branch prefix says which folders it may change. `node scripts/check-branch-ownership.mjs` checks this locally and in CI.
  - `shell/…`: `apps/desktop/electron/freefall/`, `apps/desktop/src/features/setup/`
  - `core/…`: `apps/desktop/electron/mahoraga/`
  - Any other prefix (`fix/…`, `ci/…`, `docs/…`): neither side's folders, nor Mahoraga contracts.
- JavaScript and TypeScript modules under `apps/desktop/contracts/` are shared Mahoraga contracts. This includes new and nested modules and excludes the upstream pi-gui files listed in `scripts/check-branch-ownership.mjs`. Change them on a `shell/` or `core/` branch. Start the pull request title with `contract:` and request the other person's review. Agree with them before renaming or removing a contract or any part of it.
- A fresh checkout or Delta worktree has no dependencies. Run `npx --yes pnpm@10.25.0 install --frozen-lockfile`, then `node scripts/ensure-electron.mjs`, which unpacks Electron when the install skipped it (it does on Node 24 and later).
- Start every session by reading the shared picture, so nobody has to relay it by hand: `gh issue view 24` (the plan and where it stands), `.agents/skills/feature-board/scripts/board.sh list` (every card by column), `gh pr list` and `git log origin/main --oneline -15`. To see what the other person's sessions are doing, `delta thread search repo:mahoraga after:2d`, then `delta thread show <id> --format prose` (the Delta CLI is inside the app: `/Applications/Delta.app/Contents/MacOS/delta`).
- When your pull request merges, tick its line in issue 24. If the work changes what the other side can build on, say so in the pull request description: that is where the other side's sessions read it.
- The [board](https://github.com/users/s-edupuganti/projects/3) shows where every task stands. Use the [feature-board skill](.agents/skills/feature-board/SKILL.md) to add ideas, write down what a person answered or decided, claim cards and work them through sub-agents.
- Every change has a card, bugs and small fixes included: find it or add it before you start. Open tasks are GitHub issues on that board. Before starting one, claim it (`board.sh claim <issue> <branch>`), and name the issue in the pull request. CI fails a pull request whose changes conflict with another open pull request (`scripts/check-open-pr-conflicts.mjs`).
- Do not stack branches: put dependent work in one pull request, or wait for the first to merge. Merge `main` into your branch only to fix a conflict or after a `contract:` change lands.
- `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `tsconfig.base.json` and `apps/desktop/src/features/conversation/conversation-timeline.tsx` have one editor at a time: say so before changing them. Fix a lockfile conflict by re-running `pnpm install`, never by hand.
- Run `pnpm check` before pushing; CI runs the same command. The full Electron suite in `ci.yml` is manual-only, to save Actions minutes.
- Upstream is `github.com/minghinmatthewlam/pi-gui`, the fetch-only remote `upstream` (`git remote add upstream https://github.com/minghinmatthewlam/pi-gui.git` in a fresh clone). To import its later commits, `git fetch upstream` and merge `upstream/main` on a `sync/…` branch. Merge that pull request with a merge commit, never squash or rebase, or the next import will conflict.

## Source Of Truth

- Root `AGENTS.md` is the repo instruction source of truth.
- Root `CLAUDE.md` should remain a symlink to `AGENTS.md`.
