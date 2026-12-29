import { readFileSync } from "node:fs";
import { timings } from "./lab.mjs";
import { planSeries } from "./series.mjs";

function requireRow(condition) {
  if (!condition) throw new Error("Invalid Drive series");
}

const count = (value) => Number.isSafeInteger(value) && value >= 0;
const elapsed = (value) => Number.isFinite(value) && value >= 0;

function checkEvidence(row, previous, stopped) {
  const { result, hit, dispatchMs, eventMs, replyMs, ackMs, rejected, visibleMs } = row;
  const { beforeSeq, lastSeq, visibleSeq, staleFrames, unrelatedFrames, captureMs } = row;
  const sent = dispatchMs !== null;
  const visible = visibleSeq !== null;
  requireRow(typeof rejected === "boolean" && count(staleFrames) && count(unrelatedFrames));
  requireRow(row.sourceTimestampMissing === (captureMs === null));
  requireRow(captureMs === null || (visible && Number.isFinite(captureMs)));
  requireRow(beforeSeq === null || count(beforeSeq));
  requireRow((result === "skip") === stopped);
  if ("reason" in row) requireRow(row.correct === false && typeof row.reason === "string");
  if (!sent) {
    requireRow(
      [hit, eventMs, replyMs, ackMs, lastSeq, visibleSeq, visibleMs].every((v) => v === null),
    );
    requireRow(!rejected && staleFrames === 0 && unrelatedFrames === 0);
    requireRow(
      stopped
        ? row.correct === null && beforeSeq === null
        : result === "fail" && row.correct === false,
    );
    return;
  }

  requireRow(!stopped && count(beforeSeq) && elapsed(dispatchMs));
  if (previous) {
    requireRow(beforeSeq > previous.visibleSeq && dispatchMs > previous.dispatchMs);
  }
  requireRow(lastSeq === null || (count(lastSeq) && lastSeq >= beforeSeq));
  requireRow(
    visible
      ? lastSeq === visibleSeq && visibleSeq > beforeSeq && elapsed(visibleMs)
      : visibleMs === null,
  );
  requireRow(hit === null || typeof hit === "string");
  requireRow(eventMs === null || Number.isFinite(eventMs));
  requireRow(replyMs === null || elapsed(replyMs));
  requireRow(ackMs === null || (ackMs === replyMs && !rejected));
  requireRow(!rejected || replyMs !== null);

  if (result === "ok") {
    requireRow(
      row.correct === true && hit === row.target && elapsed(eventMs) && ackMs !== null && visible,
    );
  } else {
    // An observed hit can precede a lost reply. It cannot resolve the outcome.
    const uncertain = ackMs === null && !rejected;
    requireRow(row.correct === false && result === (uncertain ? "unknown" : "fail"));
  }
}

function summarize(rows) {
  const seed = rows[0].seed;
  const plan = planSeries(seed);
  requireRow(rows.length <= plan.length);
  let firstProblem = null;
  for (const [i, row] of rows.entries()) {
    const step = plan[i];
    requireRow(row.version === 1 && row.seed === seed && row.trial === i + 1);
    requireRow(
      row.action === step.action &&
        row.target === step.target &&
        row.destination === step.destination,
    );
    checkEvidence(row, rows[i - 1], firstProblem !== null);
    if (!firstProblem && row.result !== "ok")
      firstProblem = { trial: row.trial, result: row.result };
  }

  const planned = plan.filter(({ action }) => action === "click").length;
  const clicks = rows.slice(0, planned);
  const times = clicks.filter((row) => row.result === "ok").map((row) => row.visibleMs);
  const stats = times.length ? timings(times) : null;
  const total = (result) => clicks.filter((row) => row.result === result).length;
  const complete = rows.length === plan.length;
  return {
    seed,
    complete,
    passed: complete && firstProblem === null,
    firstProblem,
    clicks: {
      planned,
      verified: times.length,
      failed: total("fail"),
      unknown: total("unknown"),
      skipped: total("skip"),
      missing: planned - clicks.length,
      within350Ms: times.filter((ms) => ms <= 350).length,
    },
    visibleMs: {
      median: stats?.median ?? null,
      p95: stats?.p95 ?? null,
      max: stats ? Math.max(...times) : null,
    },
    scroll: rows[planned]?.result ?? "missing",
    drag: rows[planned + 1]?.result ?? "missing",
  };
}

try {
  const rows = readFileSync(0, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  const report = summarize(rows);
  console.log(JSON.stringify(report));
  if (!report.passed) process.exitCode = 1;
} catch {
  console.error("Expected one version 1 Drive series on stdin.");
  process.exitCode = 2;
}
