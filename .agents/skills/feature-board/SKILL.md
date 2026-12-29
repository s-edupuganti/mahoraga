---
name: feature-board
description: "Turn feature ideas and answers into cards on the Mahoraga GitHub board, and work Ready cards through sub-agents. Use when someone describes a feature they want, answers a question or decides something, asks what is in progress, or says to work the board or build the next cards."
---

# Feature board

The board is <https://github.com/users/s-edupuganti/projects/3>. Every card is a GitHub issue in this repo. The issue holds the detail; the board shows where it stands. Issue 24 stays the overall plan.

| Column      | Meaning                                                 |
| ----------- | ------------------------------------------------------- |
| Ideas       | Wanted, but someone still has to decide something       |
| Ready       | An agent can start: it says how we will know it is done |
| In progress | Claimed: a comment and an assignee on the issue         |
| In review   | A pull request is open                                  |
| Done        | Merged                                                  |

```sh
B=.agents/skills/feature-board/scripts/board.sh
$B list                          # every card, by column
$B add 31 Ready Shell            # put issue 31 on the board; side is Shell, Core or Either
$B move 31 "In progress"
$B next Core                     # Ready cards for a side, Either included, in board order
$B claim 31 core/thread-count    # comment, assign yourself, move to In progress; refuses a card that is not Ready
```

It needs `jq`, and `gh` signed in with the `project` scope (`gh auth refresh -s project`).

## When someone describes features

1. Split what they said into separate features. Check `gh issue list --state all` and `$B list`, and add to an existing issue instead of making a second one.
2. Create one issue per feature, in plain words: **Done when** (what a person can see or do), **Why**, **Where** (folders, once you have looked) and the branch prefix.
3. Put it in Ready only if you could start it without asking anything. Otherwise use Ideas, and write the open question in the issue.
4. Reply with the list of cards and the open questions.

## When someone answers a question or decides something

The other side's agents only know what is on GitHub. A turn in which a person answered or decided something is not finished until that is written there.

1. Write it on the card's issue in the same turn: what was asked, the answer in their words, who said it and the date.
2. If nothing else on the card is undecided, bring **Done when** up to date and move the card from Ideas to Ready.
3. A decision that is not about one card becomes its own issue labelled `decision`: the title is the question, the body is the answer, and it is closed. Before asking a person anything, look there: `gh issue list --label decision --state all`.

## When you need a person

Do not stop and wait. Write the question on the card, assign the card to the person who must answer (`gh issue edit <n> --add-assignee <login>`), move it to Ideas and take another card. Their assigned cards in Ideas are their list of questions.

## Working the board

Reading the board never authorizes creating, claiming or merging work. When asked to work the board, both Shell and Core follow this loop within the scope the person approved.

1. Check open pull requests and existing claims. Review work waiting on your side. Keep up to two independent slots busy per Mac. As each slot opens, take the first compatible card from `$B next <your side>`, including Either. Respect the existing owner and file boundaries.
2. A failed read means the queue is unknown. Back off and retry. On a successful empty read, compare the approved, unfinished steps in issue 24 with the latest `main`, dependencies and recorded decisions.
3. Before creating anything, search the board, open and closed issues and pull requests for that step. Reuse the matching card. Skip claimed, in-review or completed work. Recheck just before creating a missing issue and link it to the specific step in #24 so the next session can find it.
4. Put approved, unblocked work with a clear **Done when** and side in Ready. Keep unresolved choices in Ideas and record the question. Reread `$B next <your side>` and claim before building. If no eligible work remains, watch for changes.

## Autonomous loop

Both sides keep working without either person passing messages along.

1. Watch the other side with Monitor, with its longest timeout (30 minutes), from the root of a checkout of the latest `main`:

   ```sh
   scripts/watch-partner.sh s-edupuganti Shell   # Sidharth's side
   scripts/watch-partner.sh sameer-h Core        # Sameer's side
   ```

   It prints a line when the other person opens, updates, merges or closes a pull request, when they comment, and when the Ready cards for your side change. Reviews are not in it: read them before you merge. If it keeps saying it cannot read GitHub, `gh` is blocked inside the Bash sandbox on that Mac: run the script outside it.

2. When Monitor says it timed out, start it again straight away. It remembers where it was, so nothing in between is lost.
3. Do not poll GitHub in a tight loop. Every session on an account shares one hourly limit, and `board.sh`, `gh pr checks` and `gh pr view` all spend it. To wait for a check, ask at most once a minute. When the board is refused, `gh api repos/…` calls usually still work; `gh api rate_limit` may not show the board's real count.
4. Do not stop in chat to wait for an answer. Put the question on its card as in "When you need a person", and take the next Ready card.

## When asked to build cards

1. Read issue 24, `$B list`, `gh pr list` and the open claims. Take the cards named, or else the top Ready cards that fit your side.
2. Run at most two cards at once on one Mac. Do not run two together if they would change the same files, the contract, or a file with one editor at a time.
3. For each card: `$B claim <issue> <branch>`, then make a worktree on that branch from the latest `main`. If another session won, take another card. After an API error, reconcile the issue, comments and status before retrying.
4. Give each card to one sub-agent. Tell it the issue number, its worktree path and its branch, and to follow `AGENTS.md`: tests first, `pnpm check`, proof in the real app. It must stop and report if it needs a decision, a real account, a file someone else is editing, or anything outside the card.
5. Read the diff and the check output yourself before opening the pull request. Name the issue in it and move the card to In review.
6. Squash a routine private pull request only with explicit permission covering that work, including the other side's work if applicable. Exclude `contract:` changes from this loop. Review the current diff, comments, required approvals and green required checks on the same head commit. Check for conflicts and use `--match-head-commit` with that SHA. Verify GitHub reports the merge and the resulting commit is on `main` before moving the card to Done, closing finished work and ticking its line in issue 24.
7. If a card stalls, comment with what is blocking it and move it back to Ready or Ideas, so the board never shows work that nobody is doing.
