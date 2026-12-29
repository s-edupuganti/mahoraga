#!/usr/bin/env node
import { execFile } from "node:child_process";
import { closeSync, openSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { parseArgs, promisify } from "node:util";
import { LabError } from "./control.mjs";
import { planSeries, runSeries } from "./series.mjs";

const USAGE =
  "Usage: node scripts/freefall-lab/run-series.mjs --drive --seed 123 --out trials.jsonl";

function options() {
  let values;
  try {
    ({ values } = parseArgs({
      options: { drive: { type: "boolean" }, seed: { type: "string" }, out: { type: "string" } },
    }));
  } catch {
    throw new LabError(USAGE);
  }
  if (!values.drive || !/^\d{1,10}$/.test(values.seed) || !values.out) throw new LabError(USAGE);
  const seed = Number(values.seed);
  planSeries(seed); // Validate before reserving a new file or accessing the desktop.
  return { seed, out: values.out };
}

let file;
try {
  const { seed, out } = options();
  if (process.platform !== "darwin") throw new LabError("The lab needs a Mac with Freefall.");
  try {
    file = openSync(out, "wx", 0o600);
  } catch {
    throw new LabError("Choose a new file in a writable directory for --out.");
  }
  console.log(
    "Drive will click, scroll and drag. Leave the reserved Mac untouched until the run finishes.",
  );
  const { passed, rows } = await runSeries({
    seed,
    home: homedir(),
    openPage: (url) =>
      promisify(execFile)("/usr/bin/open", [url], { timeout: 10_000 }).catch(() => {
        throw new LabError("Could not open the fixture.");
      }),
    onRow: (row) => writeFileSync(file, JSON.stringify(row) + "\n"),
  });
  const count = rows.filter((row) => row.correct && row.action === "click").length;
  console.log(count + " of 20 clicks verified. Trial details saved to the requested file.");
  if (!passed) {
    const failed = rows.find((row) => row.correct === false);
    throw new LabError("Stopped at trial " + failed.trial + ". " + failed.reason);
  }
} catch (error) {
  console.error(
    error instanceof LabError
      ? error.message
      : "The series stopped unexpectedly. Check the fixture and output file before continuing.",
  );
  process.exitCode = 1;
} finally {
  if (file !== undefined) closeSync(file);
}
