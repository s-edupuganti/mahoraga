import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";

// Run the actual check sequence with temporary doubles for every external boundary.
// No socket, real home, browser or clock race between the contradictory report and a good one.
const dir = mkdtempSync(join(tmpdir(), "batch-evidence-"));
after(() => rmSync(dir, { recursive: true, force: true }));
copyFileSync(new URL("./lab.mjs", import.meta.url), join(dir, "lab.mjs"));
// Run the real control.ask against a synthetic connection. Replace the import
// before loading the copy so even a broken test cannot open a socket.
const control = readFileSync(new URL("./control.mjs", import.meta.url), "utf8");
const net = 'import { createConnection } from "node:net";';
assert.ok(control.includes(net));
writeFileSync(
  join(dir, "wire.mjs"),
  control.replace(
    net,
    `
  let createConnection;
  export function connectWith(connect, ...args) {
    createConnection = connect;
    try { return ask(...args); } finally { createConnection = undefined; }
  }`,
  ),
);
writeFileSync(
  join(dir, "control.mjs"),
  `
  import { connectWith, LabError } from "./wire.mjs";
  export { LabError };
  export const findFreefall = () => 1;
  export const ask = (respond, port, request, timeout, options) =>
    request.lines?.length > 1
      ? connectWith(respond.connect, ${JSON.stringify(dir)}, port, request, timeout, options)
      : respond(request);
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
const { connectWith, LabError } = await import(pathToFileURL(join(dir, "wire.mjs")));

async function trial({
  mode = "drive",
  at = 0,
  change = {},
  miss = 0,
  earlyMatch = false,
  refused = false,
  monitorError = false,
  earlyMonitorError = false,
  beforeDispatch,
  connecting,
  missingAtWrite = false,
  missingLatest = false,
  noEffect = false,
} = {}) {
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
    input: { x: 1, y: 0, width: 2, height: 2 },
    marks: [{ x: 0, y: 0, width: 40, height: 40 }],
  };
  // Like page.mjs, retain only the latest sample. All reports delivered
  // during act are visible only to predicates already subscribed.
  const watchers = new Set();
  let latest = report;
  const publish = (sample) => {
    latest = { ...sample };
    for (const watcher of watchers) watcher(latest);
    return latest;
  };
  const openPage = async (page) => {
    let omitLatest = false;
    page.latest = () => (missingAtWrite ? undefined : latest);
    page.next = () => {
      const aimed = publish({ ...report, n: ++report.n });
      omitLatest = missingLatest && aimed.inputFocused && batch + 1 === at;
      // The page can update between resolving the aim and subscribing.
      // waitFor will synchronously see only this newer report.
      if (beforeDispatch && aimed.inputFocused && batch + 1 === at) {
        report = { ...aimed, n: aimed.n + 1, ...beforeDispatch(aimed) };
        publish(report);
      }
      return aimed;
    };
    page.waitFor = (fits) =>
      new Promise((resolve, reject) => {
        if (!omitLatest && fits(latest)) return resolve(latest);
        if (latest.inputFocused && earlyMonitorError)
          return reject(new Error("private page error"));
        if (latest.inputFocused && monitorError) {
          // Once the write starts, fail before its delayed acknowledgement.
          setImmediate(() => reject(new Error("private page error")));
          return;
        }
        const done = (sample) => {
          clearImmediate(timeout);
          watchers.delete(watcher);
          resolve(sample);
        };
        const watcher = (sample) => fits(sample) && done(sample);
        // Advance a silent wait at the next turn without real deadline sleeps.
        const timeout = setImmediate(done);
        watchers.add(watcher);
      });
    page.close = () => assert.equal(watchers.size, 0);
  };
  const home = async ({ op, lines }) => {
    if (op === "observe") return { mode, seq: ++frame, jpeg: "" };
    assert.equal(op, "act");
    if (lines.length > 1) {
      actions.push("batch");
      batch++;
      if (noEffect && batch === at) return lines.map((line) => line + " (ok)");
      const before = { ...report };
      const word = JSON.parse(lines.at(-1).slice(5));
      const inputValue = batch === miss ? report.inputValue + "mahoraga-ok" + word : word;
      // Unchanged samples and legitimate intermediate edits are not a completed trial.
      if (batch === 1) publish(before);
      else
        publish({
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
        if (earlyMatch) {
          publish(report);
          // Keep the reply pending beyond the initial wait. The next
          // monitor must stay open even with the right word in view.
          await new Promise((resolve) => setImmediate(resolve));
          report.n++;
        }
        publish({ ...report, ...(typeof change === "function" ? change(before) : change) });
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
    publish(report);
    if (monitorError && lines.length > 1) await new Promise((resolve) => setImmediate(resolve));
    if (refused && lines.length > 1) return [];
    return lines.map((line) => line + " (ok)");
  };
  let writes = 0;
  home.connect = () => {
    const socket = new EventEmitter();
    socket.destroy = () => {};
    socket.write = (line) => {
      writes++;
      home(JSON.parse(line)).then(
        (value) => socket.emit("data", Buffer.from(JSON.stringify({ value }) + "\n")),
        () => socket.emit("error"),
      );
    };
    queueMicrotask(() => {
      if (connecting && batch + 1 === at) {
        for (const update of connecting(report)) {
          report = { ...report, n: report.n + 1, ...update };
          publish(report);
        }
      }
      socket.emit("connect");
    });
    return socket;
  };
  const result = await runLab({ home, settleMs: 0, batchRepeats: 2, openPage });
  return { ...result, actions, writes };
}

for (const [reason, connecting, at = 1] of [
  ["word already present", (r) => [{ edits: r.edits + 1, inputValue: "verified" }]],
  ["same-value edit", (r) => [{ edits: r.edits + 1 }], 2],
  ["temporary field blur", () => [{ inputFocused: false }, { inputFocused: true }]],
  ["temporarily hidden page", () => [{ visible: false }, { visible: true }]],
  ["moved field", (r) => [{ input: { ...r.input, x: 3 } }]],
]) {
  test(`no batch write after ${reason} while connecting`, async () => {
    const { writes, passed, card, actions } = await trial({ connecting, at, noEffect: true });
    assert.deepEqual(
      [writes, passed, card.batchPassedCount, actions],
      [at - 1, false, at - 1, Array(at - 1).fill("batch")],
    );
  });
}

test("a heartbeat while connecting still permits one write per valid batch", async () => {
  const { writes, passed, card } = await trial({ connecting: () => [{}], at: 1 });
  assert.deepEqual([writes, passed, card.batchPassedCount], [2, true, 2]);
});

test("a missing latest sample and a failed monitor both veto the pending write", async () => {
  for (const options of [{ missingAtWrite: true }, { earlyMonitorError: true }]) {
    const { writes, passed, card, actions } = await trial({
      connecting: () => [],
      at: 1,
      ...options,
    });
    assert.deepEqual([writes, passed, card.batchPassedCount, actions], [0, false, 0, []]);
  }
});

test("an unchanged but late connection cannot send against a stale aim", async (t) => {
  const connecting = () => {
    const late = performance.now() + 3_000;
    t.mock.method(performance, "now", () => late);
    return [{}];
  };
  const { writes, passed, card, actions } = await trial({ connecting, at: 1 });
  assert.deepEqual([writes, passed, card.batchPassedCount, actions], [0, false, 0, []]);
});

for (const failure of ["before connect", "during the check", "throwing check"]) {
  test(`connection failure (${failure}) never writes or publishes private details`, async () => {
    const socket = new EventEmitter();
    let writes = 0,
      closed = 0,
      checks = 0;
    socket.destroy = () => closed++;
    socket.write = () => writes++;
    const result = connectWith(() => socket, dir, 1, { op: "act" }, 30_000, {
      beforeWrite: () => {
        checks++;
        if (failure === "during the check") {
          socket.emit("error");
          return true;
        }
        throw new Error("private reason");
      },
    });
    if (failure === "before connect") socket.emit("error");
    socket.emit("connect");
    // Simulate a late event even after destruction.
    socket.emit("connect");
    socket.emit("end");
    await assert.rejects(result, (error) => {
      assert.ok(error instanceof LabError);
      assert.doesNotMatch(error.message, /private reason/);
      if (failure !== "throwing check") assert.match(error.message, /not running/);
      return true;
    });
    assert.deepEqual([writes, closed, checks], [0, 1, failure === "before connect" ? 0 : 1]);
  });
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

for (const [reason, beforeDispatch, at = 1] of [
  ["the expected word already present", (r) => ({ edits: r.edits + 1, inputValue: "verified" })],
  ["another edit", (r) => ({ edits: r.edits + 1, inputValue: "private edit" })],
  ["an edit to the same value", (r) => ({ edits: r.edits + 1 }), 2],
  ["a changed value alone", () => ({ inputValue: "private edit" })],
  ["a different button click", (r) => ({ clicks: r.clicks + 1 })],
  ["a moved field", (r) => ({ input: { ...r.input, x: 3 } }), 2],
  ["shifted calibration", (r) => ({ marks: [{ ...r.marks[0], width: 41 }] })],
  ["a replaced page", () => ({ page: "other" })],
  ["lost field focus", () => ({ inputFocused: false })],
  ["lost foreground", () => ({ focused: false })],
  ["a hidden page", () => ({ visible: false })],
  ["a regressed report", (r) => ({ n: r.n - 1 })],
]) {
  test(`no batch is sent or credited after ${reason} before dispatch`, async () => {
    const { passed, card, actions, rows } = await trial({ at, beforeDispatch, noEffect: true });
    assert.equal(passed, false);
    assert.equal(card.batchPass, false);
    assert.equal(card.batchPassedCount, at - 1);
    assert.deepEqual(actions, Array(at - 1).fill("batch"));
    assert.equal(rows.at(-1).result, "skip");
    assert.doesNotMatch(JSON.stringify(rows), /private edit|verified/);
  });
}

test("a subscription without a current report cannot start dispatch", async () => {
  const { passed, card, actions } = await trial({ at: 1, missingLatest: true });
  assert.deepEqual([passed, card.batchPassedCount, actions], [false, 0, []]);
});

test("an identical heartbeat before dispatch advances the floor for new edits", async () => {
  const beforeDispatch = () => ({});
  for (const mode of ["drive", "background"]) {
    const good = await trial({ mode, at: 1, beforeDispatch });
    assert.equal(good.passed, true);
    assert.deepEqual(good.actions, ["batch", "batch", "point"]);
  }
  const stale = await trial({ at: 1, beforeDispatch, change: (before) => ({ n: before.n }) });
  assert.deepEqual(
    [stale.passed, stale.card.batchPassedCount, stale.actions],
    [false, 0, ["batch"]],
  );
});

test("a partial report without a field value cannot be repaired by a later match", async () => {
  const { passed, card, actions } = await trial({ at: 1, change: { inputValue: undefined } });
  assert.deepEqual([passed, card.batchPassedCount, actions], [false, 0, ["batch"]]);
});

test("a matching word cannot stop monitoring before the action reply", async () => {
  const { passed, card, actions } = await trial({
    at: 1,
    change: { focused: false },
    earlyMatch: true,
  });
  assert.deepEqual([passed, card.batchPassedCount, actions], [false, 0, ["batch"]]);
});

test("a failed action releases its monitor and keeps the receipt error", async () => {
  const { passed, card, actions, rows } = await trial({ refused: true });
  assert.deepEqual([passed, card.batchPassedCount, actions], [false, 0, ["batch"]]);
  assert.match(rows.find((row) => row.name === "batch").note, /missing a reply/);
});

test("a monitor failure before the reply ends the run without exposing the error", async () => {
  const { passed, card, actions, rows } = await trial({ monitorError: true });
  assert.deepEqual([passed, card.batchPassedCount, actions], [false, 0, ["batch"]]);
  assert.doesNotMatch(JSON.stringify(rows), /private page error/);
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
