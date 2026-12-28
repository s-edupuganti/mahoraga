#!/usr/bin/env node
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { parseArgs, promisify } from "node:util";
import { LabError } from "./control.mjs";
import { runLab, table } from "./lab.mjs";

const USAGE = "Usage: node scripts/freefall-lab/run.mjs [--settle-ms 200] [--out card.json]";

function readOptions() {
  let values;
  try {
    ({ values } = parseArgs({
      options: { "settle-ms": { type: "string", default: "200" }, out: { type: "string" } },
    }));
  } catch (error) {
    throw new LabError(`${error.message}\n${USAGE}`);
  }
  if (!/^\d{1,4}$/.test(values["settle-ms"])) {
    throw new LabError(`--settle-ms takes 0 to 9999.\n${USAGE}`);
  }
  return { settleMs: Number(values["settle-ms"]), out: values.out };
}

try {
  if (process.platform !== "darwin") throw new LabError("The lab needs a Mac with Freefall.");
  const { settleMs, out } = readOptions();
  console.log("Hands off the mouse and keyboard until the table is here. Ctrl+C stops the lab.");
  const result = await runLab({
    home: homedir(),
    settleMs,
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
