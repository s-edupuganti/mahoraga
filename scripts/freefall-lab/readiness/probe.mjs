import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { timings } from "../lab.mjs";
import { examples } from "./examples.mjs";
import { verdict } from "./verdict.mjs";

const WARMUP = 10;
const SAMPLES = 100;

export function summarize(rows, warmup) {
  const measured = rows.slice(warmup);
  const successful = measured.filter((row) => row.ok).map((row) => row.ms);
  const stats = successful.length ? timings(successful) : null;
  return {
    warmup,
    samples: measured.length,
    failures: measured.length - successful.length,
    medianMs: stats?.median ?? null,
    p95Ms: stats?.p95 ?? null,
    requestBytes: measured.reduce((total, row) => total + row.requestBytes, 0),
    responseBytes: measured.reduce((total, row) => total + row.responseBytes, 0),
  };
}

export function runTrial(decide = verdict) {
  const ready = examples.find(({ name }) => name === "ready");
  const schedule = [...examples, ...Array(WARMUP + SAMPLES).fill(ready)];
  const worker = fileURLToPath(new URL("../connected/status_trial.py", import.meta.url));
  const result = spawnSync("python3", ["-E", "-s", "-B", worker], {
    input: JSON.stringify(schedule.map(({ request, reply }) => ({ request, reply }))),
    encoding: "utf8",
    timeout: 30000,
  });
  if (result.status !== 0) throw new Error("Offline probe worker failed.");
  const { counts, rows } = JSON.parse(result.stdout);
  if (rows.length !== schedule.length) throw new Error("Incomplete probe trial.");

  // Recover only the envelope that actually arrived. Keep caller evidence from the original case.
  const received = ({ index, error }) => (error === "disconnected" ? null : schedule[index]?.reply);
  const cases = examples.map((example, i) => ({
    name: example.name,
    decision: decide({ ...example, reply: received(rows[i]) }),
  }));
  const samples = rows.slice(examples.length).map((row) => ({
    ...row,
    ok: isDeepStrictEqual(received(row), ready.reply),
  }));
  return { cases, counts, benchmark: summarize(samples, WARMUP) };
}

if (import.meta.main) {
  const { cases, counts, benchmark } = runTrial();
  console.log(JSON.stringify({ scope: "offline transport only", cases, counts, benchmark }));
}
