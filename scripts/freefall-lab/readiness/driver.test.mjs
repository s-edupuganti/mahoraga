import assert from "node:assert/strict";
import test from "node:test";
import { checkDriveStatus } from "../../../apps/desktop/contracts/screen-driver.ts";
import { examples } from "./examples.mjs";
import { runTrial } from "./probe.mjs";

// Only synthetic controller evidence goes through the disposable socket. Bind
// each reply to the same in-memory capability that started its probe.
function decision({ target, ...evidence }) {
  const binding = {
    driverId: "fixture-driver",
    revision: 1,
    route: "direct",
    threadId: "fixture-thread",
    requestId: "fixture-request",
    callId: "fixture-call",
    target,
  };
  return checkDriveStatus({ ...evidence, binding }, binding);
}

test("the shared Drive decision agrees with every #205 example", () => {
  for (const example of examples) assert.equal(decision(example), example.expected, example.name);
});

test("the driver checks actual #216 socket replies without a capture or action", () => {
  let checked = 0;
  const { cases, counts } = runTrial((sample) => {
    checked++;
    return decision(sample);
  });
  assert.equal(checked, examples.length);
  assert.deepEqual(
    cases,
    examples.map(({ name, expected }) => ({ name, decision: expected })),
  );
  assert.deepEqual(counts, { status: examples.length + 110, capture: 0, act: 0 });
});

test("incomplete or extended evidence never advances to permission checks", () => {
  const ready = examples.find(({ name }) => name === "ready");
  const { value } = ready.reply;
  for (const field of Object.keys(value)) {
    const partial = { ...value };
    delete partial[field];
    for (const changed of [partial, { ...value, [field]: "unknown" }]) {
      assert.notEqual(decision({ ...ready, reply: { value: changed } }), "check_permission", field);
    }
  }
  for (const reply of [
    { value: { ...value, screenshot: "unexpected" } },
    { value, error: "conflict" },
    { value: null },
    [],
    true,
    undefined,
  ]) {
    assert.notEqual(decision({ ...ready, reply }), "check_permission");
  }
});

test("a stale waiting report cannot keep showing a retired confirmation", () => {
  const waiting = examples.find(({ name }) => name === "confirmation");
  assert.equal(decision({ ...waiting, elapsedMs: waiting.target.maxAgeMs }), "stale");
});
