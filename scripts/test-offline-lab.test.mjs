import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("the baseline runs the offline siblings once after the existing protocol guard", () => {
  const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const stages = scripts["test:baseline"].split(" && ");
  assert.deepEqual(stages.slice(0, 2), ["pnpm test:guards", "pnpm test:offline-lab"]);
  assert.equal(stages.filter((stage) => stage === "pnpm test:offline-lab").length, 1);
  assert.deepEqual(
    scripts["test:guards"].split(" ").filter((word) => word.startsWith("scripts/freefall-lab/")),
    ["scripts/freefall-lab/protocol.test.mjs"],
  );
  assert.equal(
    scripts["test:offline-lab"],
    "node --test scripts/test-offline-lab.test.mjs && node scripts/test-offline-lab.mjs",
  );
});

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "offline-lab-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = join(root, "test-offline-lab.mjs");
  copyFileSync(new URL("./test-offline-lab.mjs", import.meta.url), script);
  const env = { ...process.env };
  // Run a separate CLI. Node suppresses nested test discovery in a test worker.
  delete env.NODE_TEST_CONTEXT;
  function run() {
    const result = spawnSync(process.execPath, [script], {
      cwd: root,
      env,
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return { status: result.status, output: result.stdout + result.stderr };
  }
  return { root, lab: join(root, "freefall-lab"), run };
}

test("discover new regular sibling tests once, propagate a failure and never expand an empty list", (t) => {
  const { root, lab, run } = fixture(t);
  const journal = join(root, "calls");
  const record = `import test from "node:test";
    import { appendFileSync } from "node:fs";
    import { basename } from "node:path";
    test("record execution", () => appendFileSync(${JSON.stringify(journal)}, basename(import.meta.filename) + "\\n"));`;
  const entries = () => readFileSync(journal, "utf8").trim().split("\n");
  mkdirSync(lab);
  for (const name of ["run.mjs", "run-series.mjs", "protocol.test.mjs", "extra.test.mjs.bak"]) {
    writeFileSync(join(lab, name), record);
  }
  for (const folder of ["dense", "directory.test.mjs"]) {
    mkdirSync(join(lab, folder));
    writeFileSync(join(lab, folder, "nested.test.mjs"), record);
  }
  if (process.platform !== "win32") symlinkSync("run.mjs", join(lab, "link.test.mjs"));

  const empty = run();
  assert.notEqual(empty.status, 0);
  assert.match(empty.output, /No offline lab tests/);
  writeFileSync(join(lab, "summary.test.mjs"), record);
  const first = run();
  assert.equal(first.status, 0, first.output);
  assert.deepEqual(entries(), ["summary.test.mjs"]);

  writeFileSync(
    join(lab, "batch-field.test.mjs"),
    `${record}
    test("synthetic sibling", () => { throw new Error("fixture failure"); });`,
  );
  const next = run();
  assert.notEqual(next.status, 0);
  assert.match(next.output, /fixture failure/);
  assert.deepEqual(entries(), ["summary.test.mjs", "batch-field.test.mjs", "summary.test.mjs"]);
});

test("reject a flag or pattern before passing paths to Node", (t) => {
  for (const name of ["--option.test.mjs", "[ab].test.mjs"]) {
    const { lab, run } = fixture(t);
    mkdirSync(lab);
    writeFileSync(join(lab, name), "");
    const result = run();
    assert.notEqual(result.status, 0);
    assert.match(result.output, /Unexpected offline lab test name/);
  }
});

test("refuse a linked lab directory", (t) => {
  const { root, lab, run } = fixture(t);
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, "hidden.test.mjs"), "");
  symlinkSync(elsewhere, lab, "junction");
  const result = run();
  assert.notEqual(result.status, 0);
  assert.match(result.output, /Expected a regular lab directory/);
});
