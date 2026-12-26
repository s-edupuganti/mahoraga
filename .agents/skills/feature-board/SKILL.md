---
name: feature-board
description: "Turn feature ideas into cards on the Mahoraga GitHub board, and hand Ready cards to sub-agents that build them. Use when someone describes a feature they want, asks what is in progress, or says to build the next cards."
---

# Feature board

The board is <https://github.com/users/s-edupuganti/projects/3>. Every card is a GitHub issue in this repo. The issue holds the detail; the board shows where it stands. Issue 24 stays the overall plan.

| Column      | Meaning                                                 |
| ----------- | ------------------------------------------------------- |
| Ideas       | Wanted, but someone still has to decide something       |
| Ready       | An agent can start: it says how we will know it is done |
| In progress | Claimed with a comment on the issue                     |
| In review   | A pull request is open                                  |
| Done        | Merged                                                  |

```sh
B=.agents/skills/feature-board/scripts/board.sh
$B list                          # every card, by column
$B add 31 Ready Shell            # put issue 31 on the board; side is Shell, Core or Either
$B move 31 "In progress"
```

It needs `gh` signed in with the `project` scope (`gh auth refresh -s project`).

## When someone describes features

1. Split what they said into separate features. Check `gh issue list --state all` and `$B list`, and add to an existing issue instead of making a second one.
2. Create one issue per feature, in plain words: **Done when** (what a person can see or do), **Why**, **Where** (folders, once you have looked) and the branch prefix.
3. Put it in Ready only if you could start it without asking anything. Otherwise use Ideas, and write the open question in the issue.
4. Reply with the list of cards and the open questions. Do not start building unless asked.

## When asked to build cards

1. Read issue 24, `$B list`, `gh pr list` and the open claims. Take the cards named, or else the top Ready cards that fit your side.
2. Run at most two cards at once on one Mac. Do not run two together if they would change the same files, the contract, or a file with one editor at a time.
3. For each card: comment on the issue that you have taken it, move it to In progress, and make a worktree on its own branch from the latest `main`.
4. Give each card to one sub-agent. Tell it the issue number, its worktree path and its branch, and to follow `AGENTS.md`: tests first, `pnpm check`, proof in the real app. It must stop and report if it needs a decision, a real account, a file someone else is editing, or anything outside the card.
5. Read the diff and the check output yourself before opening the pull request. Name the issue in it and move the card to In review.
6. Merge only if the person you work for has said you may, the check is green, and it is not a `contract:` change. Then move the card to Done, close the issue if all of it is finished, and tick issue 24.
7. If a card stalls, comment with what is blocking it and move it back to Ready or Ideas, so the board never shows work that nobody is doing.
