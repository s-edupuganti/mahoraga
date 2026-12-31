import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";

// Run the actual check sequence with temporary doubles for every external boundary.
// No socket, real home, browser or clock race between the contradictory report and a good one.
const dir = mkdtempSync(join(tmpdir(), "batch-evidence-"));
after(() => rmSync(dir, { recursive: true, force: true }));
copyFileSync(new URL("./lab.mjs", import.meta.url), join(dir, "lab.mjs"));
writeFileSync(
  join(dir, "control.mjs"),
  `
  export class LabError extends Error {}
  export const findFreefall = () => 1;
  export const ask = (respond, _port, request) => respond(request);
`,
);
writeFileSync(
  join(dir, "page.mjs"),
  `
  export const startPage = () => {
    const page = {close() {}};
    page.url = page;
    return page;
  };
`,
);
writeFileSync(
  join(dir, "picture.mjs"),
  `
  export const readPicture = () => null;
  export const showsNewestClick = () => true;
  export const aimAt = (_, __, target) => ({x:target === "button" ? 1 : 2, y:1});
`,
);
const { runLab } = await import(pathToFileURL(join(dir, "lab.mjs")));

async function trial({ mode = "drive", at = 0, change = {}, miss = 0 } = {}) {
  const actions = [];
  let frame = 0,
    batch = 0;
  let report = {
    page: "fixture",
    n: 1,
    visible: true,
    focused: mode === "drive",
    inputFocused: false,
    edits: 0,
    inputValue: "",
    clicks: 0,
    button: { x: 0, y: 0, width: 2, height: 2 },
  };
  const queue = [];
  const openPage = async (page) => {
    page.next = () => ({ ...report, n: ++report.n });
    page.waitFor = (fits) => {
      // A more recent, healthy report cannot excuse the first contradiction.
      for (const sample of [...queue.splice(0), { ...report }]) if (fits(sample)) return sample;
    };
  };
  const home = ({ op, lines }) => {
    if (op === "observe") return { mode, seq: ++frame, jpeg: "" };
    assert.equal(op, "act");
    if (lines.length > 1) {
      actions.push("batch");
      batch++;
      const before = { ...report };
      const word = JSON.parse(lines.at(-1).slice(5));
      const inputValue = batch === miss ? report.inputValue + "mahoraga-ok" + word : word;
      // Unchanged samples and legitimate intermediate edits are not a completed trial.
      if (batch === 1) queue.push(before);
      else
        queue.push({
          ...report,
          n: ++report.n,
          edits: report.edits + 1,
          inputValue: report.inputValue + "mahoraga-ok",
        });
      report = {
        ...report,
        n: report.n + 1,
        edits: report.edits + (batch === 1 ? 1 : 8),
        inputValue,
      };
      if (batch === at) {
        queue.push({ ...report, ...(typeof change === "function" ? change(before) : change) });
        report.n++;
        report.edits++;
      }
    } else if (batch) actions.push(lines[0].split(" ")[0]);
    else if (lines[0] === "click 2 1") report.inputFocused = true;
    else {
      assert.equal(lines[0], "click 1 1");
      report.clicks++;
      report.lastClick = { type: "click", clientX: 1, clientY: 1 };
    }
    return lines.map((line) => line + " (ok)");
  };
  const result = await runLab({ home, settleMs: 0, batchRepeats: 2, openPage });
  return { ...result, actions };
}

for (const [reason, change] of [
  ["no edit", (before) => ({ edits: before.edits })],
  ["lost field focus", { inputFocused: false }],
  ["hidden page", { visible: false }],
  ["lost foreground", { focused: false }],
  ["stale report", (before) => ({ n: before.n })],
  ["different page", { page: "other" }],
  ["missing edit count", { edits: undefined }],
  ["unsafe edit count", { edits: Number.MAX_SAFE_INTEGER + 1 }],
  ["missing report number", { n: undefined }],
])
  for (const at of [1, 2])
    test(`batch ${at} matching word with ${reason} stops all later actions`, async () => {
      const { passed, card, actions, rows } = await trial({ at, change });
      assert.equal(passed, false);
      assert.equal(card.batchPass, false);
      assert.equal(card.batchPassedCount, at - 1);
      assert.equal(card.batchTotalCount, 2);
      assert.deepEqual(actions, Array(at).fill("batch"));
      assert.equal(rows.at(-1).result, "skip");
      assert.doesNotMatch(JSON.stringify(rows), /mahoraga-ok|verified/);
    });

test("a partial report without a field value cannot be repaired by a later match", async () => {
  const { passed, card, actions } = await trial({ at: 1, change: { inputValue: undefined } });
  assert.deepEqual([passed, card.batchPassedCount, actions], [false, 0, ["batch"]]);
});

for (const mode of ["drive", "background"])
  test(`${mode} accepts fresh field reports across different edit counts`, async () => {
    const { passed, card, actions } = await trial({ mode });
    assert.equal(passed, true);
    assert.equal(card.batchPassedCount, 2);
    assert.deepEqual(actions, ["batch", "batch", "point"]);
  });

test("a recognized missed Select All can continue only with field evidence", async () => {
  const known = await trial({ miss: 1 });
  assert.deepEqual(
    [known.passed, known.card.batchPassedCount, known.actions],
    [false, 1, ["batch", "batch"]],
  );
  const stale = await trial({ miss: 1, at: 1, change: { inputFocused: false } });
  assert.deepEqual(
    [stale.passed, stale.card.batchPassedCount, stale.actions],
    [false, 0, ["batch"]],
  );
});
