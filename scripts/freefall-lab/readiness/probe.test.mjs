import assert from "node:assert/strict";
import test from "node:test";
import { examples } from "./examples.mjs";
import { runTrial, summarize } from "./probe.mjs";

test("every #205 decision survives a real, disposable socket exchange", () => {
  const { cases, counts, benchmark } = runTrial();
  assert.deepEqual(
    cases,
    examples.map(({ name, expected }) => ({ name, decision: expected })),
  );
  assert.deepEqual(counts, { status: examples.length + 110, capture: 0, act: 0 });
  assert.equal(benchmark.warmup, 10);
  assert.equal(benchmark.samples, 100);
  assert.equal(benchmark.failures, 0);
  assert.ok(benchmark.requestBytes > 0);
  assert.ok(benchmark.responseBytes > 0);
  assert.ok(benchmark.medianMs >= 0 && benchmark.p95Ms >= benchmark.medianMs);
});

test("warmup never enters totals, failed probes stay visible, and p95 uses nearest rank", () => {
  function row(ms, ok = true) {
    return { ms, requestBytes: 10, responseBytes: 20, ok };
  }
  const rows = [row(99), ...Array.from({ length: 20 }, (_, i) => row(20 - i)), row(200, false)];
  assert.deepEqual(summarize(rows, 1), {
    warmup: 1,
    samples: 21,
    failures: 1,
    medianMs: 10.5,
    p95Ms: 19,
    requestBytes: 210,
    responseBytes: 420,
  });
  const failed = summarize([row(200, false)], 0);
  assert.equal(failed.medianMs, null);
  assert.equal(failed.p95Ms, null);
});
