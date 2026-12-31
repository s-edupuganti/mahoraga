import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

// Only top-level lab tests are offline by convention. Nested suites have
// separate prerequisites, and test:guards already runs the protocol suite.
const lab = join(import.meta.dirname, "freefall-lab");
if (!lstatSync(lab).isDirectory()) throw new Error("Expected a regular lab directory");
const files = [];
for (const entry of readdirSync(lab, { withFileTypes: true })) {
  const { name } = entry;
  if (!entry.isFile() || !name.endsWith(".test.mjs") || name === "protocol.test.mjs") continue;
  // Node also interprets glob patterns and command-line flags in its arguments.
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*\.test\.mjs$/.test(name)) {
    throw new Error("Unexpected offline lab test name");
  }
  files.push(name);
}
// Without explicit paths, node --test would recursively discover nested suites.
if (!files.length) throw new Error("No offline lab tests found");
console.log("Offline lab tests:", files.sort().join(", "));
const result = spawnSync(
  process.execPath,
  ["--test", "--test-concurrency=1", "--test-timeout=60000", ...files],
  { cwd: lab, stdio: "inherit", timeout: 120_000 },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
