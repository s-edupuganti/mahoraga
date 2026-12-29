import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import test from "node:test";

const board = resolve(import.meta.dirname, "../.agents/skills/feature-board/scripts/board.sh");
const repo = "s-edupuganti/mahoraga";

const card = (number, status, side, id = `item-${number}`) => ({
  id: number,
  node_id: id,
  content_type: "Issue",
  archived_at: null,
  fields: [
    { name: "Status", value: { name: { raw: status } } },
    { name: "Side", value: { name: { raw: side } } },
  ],
  content: {
    number,
    repository_url: `https://api.github.com/repos/${repo}`,
    title: `Card ${number}`,
  },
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
  "project item-list") echo "Use paginated board reads" >&2; exit 1 ;;
  "api -H")
    file="$GH_FIXTURES/pages.json"
    if [[ "$*" != *"--paginate"* ]]; then jq '.[0:1]' "$file"
    elif [[ "$*" != *"--slurp"* ]]; then jq '.[]' "$file"
    else cat "$file"; fi
    if [ "$GH_FAIL" = pages ]; then echo "rate limit" >&2; exit 1; fi
    exit 0 ;;
  "api -X") exit 0 ;;
  "project item-add") echo "new-item"; exit 0 ;;
  "project field-list") [ "$GH_FAIL" = fields ] && exit 1; file="$GH_FIXTURES/fields.json" ;;
  "project view") file="$GH_FIXTURES/project.json" ;;
  "api repos/"*" -f") file="$GH_FIXTURES/posted.json" ;;
  "api repos/"*) [ "$GH_FAIL" = comments ] && exit 1; file="$GH_FIXTURES/comments.json" ;;
  *) exit 0 ;;
esac
if [ -n "$expression" ]; then jq -r "$expression" "$file"; else cat "$file"; fi
`;

const posted = { id: 500, created_at: "2026-12-26T05:40:20Z", user: { login: "me" } };
const comment = (id, created_at, login, body) => ({ id, created_at, user: { login }, body });

const boardRead = (call) => call.includes("users/s-edupuganti/projectsV2/3/items?");
const mutation = (call) => /^(issue edit|project item-edit|api -X)| -f body=/.test(call);
function run(args, items, earlier = [], { pages, fail = "" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "board-"));
  writeFileSync(join(dir, "gh"), fakeGh);
  chmodSync(join(dir, "gh"), 0o755);
  pages ??= Array.from({ length: Math.max(1, Math.ceil(items.length / 100)) }, (_, i) =>
    items.slice(100 * i, 100 * (i + 1)),
  );
  writeFileSync(join(dir, "pages.json"), JSON.stringify(pages));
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
        { id: "side-field", name: "Side", options: [{ id: "shell-option", name: "Shell" }] },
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
      GH_FAIL: fail,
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

const many = Array.from({ length: 100 }, (_, i) =>
  card(i + 1, i === 99 ? "Ready" : "Done", "Either"),
);

test("list, next, move and claim follow every page once with at most 100 items per request", () => {
  const items = [
    ...many,
    card(101, "Ready", "Core"),
    card(102, "Ready", "Shell"),
    ...Array.from({ length: 98 }, (_, i) => card(500 + i, "Done", "Shell")),
    card(402, "Ready", "Either"),
    card(300, "Ready", "Core"),
  ];
  const list = run(["list"], items);
  const next = run(["next", "Core"], items);
  const move = run(["move", "101", "Ready"], items);
  const claim = run(["claim", "101", "fix/x"], items);
  for (const result of [list, next, move, claim]) {
    assert.equal(result.status, 0, result.stderr);
    const reads = result.calls.filter(boardRead);
    assert.equal(reads.length, 1);
    assert.match(reads[0], /--paginate\b/);
    assert.match(reads[0], /--slurp\b/);
    assert.match(reads[0], /X-GitHub-Api-Version: 2026-03-10/);
    assert.match(reads[0], /[?&]per_page=100(?:&|$)/);
    assert.ok(reads[0].includes("fields[]=465733325&fields[]=465733337"));
    assert.ok(!result.calls.some((call) => call.startsWith("project item-list")));
  }
  assert.match(list.stdout, /## Ready\n#100 .*\n#101 .*\n#102 /);
  assert.equal(
    next.stdout,
    "#100 [Either] Card 100\n#101 [Core] Card 101\n#402 [Either] Card 402\n#300 [Core] Card 300\n",
  );
  assert.equal(list.calls.length, 1);
  assert.equal(next.calls.length, 1);
  assert.deepEqual(move.calls.filter(mutation), [
    "project item-edit --id item-101 --project-id project-id --field-id status-field --single-select-option-id ready-option",
  ]);
  assert.equal(claim.calls.filter(mutation).length, 3);
  assert.match(claim.calls.at(-1), /^project item-edit --id item-101 /);
});

test("drafts, archived cards and matches in other repositories cannot masquerade as issues", () => {
  const foreign = card(27, "Ready", "Core", "foreign");
  foreign.content.repository_url = "https://api.github.com/repos/other/mahoraga";
  const ignored = [
    foreign,
    { ...card(27, "Ready", "Core"), archived_at: "2026-01-01" },
    { content_type: "DraftIssue" },
    { ...card(27, "Ready", "Core"), content_type: "PullRequest" },
  ];
  const partial = card(28, "Ready");
  partial.fields.pop();
  const result = run(["list"], [...ignored, partial]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /#28 \[\?\] Card 28/);
  assert.doesNotMatch(result.stdout, /#27/);
  for (const cmd of [
    ["next", "Core"],
    ["move", "27", "Ready"],
    ["claim", "27", "fix/x"],
  ]) {
    const runResult = run(cmd, ignored);
    assert.equal(runResult.status, cmd[0] === "next" ? 0 : 1);
    assert.equal(runResult.stdout, "");
    assert.ok(!runResult.calls.some(mutation));
  }
});

test("an incomplete or failed board read emits no partial queue and cannot claim", () => {
  for (const options of [
    { pages: [] },
    { pages: [many, null] },
    { pages: [many, { message: "failed" }] },
    { pages: [many.slice(1), [card(101, "Ready", "Core")]] },
    { pages: [many, [card(100, "Ready", "Core")]] },
    { pages: [many, [{}]] },
    { pages: [many], fail: "pages" },
    { pages: [many, []] },
    { pages: [many, [{ content_type: "Issue" }]] },
    { pages: [[...many, card(101, "Ready", "Core")]] },
  ]) {
    for (const args of [
      ["list"],
      ["next", "Core"],
      ["move", "100", "Ready"],
      ["claim", "100", "fix/x"],
    ]) {
      const result = run(args, [], [], options);
      assert.notEqual(result.status, 0);
      assert.equal(result.stdout, "");
      assert.ok(!result.calls.some(mutation));
    }
  }
  const failed = run(["claim", "100", "fix/x"], many, [], { fail: "fields" });
  assert.notEqual(failed.status, 0);
  assert.ok(!failed.calls.some(mutation));
});

test("a failed race check on page two withdraws the comment and never assigns or moves", () => {
  const result = run(["claim", "101", "fix/x"], [...many, card(101, "Ready", "Core")], [], {
    fail: "comments",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Could not check/);
  assert.ok(result.calls.includes(`api -X DELETE repos/${repo}/issues/comments/500`));
  assert.ok(!result.calls.some((c) => /^(issue edit|project item-edit)/.test(c)));
});

test("add still sets both status and side on the new item", () => {
  const result = run(["add", "27", "Ready", "Shell"], []);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls.filter(mutation), [
    "project item-edit --id new-item --project-id project-id --field-id status-field --single-select-option-id ready-option",
    "project item-edit --id new-item --project-id project-id --field-id side-field --single-select-option-id shell-option",
  ]);
});

test("next refuses a side that is not Shell or Core", () => {
  assert.equal(run(["next", "Either"], []).status, 2);
  assert.equal(run(["next"], []).status, 2);
});

test("claim comments, assigns and moves a Ready card to In progress", () => {
  const result = run(["claim", "27", "core/undo-fix"], [card(27, "Ready", "Core")]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "#27 claimed on core/undo-fix\n");
  const written = result.calls.filter(mutation);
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
  assert.ok(taken.calls.every(boardRead));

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
