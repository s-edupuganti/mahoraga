import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./fixture.mjs";
import { compare, score } from "./score.mjs";

test("model, first correct visible effect and verification are separate for both Pi routes", () => {
  const input = fixture();
  // A visible change may arrive before the acknowledgement. A later matching
  // picture must not replace the first. A second case acknowledges first.
  const [first, second] = input.rows.slice(9);
  const visible = first.frames[1];
  first.frames.push({
    ...visible,
    seq: visible.seq + 1,
    ms: visible.ms + 7,
    capturedMs: visible.ms + 6,
  });
  second.ack.ms = second.dispatch.ms + 1;
  const report = score(input);
  assert.equal(report.synthetic, true);
  assert.equal(report.groups.length, 4);
  assert.deepEqual(
    report.groups.map((g) => [g.route, g.action]),
    [
      ["direct", "click"],
      ["direct", "insert"],
      ["delegated", "click"],
      ["delegated", "insert"],
    ],
  );
  for (const group of report.groups) {
    const model = group.route === "direct" ? 40 : 50;
    const effect = group.action === "click" ? 20 : 40;
    assert.deepEqual(group.counts, {
      expected: 20,
      verified: 20,
      held: 0,
      failed: 0,
      unknown: 0,
      uncertain: 0,
      missing: 0,
    });
    assert.deepEqual(group.ms, {
      model: { median: model + 10.5, p95: model + 19 },
      visible: { median: effect + 10.5, p95: effect + 19 },
      verification: { median: effect + 20.5, p95: effect + 29 },
    });
  }
});

test("the denominator comes from the plan even with absent or duplicate trials", () => {
  const input = fixture();
  for (const [i, outcome] of ["held", "unknown", "uncertain", "failed"].entries())
    input.rows[i] = { trial: i + 1, outcome };
  input.rows.splice(4, 1);
  input.rows.push(input.rows[4]);
  const report = score(input);
  assert.deepEqual(report.groups[0].counts, {
    expected: 20,
    verified: 14,
    held: 1,
    unknown: 1,
    uncertain: 1,
    failed: 2,
    missing: 1,
  });
  assert.equal(report.groups[0].ms, null);
  for (const group of score({ ...input, rows: [] }).groups) {
    assert.equal(group.counts.missing, 20);
    assert.equal(group.ms, null);
  }
});

for (const [name, change] of Object.entries({
  "wrong build": (r) => (r.verify.app = "other"),
  "wrong controller": (r) => (r.ack.controller = "other"),
  "wrong run": (r) => (r.frames[1].run = "old"),
  "wrong route": (r) => (r.start.route = "delegated"),
  "wrong action": (r) => (r.dispatch.action = "click"),
  "wrong trial": (r) => r.verify.trial++,
  "wrong field": (r) => (r.frames[1].target = "field-22"),
  "late same-label replacement": (r) => (r.verify.instance = "other"),
  "missing field identity": (r) => delete r.dispatch.instance,
  "pre-existing result": (r) => (r.before.state = r.verify.state),
  "stale capture after dispatch": (r) => (r.frames[0].capturedMs = r.dispatch.ms),
  "reused frame": (r) => (r.frames[1].seq = r.frames[0].seq),
  "reused previous trial frame": (r) => (r.before.seq = 203),
  "wrong observed state": (r) => (r.frames[1].state = "selected"),
  "changed after success": (r) =>
    r.frames.push({
      ...r.frames[1],
      seq: 214,
      ms: r.verify.ms - 1,
      capturedMs: r.verify.ms - 2,
      state: "empty",
    }),
  "no independent observer": (r) => (r.verify.kind = "acknowledged"),
  "no observed effect time": (r) => delete r.verify.effectMs,
  "effect predating dispatch": (r) => (r.verify.effectMs = r.dispatch.ms - 1),
  "picture predating effect": (r) => (r.verify.effectMs = r.frames[1].capturedMs + 1),
  "two edits": (r) => (r.verify.effects = 2),
  "another effect": (r) => (r.verify.otherEffects = 1),
  "wrong final value": (r) => (r.verify.state = "empty"),
  "lost acknowledgement": (r) => delete r.ack,
  "contradictory receipt": (r) => (r.ack.denied = true),
  "uncertain dispatch": (r) => (r.outcome = "uncertain"),
  "mixed clocks": (r) => (r.start.clock = "wall"),
  "backwards model time": (r) => (r.end.ms = r.start.ms - 1),
  "overlapping cases": (r) => (r.start.ms = 20000),
  "inverted capture": (r) => (r.frames[1].capturedMs = r.frames[1].ms + 1),
  "verification before acknowledgement": (r) => (r.verify.ms = r.ack.ms - 1),
  "invalid time": (r) => (r.ack.ms = NaN),
})) {
  test("no credit for " + name, () => {
    const input = fixture();
    change(input.rows[20]);
    const group = score(input).groups[1];
    assert.equal(group.counts.verified, 19);
    assert.equal(group.ms, null);
  });
}

test("pair by planned case, then compute percentiles of individual differences", () => {
  const candidate = fixture("B", 4);
  const first = candidate.rows[0];
  first.frames[1].ms += 20;
  first.ack.ms += 20;
  first.verify.ms += 20;
  candidate.rows.reverse();
  const report = compare(fixture(), candidate);
  assert.equal(report.synthetic, true);
  assert.equal(report.paired.length, 4);
  for (const group of report.paired) {
    assert.equal(group.pairs, 20);
    assert.deepEqual(group.deltaMs.model, { median: 0, p95: 0 });
    assert.deepEqual(group.deltaMs.visible, { median: 4, p95: 4 });
    assert.deepEqual(group.deltaMs.verification, { median: 4, p95: 4 });
  }
});

test("a fast loser cannot earn a comparison, even for its intact groups", () => {
  const fast = fixture("B", -10);
  fast.rows[79].outcome = "failed";
  const report = compare(fixture(), fast);
  assert.equal(report.paired, null);
  assert.equal(report.candidate.groups[3].counts.failed, 1);
  assert.ok(report.candidate.groups.every((g) => g.ms === null));
});

test("superseded, same-run, mismatched or incomplete cohorts cannot be compared", () => {
  const stale = { ...fixture("B"), superseded: true };
  assert.ok(score(stale).groups.every((g) => g.ms === null));
  const missing = fixture("B");
  missing.rows.pop();
  const extra = fixture("B");
  extra.rows.push({ trial: 81, outcome: "ok" });
  for (const other of [stale, fixture(), fixture("B", 0, "another"), missing, extra]) {
    assert.equal(compare(fixture(), other).paired, null);
    assert.equal(compare(other, fixture()).paired, null);
  }
});

test("the scorer refuses unlabelled or non-monotonic input", () => {
  for (const change of [{ synthetic: false }, { superseded: null }, { clock: "wall" }, { app: "" }])
    assert.throws(() => score({ ...fixture(), ...change }), /synthetic/i);
});
