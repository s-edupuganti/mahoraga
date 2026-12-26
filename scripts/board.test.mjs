import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import test from "node:test";

const board = resolve(import.meta.dirname, "../.agents/skills/feature-board/scripts/board.sh");
const repo = "s-edupuganti/mahoraga";

const card = (number, status, side, id = `item-${number}`) => ({
  id,
  status,
  side,
  content: { number, repository: repo, title: `Card ${number}` },
});

const fakeGh = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$GH_LOG"
expression=""
previous=""
for argument in "$@"; do
  [ "$previous" = "--jq" ] && expression="$argument"
  previous="$argument"
done
kind="$1 $2"
[ "$1" = api ] && [ "$3" = "-f" ] && kind="$kind $3"
case "$kind" in
  "project item-list") file="$GH_FIXTURES/items.json" ;;
  "project field-list") file="$GH_FIXTURES/fields.json" ;;
  "project view") file="$GH_FIXTURES/project.json" ;;
  "api -X") exit 0 ;;
  "api repos/"*" -f") file="$GH_FIXTURES/posted.json" ;;
  "api repos/"*) file="$GH_FIXTURES/comments.json" ;;
  *) exit 0 ;;
esac
if [ -n "$expression" ]; then jq -r "$expression" "$file"; else cat "$file"; fi
`;

const posted = { id: 500, created_at: "2026-12-26T05:40:20Z", user: { login: "me" } };
const comment = (id, created_at, login, body) => ({ id, created_at, user: { login }, body });

function run(args, items, earlier = []) {
  const dir = mkdtempSync(join(tmpdir(), "board-"));
  writeFileSync(join(dir, "gh"), fakeGh);
  chmodSync(join(dir, "gh"), 0o755);
  writeFileSync(join(dir, "items.json"), JSON.stringify({ items }));
  writeFileSync(
    join(dir, "fields.json"),
    JSON.stringify({
      fields: [
        {
          id: "status-field",
          name: "Status",
          options: [
            { id: "ready-option", name: "Ready" },
            { id: "progress-option", name: "In progress" },
          ],
        },
      ],
    }),
  );
  writeFileSync(join(dir, "project.json"), JSON.stringify({ id: "project-id" }));
  writeFileSync(join(dir, "posted.json"), JSON.stringify(posted));
  writeFileSync(
    join(dir, "comments.json"),
    JSON.stringify([...earlier, { ...posted, body: "Taken, on branch core/undo-fix." }]),
  );
  writeFileSync(join(dir, "log"), "");
  const result = spawnSync("bash", [board, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${dir}${delimiter}${process.env.PATH}`,
      GH_LOG: join(dir, "log"),
      GH_FIXTURES: dir,
    },
  });
  return { ...result, calls: readFileSync(join(dir, "log"), "utf8").trim().split("\n") };
}

test("next lists the Ready cards for a side, with Either, in board order", () => {
  const result = run(
    ["next", "Core"],
    [
      card(14, "Ready", "Either"),
      card(16, "Ready", "Shell"),
      card(27, "Ready", "Core"),
      card(15, "Ideas", "Core"),
      card(33, "In progress", "Core"),
    ],
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "#14 [Either] Card 14\n#27 [Core] Card 27\n");
});

test("no command asks GitHub for more than 100 cards at once", () => {
  const calls = [
    ...run(["list"], [card(14, "Ready", "Either")]).calls,
    ...run(["next", "Core"], [card(14, "Ready", "Either")]).calls,
    ...run(["move", "14", "Done"], [card(14, "Ready", "Either")]).calls,
    ...run(["claim", "14", "fix/x"], [card(14, "Ready", "Either")]).calls,
  ];
  const sizes = calls.flatMap((call) => {
    const match = /^project item-list .*--limit (\d+)/.exec(call);
    return match ? [Number(match[1])] : [];
  });
  assert.ok(sizes.length >= 4, `expected item-list calls, saw ${calls.join(" | ")}`);
  assert.deepEqual(
    sizes.filter((size) => size > 100),
    [],
  );
});

test("next refuses a side that is not Shell or Core", () => {
  assert.equal(run(["next", "Either"], []).status, 2);
  assert.equal(run(["next"], []).status, 2);
});

test("claim comments, assigns and moves a Ready card to In progress", () => {
  const result = run(["claim", "27", "core/undo-fix"], [card(27, "Ready", "Core")]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "#27 claimed on core/undo-fix\n");
  const written = result.calls.filter((call) => !call.startsWith("project item-list"));
  assert.ok(
    written[0].startsWith(
      `api repos/${repo}/issues/27/comments -f body=Taken, on branch core/undo-fix.`,
    ),
    written[0],
  );
  assert.ok(written.includes(`issue edit 27 --repo ${repo} --add-assignee @me`));
  assert.match(
    written.at(-1),
    /^project item-edit --id item-27 --project-id project-id --field-id status-field --single-select-option-id progress-option$/,
  );
});

test("claim refuses a card someone already has, and one that is not on the board", () => {
  const taken = run(["claim", "33", "core/x"], [card(33, "In progress", "Core")]);
  assert.equal(taken.status, 1);
  assert.match(taken.stderr, /#33 is In progress, not Ready/);
  assert.ok(taken.calls.every((call) => call.startsWith("project item-list")));

  const missing = run(["claim", "99", "core/x"], [card(33, "Ready", "Core")]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /#99 is not on the board, not Ready/);
});

test("claim gives the card up when someone else took it moments earlier", () => {
  const result = run(
    ["claim", "27", "core/undo-fix"],
    [card(27, "Ready", "Core")],
    [comment(499, "2026-12-26T05:40:14Z", "sameer-h", "Taken, on branch fix/theirs.")],
  );
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /#27 was just taken by sameer-h/);
  assert.ok(result.calls.includes(`api -X DELETE repos/${repo}/issues/comments/500`));
  assert.ok(!result.calls.some((call) => /^(issue edit|project item-edit)/.test(call)));
});

test("claim keeps the card when the other comments are later, older or about something else", () => {
  const result = run(
    ["claim", "27", "core/undo-fix"],
    [card(27, "Ready", "Core")],
    [
      comment(300, "2026-12-25T01:00:00Z", "sameer-h", "Taken, on branch fix/released."),
      comment(498, "2026-12-26T05:40:10Z", "sameer-h", "This is ready to start."),
      comment(501, "2026-12-26T05:40:22Z", "sameer-h", "Taken, on branch fix/second."),
    ],
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "#27 claimed on core/undo-fix\n");
  assert.ok(!result.calls.some((call) => call.startsWith("api -X DELETE")));
});
