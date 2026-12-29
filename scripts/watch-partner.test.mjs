import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import test from "node:test";

const script = resolve(import.meta.dirname, "watch-partner.sh");
const user = (login, type = "User") => ({ login, type });
const pull = (number, fields = {}) => ({
  number,
  title: `Change ${number}`,
  state: "open",
  draft: false,
  merged_at: null,
  head: { sha: `sha-${number}` },
  user: user("partner"),
  ...fields,
});
const comment = (id, body, login = "partner") => ({
  id,
  body,
  user: user(login),
  issue_url: "https://api.github.com/repos/o/r/issues/24",
});

// Replies are used in order and the last one repeats. A reply is a list, or a status to fail with.
const fakeGh = `#!/usr/bin/env node
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const dir = process.env.FIXTURES;
const kind = args.some((a) => a.includes("/projectsV2/3/items?")) ? "board" : args.some((a) => a.includes("/pulls?")) ? "pulls" : "comments";
const log = dir + "/calls.jsonl";
const before = fs.readFileSync(log, "utf8").split("\\n").filter((l) => l.startsWith('["' + kind)).length;
fs.appendFileSync(log, JSON.stringify([kind, ...args]) + "\\n");
const replies = JSON.parse(fs.readFileSync(dir + "/replies.json", "utf8"))[kind];
const reply = replies[Math.min(before, replies.length - 1)];
if (kind === "board") {
  if (typeof reply === "number") { console.error("API rate limit exceeded"); process.exit(1); }
  console.log(JSON.stringify([reply]));
  process.exit(0);
}
const etag = '"' + require("node:crypto").createHash("sha1").update(JSON.stringify(reply)).digest("hex") + '"';
const head = (status) => process.stdout.write("HTTP/2.0 " + status + "\\r\\nEtag: " + etag + "\\r\\n\\r\\n");
if (typeof reply === "number") { head(reply + " Refused"); process.exit(1); }
if (args.includes("If-None-Match: " + etag)) { head("304 Not Modified"); process.exit(1); }
head("200 OK");
const jq = spawnSync("jq", ["-r", args[args.indexOf("--jq") + 1]], { input: JSON.stringify(reply), encoding: "utf8" });
process.stderr.write(jq.stderr);
process.stdout.write(jq.stdout);
`;

// Ends the watch after so many waits, so no test really waits.
const fakeSleep = `#!/bin/sh
echo "$1" >> "$FIXTURES/sleeps"
[ "$(wc -l < "$FIXTURES/sleeps")" -ge "$ROUNDS" ] && kill "$PPID"
exit 0
`;

function watch({ rounds, state = mkdtempSync(join(tmpdir(), "watch-state-")), ...replies }) {
  const dir = mkdtempSync(join(tmpdir(), "watch-"));
  for (const [name, source] of Object.entries({ gh: fakeGh, sleep: fakeSleep })) {
    writeFileSync(join(dir, name), source);
    chmodSync(join(dir, name), 0o755);
  }
  writeFileSync(
    join(dir, "replies.json"),
    JSON.stringify({ pulls: [[]], comments: [[]], board: [[]], ...replies }),
  );
  writeFileSync(join(dir, "calls.jsonl"), "");
  const result = spawnSync("bash", [script, "me", "Shell"], {
    encoding: "utf8",
    timeout: 30_000,
    env: {
      ...process.env,
      PATH: `${dir}${delimiter}${process.env.PATH}`,
      FIXTURES: dir,
      ROUNDS: String(rounds),
      WATCH_STATE_DIR: state,
    },
  });
  const calls = readFileSync(join(dir, "calls.jsonl"), "utf8").trim().split("\n");
  return {
    state,
    stderr: result.stderr,
    lines: result.stdout.split("\n").filter(Boolean),
    sleeps: readFileSync(join(dir, "sleeps"), "utf8").trim().split("\n"),
    count: (kind) => calls.filter((call) => call.startsWith(`["${kind}"`)).length,
  };
}

test("it reports what the partner does to a pull request, once each", () => {
  const old = pull(1);
  const { lines, sleeps } = watch({
    rounds: 6,
    pulls: [
      [old],
      [pull(2), old],
      [pull(2, { head: { sha: "sha-new" } }), old],
      [pull(2, { state: "closed", merged_at: "2026-01-01" }), old],
      [pull(2, { state: "closed", merged_at: "2026-01-01" }), pull(1, { state: "closed" })],
    ],
  });
  assert.deepEqual(lines, [
    "PR #2 opened: Change 2",
    "PR #2 updated: Change 2",
    "PR #2 merged: Change 2",
    "PR #1 closed: Change 1",
  ]);
  assert.deepEqual(new Set(sleeps), new Set(["60"]));
});

test("it reports new partner comments on one line, and nothing of mine or a bot's", () => {
  const bot = { ...comment(4, "Deployed"), user: user("ci", "Bot") };
  const { lines } = watch({
    rounds: 3,
    pulls: [[], [pull(9, { user: user("me") })]],
    comments: [
      [comment(1, "Before")],
      [bot, comment(3, "Taken,\r\non  branch"), comment(2, "Mine", "me"), comment(1, "Before")],
    ],
  });
  assert.deepEqual(lines, ["comment on #24 by partner: Taken, on branch"]);
});

test("what happened between two watches is reported by the next one", () => {
  const { state } = watch({ rounds: 1, pulls: [[pull(1)]], comments: [[comment(1, "Before")]] });
  const { lines } = watch({
    state,
    rounds: 1,
    pulls: [[pull(1, { state: "closed", merged_at: "2026-01-01" })]],
    comments: [[comment(2, "Meanwhile"), comment(1, "Before")]],
  });
  assert.deepEqual(lines, ["PR #1 merged: Change 1", "comment on #24 by partner: Meanwhile"]);
});

test("the board is read every fifth minute, and only a change is reported", () => {
  const card = {
    node_id: "item-7",
    content_type: "Issue",
    fields: [
      { name: "Status", value: { name: { raw: "Ready" } } },
      { name: "Side", value: { name: { raw: "Shell" } } },
    ],
    content: {
      number: 7,
      repository_url: "https://api.github.com/repos/s-edupuganti/mahoraga",
      title: "Build it",
    },
  };
  const { lines, count } = watch({ rounds: 11, board: [[card]] });
  assert.equal(count("pulls"), 11);
  assert.equal(count("board"), 3);
  assert.deepEqual(lines, ["Ready for Shell: #7 [Shell] Build it"]);
});

for (const status of [403, 429]) {
  test(`a ${status} waits five minutes before asking again, and says so once`, () => {
    const { lines, sleeps, count } = watch({
      rounds: 3,
      pulls: [status, status, [], [pull(5)]],
    });
    assert.deepEqual(lines, [
      "GitHub is refusing requests (rate limit); asking again in 5 minutes",
      "GitHub answers again",
    ]);
    assert.deepEqual(sleeps, ["300", "300", "60"]);
    assert.equal(count("pulls"), 3);
    assert.equal(count("comments"), 1);
  });
}

test("a rate limit on the board also waits five minutes", () => {
  assert.deepEqual(watch({ rounds: 2, board: [403, []] }).sleeps, ["300", "60"]);
});

test("losing GitHub is reported once, and so is its return", () => {
  const { lines } = watch({ rounds: 4, pulls: [502, 502, []] });
  assert.deepEqual(lines, ["Cannot read GitHub (502); still trying", "GitHub answers again"]);
});

test("it refuses a missing login or an unknown side", () => {
  for (const args of [[], ["me"], ["me", "Either"], ["../x", "Core"]])
    assert.equal(spawnSync("bash", [script, ...args]).status, 2, args.join(" "));
});
