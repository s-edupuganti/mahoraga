import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import test from "node:test";

// A stand-in for Claude Code: it records how it was started and nothing else, so no plan is used.
const dir = mkdtempSync(join(tmpdir(), "trial-"));
writeFileSync(join(dir, "claude"), `#!/bin/sh\nprintf '%s\\n' "$@" > "${join(dir, "args")}"\n`);
chmodSync(join(dir, "claude"), 0o755);
const start = (...args) => {
  const run = spawnSync(process.execPath, [resolve(import.meta.dirname, "start.mjs"), ...args], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}` },
  });
  assert.equal(run.status, 0, run.stderr);
  return readFileSync(join(dir, "args"), "utf8").trim().split("\n");
};

const first = start();
const settings = JSON.parse(readFileSync(first[first.indexOf("--settings") + 1], "utf8"));
const [
  {
    hooks: [hook],
    matcher,
  },
] = settings.hooks.PreToolUse;
const decide = (level, tool_name, tool_input) => {
  const run = spawnSync("sh", ["-c", hook.command], {
    encoding: "utf8",
    input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name, tool_input }),
    env: { ...process.env, MAHORAGA_LEVEL: level },
  });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout ? JSON.parse(run.stdout).hookSpecificOutput.permissionDecision : "no opinion";
};

test("Claude Code starts with only the documented additions, and a session can be reopened", () => {
  assert.deepEqual(
    first.filter((arg) => arg.startsWith("--")),
    ["--settings", "--mcp-config", "--session-id"],
  );
  const id = first.at(-1);
  assert.deepEqual(start(id).slice(-2), ["--resume", id]);
});

test("every tool goes through the check, and a broken check blocks", () => {
  assert.match("mcp__freefall__freefall_act", new RegExp(matcher));
  assert.equal(hook.onFailure, "block");
});

test("the level decides, in the words Claude Code expects", () => {
  const cases = [
    ["look", "Read", { file_path: "a" }, "no opinion"],
    ["look", "Bash", { command: "git status" }, "no opinion"],
    ["look", "Bash", { command: "rm a" }, "ask"],
    ["look", "Write", { file_path: "a", content: "" }, "ask"],
    ["look", "SomeNewTool", {}, "ask"],
    ["look", "AskUserQuestion", {}, "no opinion"],
    ["look", "mcp__freefall__freefall_observe", {}, "no opinion"],
    ["write", "Write", { file_path: "a", content: "" }, "no opinion"],
    ["write", "mcp__freefall__freefall_act", {}, "ask"],
    ["talk", "Read", { file_path: "a" }, "deny"],
  ];
  for (const [level, tool, input, expected] of cases)
    assert.equal(decide(level, tool, input), expected, `${tool} at ${level}`);
});
