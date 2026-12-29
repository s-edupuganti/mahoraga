import assert from "node:assert/strict";
import test from "node:test";
import { createRecorder } from "./recorder.mjs";

const first = { scene: 1, revision: 1, side: "left" };

function fixture() {
  let now = 100;
  const recorder = createRecorder(1000, () => now);
  recorder.expect(first);
  return {
    recorder,
    advance(ms) {
      now += ms;
    },
  };
}

test("only the first correct proposal counts, using elapsed time on the recorder", () => {
  const { recorder, advance } = fixture();
  advance(12);
  assert.equal(recorder.record({ ...first, side: "right" }), "incorrect");
  advance(3);
  assert.equal(recorder.record(first), "accepted");
  assert.equal(recorder.record(first), "duplicate");
  assert.deepEqual(recorder.latencies, [15]);
});

test("a changed scene or typed correction invalidates a pending proposal even on the same side", () => {
  const { recorder } = fixture();
  recorder.expect({ ...first, scene: 2 });
  assert.equal(recorder.record(first), "stale");
  recorder.expect({ ...first, scene: 2, revision: 2 });
  assert.equal(recorder.record({ ...first, scene: 2 }), "stale");
  assert.equal(recorder.record({ ...first, scene: 2, revision: 2 }), "accepted");
  assert.deepEqual(recorder.latencies, [null, null, 0]);
});

test("reject malformed input and extra action fields", () => {
  const { recorder } = fixture();
  for (const bad of [
    null,
    {},
    "left",
    { ...first, side: "middle" },
    { ...first, scene: "1" },
    { ...first, action: "click" },
  ]) {
    assert.equal(recorder.record(bad), "invalid");
  }
  assert.deepEqual(recorder.latencies, [null]);
});

test("the deadline includes all steps, with no grace period or reset", () => {
  const { recorder, advance } = fixture();
  advance(900);
  recorder.expect(first);
  advance(100);
  assert.equal(recorder.record(first), "late");
  advance(1);
  assert.equal(recorder.record(first), "late");
  assert.deepEqual(recorder.latencies, [null, null]);
});

test("Stop rejects all subsequent proposals and cannot be undone by a new expectation", () => {
  const { recorder } = fixture();
  recorder.stop();
  assert.equal(recorder.record(first), "stopped");
  assert.throws(() => recorder.expect(first), /stopped/);
  assert.deepEqual(recorder.latencies, [null]);
});
