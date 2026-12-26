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
case "$1 $2" in
  "project item-list") file="$GH_FIXTURES/items.json" ;;
  "project field-list") file="$GH_FIXTURES/fields.json" ;;
  "project view") file="$GH_FIXTURES/project.json" ;;
  *) exit 0 ;;
esac
if [ -n "$expression" ]; then jq -r "$expression" "$file"; else cat "$file"; fi
`;

function run(args, items) {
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
  assert.deepEqual(written.slice(0, 2), [
    `issue comment 27 --repo ${repo} --body Taken, on branch core/undo-fix.`,
    `issue edit 27 --repo ${repo} --add-assignee @me`,
  ]);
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
