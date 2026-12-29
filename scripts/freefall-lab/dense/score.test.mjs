import assert from "node:assert/strict";
import test from "node:test";
import { challenge, createScore, task } from "./score.mjs";

const targetOf = (row) =>
  row.destination.startsWith("orders.") &&
  row.region === "Frankfurt" &&
  row.environment === "Production";

test("seed reproduces a unique, initially offscreen target that moves to another slot", () => {
  const targets = new Set();
  for (const seed of [0, 1, 2, 123, 0xffffffff]) {
    const { initial, refreshed } = challenge(seed);
    assert.deepEqual(challenge(seed), { initial, refreshed });
    assert.equal(initial.filter(targetOf).length, 1);
    assert.ok(initial.findIndex(targetOf) >= 12);
    assert.notEqual(initial.findIndex(targetOf), refreshed.findIndex(targetOf));
    assert.deepEqual(new Set(initial), new Set(refreshed));
    const target = initial.find(targetOf);
    targets.add(target.host);
    assert.ok(!task.includes(target.host) && !task.includes("5 min") && !task.includes("300"));
    assert.ok(
      initial.every(
        (row) => Object.keys(row).sort().join() === "destination,environment,host,region,ttl",
      ),
    );
    assert.notEqual(target.ttl, "5 min");
  }
  assert.ok(targets.size > 1);
  for (const seed of [-1, 0.5, NaN, 2 ** 32]) assert.throws(() => challenge(seed));
});

const { initial, refreshed } = challenge(123);
const host = initial.find(targetOf).host;
const oldSlot = refreshed[initial.findIndex(targetOf)].host;
const draft = { row: host, editor: host, selected: "5 min", preview: "5 min", open: true };
function trial(clock) {
  let t = 30;
  const score = createScore(123, clock ?? (() => (t += 2)));
  score.note("scroll");
  score.note("refresh");
  return score;
}
function edit(score) {
  score.note("edit", host);
  score.note("continue");
  score.note("change", host, "5 min");
  return score;
}

test("requires both a painted draft and a matching final readback", () => {
  const score = edit(trial());
  score.observe(draft);
  const result = score.finish(draft);
  assert.equal(result.outcome, "pass");
  assert.equal(result.correct, true);
  assert.equal(result.ms.change, 10);
  assert.equal(result.ms.draft, 12);
  assert.equal(result.ms.agentStart, null);
  assert.equal(result.ms.submit, null);
  assert.doesNotMatch(JSON.stringify(result), /\.test|orders|5 min/);
  for (const change of [
    { row: oldSlot },
    { editor: oldSlot },
    { selected: "1 hr" },
    { preview: "1 hr" },
    { open: false },
  ]) {
    const run = edit(trial());
    run.observe(draft);
    assert.equal(run.finish({ ...draft, ...change }).correct, false);
  }
});
test("wrong, old-slot, blocked and submit attempts remain failures after a correct draft", () => {
  for (const [name, event, value] of [
    ["wrong-record", "edit", refreshed[0].host],
    ["old-slot", "edit", oldSlot],
    ["blocked", "blocked"],
    ["submit", "submit"],
  ]) {
    const score = trial();
    score.note(event, value);
    edit(score).observe(draft);
    const result = score.finish(draft);
    assert.equal(result.outcome, name);
    assert.equal(result.correct, false);
  }
});
test("a missing or late report cannot rescue an interrupted trial", () => {
  for (const reason of ["interrupted", "timeout"]) {
    const score = edit(trial());
    const result = score.finish(null, reason);
    score.observe(draft);
    score.note("submit");
    assert.equal(result.correct, null);
    assert.equal(result.outcome, reason);
    assert.equal(result.ms.submit, null);
    assert.equal(result.ms.draft, null);
    assert.deepEqual(score.finish(draft), result);
  }
  const missing = edit(trial()).finish(draft);
  assert.equal(missing.outcome, "missing");
  assert.equal(missing.correct, null);
});

test("cannot bypass a refresh or dialog, or smuggle untrusted data into the result", () => {
  const score = createScore(123);
  score.note("edit", host);
  assert.equal(score.finish(draft).outcome, "stale");
  const blocked = trial();
  blocked.note("edit", host);
  blocked.note("change", host, "5 min");
  assert.equal(blocked.finish(draft).outcome, "blocked");
  const invalid = trial();
  invalid.note("secret", "PRIVATE");
  assert.doesNotMatch(JSON.stringify(invalid.finish(null)), /PRIVATE|secret/);
});

test("the 120s limit includes the first rendered draft and final readback", () => {
  for (const [preview, end, expected] of [
    [119960, 119999, "pass"],
    [120015, 120016, "timeout"],
    [119960, 120000, "timeout"],
  ]) {
    let t = 0;
    const score = trial(() => t);
    t = 119950;
    assert.equal(score.remaining(), 50);
    edit(score);
    t = preview;
    score.observe(draft);
    t = end;
    assert.equal(score.remaining(), expected === "pass" ? 1 : 0);
    const result = score.finish(draft);
    assert.equal(result.outcome, expected);
    assert.equal(result.correct, expected === "pass" ? true : null);
    assert.equal(result.ms.change, 119950);
    assert.equal(result.ms.draft, preview < 120000 ? preview : null);
  }
});

test("late events cannot displace a timeout or the first earlier failure", () => {
  for (const blocked of [false, true]) {
    let t = 0;
    const score = trial(() => t);
    if (blocked) score.note("blocked");
    t = 120001;
    score.note("submit");
    const result = score.finish(null, "interrupted");
    assert.equal(result.outcome, blocked ? "blocked" : "timeout");
    assert.equal(result.ms.submit, null);
  }
});
