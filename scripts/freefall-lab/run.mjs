#!/usr/bin/env node
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { parseArgs, promisify } from "node:util";
import { LabError } from "./control.mjs";
import { runLab, table } from "./lab.mjs";

const USAGE =
  "Usage: node scripts/freefall-lab/run.mjs [--settle-ms 350] [--pace-ms 100] [--batch-repeats 1] [--out card.json]";

function readOptions() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        "settle-ms": { type: "string", default: "350" },
        "pace-ms": { type: "string", default: "100" },
        "batch-repeats": { type: "string", default: "1" },
        out: { type: "string" },
      },
    }));
  } catch (error) {
    throw new LabError(`${error.message}\n${USAGE}`);
  }
  const number = (name, min, max) => {
    const value = /^\d{1,4}$/.test(values[name]) ? Number(values[name]) : NaN;
    if (value >= min && value <= max) return value;
    throw new LabError(`--${name} takes ${min} to ${max}.\n${USAGE}`);
  };
  return {
    settleMs: number("settle-ms", 0, 9999),
    paceMs: number("pace-ms", 0, 9999),
    batchRepeats: number("batch-repeats", 1, 100),
    out: values.out,
  };
}

try {
  if (process.platform !== "darwin") throw new LabError("The lab needs a Mac with Freefall.");
  const { out, ...options } = readOptions();
  console.log("Hands off the mouse and keyboard until the table is here. Ctrl+C stops the lab.");
  const result = await runLab({
    home: homedir(),
    ...options,
    openPage: (url) => promisify(execFile)("/usr/bin/open", [url], { timeout: 10_000 }),
  });
  console.log(table(result));
  if (out) writeFileSync(out, `${JSON.stringify(result.card, null, 2)}\n`);
  if (!result.passed) process.exitCode = 1;
} catch (error) {
  if (!(error instanceof LabError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
