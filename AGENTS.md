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

- Two people run agents on this repo at once. One task, one branch, one pull request into `main`, merged with a merge commit (never squash: it cuts the link to pi-gui's history).
- The branch prefix says which folders the branch may change. `scripts/check-branch-ownership.mjs` enforces it in CI and runs locally with `node scripts/check-branch-ownership.mjs`.
  - `shell/…`: `apps/desktop/electron/freefall/`, `apps/desktop/src/features/setup/`
  - `core/…`: `apps/desktop/electron/mahoraga/`
  - `shared/…`: `apps/desktop/contracts/mahoraga.ts`, the types both sides build against. Change it alone, in its own pull request, before the work that needs it.
  - A branch with any other prefix may not change those paths.
- `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `tsconfig.base.json` and `apps/desktop/src/features/conversation/conversation-timeline.tsx` have one editor at a time: say so before changing them. Fix a lockfile conflict by re-running `pnpm install`, never by hand.
- Run `pnpm check` before pushing. CI runs the same command in `.github/workflows/check.yml`. The full Electron suite in `ci.yml` is manual-only, to save Actions minutes.
- Upstream is `github.com/minghinmatthewlam/pi-gui`, kept as the fetch-only remote `upstream` (`git remote add upstream https://github.com/minghinmatthewlam/pi-gui.git` in a fresh clone). To bring in its later commits, `git fetch upstream` and merge `upstream/main` on a branch.

## Source Of Truth

- Root `AGENTS.md` is the repo instruction source of truth.
- Root `CLAUDE.md` should remain a symlink to `AGENTS.md`.
