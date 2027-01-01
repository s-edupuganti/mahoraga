import { isDeepStrictEqual as same } from "node:util";
import { timings } from "../lab.mjs";

// The expected cases are fixed independently of what the runner returned.
const perGroup = 20;
const groups = ["direct", "delegated"].flatMap((route) =>
  ["click", "insert"].map((action) => ({ route, action })),
);
const tick = (n) => Number.isSafeInteger(n) && n >= 0;

function sample(row, id, previous) {
  const { start, end, before, dispatch, frames, ack, verify, ...claim } = row;
  const matches = (record, kind, fields) =>
    tick(record?.ms) && same(record, { ...id, kind, ms: record.ms, ...fields });
  const frame = (f, state) =>
    tick(f?.seq) &&
    tick(f.capturedMs) &&
    f.capturedMs <= f.ms &&
    matches(f, "frame", { capturedMs: f.capturedMs, seq: f.seq, state });
  const expected = id.action === "click" ? "selected" : "exact-insertion";
  if (
    !same(claim, { trial: id.trial, outcome: "ok" }) ||
    !matches(start, "model-start") ||
    !matches(end, "model-end") ||
    !frame(before, "empty") ||
    !matches(dispatch, "dispatch") ||
    !matches(ack, "acknowledged") ||
    !tick(verify.effectMs) ||
    !matches(verify, "fixture", {
      effectMs: verify.effectMs,
      effects: 1,
      otherEffects: 0,
      state: expected,
    }) ||
    !Array.isArray(frames)
  )
    return;
  if (
    start.ms <= previous.ms ||
    end.ms < start.ms ||
    before.capturedMs < end.ms ||
    before.seq <= previous.seq ||
    dispatch.ms < before.ms ||
    ack.ms < dispatch.ms ||
    verify.effectMs <= dispatch.ms ||
    verify.ms < ack.ms
  )
    return;

  // The first matching frame may precede the controller's reply. Keep watching
  // until verification, including changes to a visually identical replacement.
  let first;
  let last = before;
  for (const observation of frames) {
    if (frame(observation, expected)) first ??= observation;
    else if (first !== undefined || !frame(observation, "empty")) return;
    if (
      observation.seq <= last.seq ||
      observation.ms <= last.ms ||
      observation.capturedMs <= dispatch.ms ||
      observation.capturedMs <= last.capturedMs
    )
      return;
    last = observation;
  }
  if (!first || first.capturedMs < verify.effectMs || verify.ms < last.ms) return;
  previous.ms = verify.ms;
  previous.seq = last.seq;
  return {
    model: end.ms - start.ms,
    visible: first.ms - dispatch.ms,
    verification: verify.ms - dispatch.ms,
  };
}

function measure(input) {
  const { synthetic, superseded, rows, ...identity } = input;
  const { run, suite, app, controller, clock } = identity;
  if (
    synthetic !== true ||
    typeof superseded !== "boolean" ||
    !Array.isArray(rows) ||
    !same(identity, { run, suite, app, controller, clock }) ||
    ![run, suite, app, controller].every(
      (s) => typeof s === "string" && /^[\w.-]{1,64}$/.test(s),
    ) ||
    clock !== "monotonic-ms-" + run
  )
    throw new Error("Expected one labelled synthetic feedback run.");

  const trials = new Map();
  let unexpected = 0;
  for (const row of rows) {
    const n = row?.trial;
    if (!tick(n) || n < 1 || n > perGroup * groups.length) unexpected++;
    else trials.set(n, trials.has(n) ? null : row);
  }

  let trial = 0;
  const previous = { ms: -1, seq: -1 };
  const measurements = groups.map(({ route, action }) => {
    const counts = {
      expected: perGroup,
      verified: 0,
      held: 0,
      failed: 0,
      unknown: 0,
      uncertain: 0,
      missing: 0,
    };
    const samples = [];
    for (let i = 0; i < perGroup; i++) {
      const row = trials.get(++trial);
      if (row === undefined) counts.missing++;
      else if (["held", "unknown", "uncertain"].includes(row?.outcome)) counts[row.outcome]++;
      else if (row?.outcome !== "ok") counts.failed++;
      else if (!row.ack || !row.verify) counts.uncertain++;
      else {
        const target = (action === "click" ? "button-" : "field-") + trial;
        const instance = run + "-" + trial;
        const result = sample(
          row,
          { ...identity, route, action, target, instance, trial },
          previous,
        );
        if (result) samples.push(result);
        else counts.failed++;
      }
    }
    counts.verified = samples.length;
    return { route, action, counts, samples };
  });
  const eligible =
    !superseded &&
    unexpected === 0 &&
    measurements.every(({ counts }) => counts.verified === counts.expected);
  const report = {
    synthetic: true,
    superseded,
    unexpected,
    groups: measurements.map(({ samples, ...group }) => ({
      ...group,
      ms: eligible ? summarize(samples) : null,
    })),
  };
  return { report, eligible, measurements };
}

function summarize(samples, baseline) {
  return Object.fromEntries(
    ["model", "visible", "verification"].map((metric) => {
      const values = samples.map(
        (sample, i) => sample[metric] - (baseline ? baseline[i][metric] : 0),
      );
      const { median, p95 } = timings(values);
      return [metric, { median, p95 }];
    }),
  );
}

export function score(input) {
  return measure(input).report;
}

export function compare(before, after) {
  const a = measure(before);
  const b = measure(after);
  const comparable =
    a.eligible && b.eligible && before.suite === after.suite && before.run !== after.run;
  return {
    synthetic: true,
    baseline: a.report,
    candidate: b.report,
    paired: comparable
      ? b.measurements.map(({ route, action, samples }, i) => ({
          route,
          action,
          pairs: samples.length,
          deltaMs: summarize(samples, a.measurements[i].samples),
        }))
      : null,
  };
}
