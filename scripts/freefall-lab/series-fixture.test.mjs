import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { SERIES_TARGETS } from "./page.mjs";
import { COLORS } from "./picture.mjs";
import { runSeriesWith } from "./series.mjs";

const { jpegjs } = createRequire(import.meta.url)("playwright-core/lib/utilsBundle");
const rect = (x, y, width, height) => ({ x, y, width, height });
const boxes = Object.fromEntries(
  SERIES_TARGETS.map((id, i) => [id, rect(40 + (i % 4) * 80, 60 + Math.floor(i / 4) * 60, 64, 48)]),
);
const marks = [4, 228].flatMap((y) => [4, 356].map((x) => rect(x, y, 24, 24)));
const stamp = rect(40, 8, 300, 16);
const salt = 211;

// Draw from the original geometry so a bad report cannot move the pixels too.
function picture({ count, hit }) {
  const width = 384;
  const height = 256;
  const data = Buffer.alloc(width * height * 4, 180);
  const fill = ({ x, y, width: w, height: h }, color) => {
    for (let i = y; i < y + h; i++)
      for (let j = x; j < x + w; j++) data.set(color, 4 * (i * width + j));
  };
  for (const mark of marks) fill(mark, [255, 0, 255]);
  for (const [id, box] of Object.entries(boxes))
    if (id !== "close" || hit === "open")
      fill(box, id.startsWith("field") ? COLORS.input : COLORS.button);
  const code = (salt << 9) | (count << 4) | (SERIES_TARGETS.indexOf(hit) + 1);
  for (let i = 0; i < 25; i++)
    fill(rect(40 + i * 12, 8, 12, 16), code & (1 << i) ? [0, 0, 0] : [255, 255, 255]);
  return jpegjs.encode({ width, height, data }, 85).data.toString("base64");
}

async function record({ at = 0, phase, change, lost = false } = {}) {
  let report = structuredClone({
    page: "fixture",
    n: 1,
    visible: true,
    focused: true,
    escaped: false,
    salt,
    marks,
    stamp,
    targets: { ...boxes, close: rect(0, 0, 0, 0) },
    count: 0,
    hit: null,
  });
  let seq = 0;
  let injected = false;
  let closed = false;
  let jpeg = picture(report);
  const acts = [];
  const inject = (when) => {
    if (phase !== when || report.count !== at) return;
    assert.equal(injected, false);
    injected = true;
    report = structuredClone(report);
    report.n++;
    change(report);
  };
  const page = {
    latest: () => report,
    waitFor: async (fits) => {
      assert.ok(fits(report));
      return report;
    },
    async next() {
      report = { ...report, n: report.n + 1 };
      // next() also runs after each action. Only disturb the pre-dispatch reads.
      if (seq % 3 !== 2) return report;
      inject("next");
      const newer = report;
      inject("latest");
      return newer;
    },
    close: () => {
      closed = true;
    },
  };
  const send = async ({ op, lines }) => {
    if (op === "observe") {
      seq++;
      if (seq % 3 === 2) inject("second");
      return { mode: "drive", seq, jpeg };
    }
    assert.equal(op, "act");
    assert.equal(lines.length, 1);
    acts.push(lines[0]);

    const [verb, x, y, x2, y2] = lines[0].split(" ");
    const locate = (a, b) =>
      SERIES_TARGETS.find((id) => boxes[id].x + 32 === Number(a) && boxes[id].y + 24 === Number(b));
    const hit = locate(x, y);
    assert.ok(hit);
    if (verb === "scroll") assert.deepEqual([hit, x2, y2], ["scroll", "0", "120"]);
    if (verb === "drag") assert.deepEqual([hit, locate(x2, y2)], ["from", "to"]);
    report = {
      ...report,
      hit,
      n: report.n + 1,
      count: report.count + 1,
      receivedMs: performance.now(),
      targets: { ...boxes, close: hit === "open" ? boxes.close : rect(0, 0, 0, 0) },
    };
    jpeg = picture(report);
    return lost ? [] : [lines[0] + " (ok)"];
  };
  const result = await runSeriesWith(
    { seed: 123, openPage: async () => {}, timeoutMs: 1000 },
    async () => ({ send, page }),
  );
  assert.equal(closed, true);
  assert.equal(injected, Boolean(change));
  assert.equal(result.rows.length, 22);
  return { ...result, acts };
}

async function stopped(at, phase, change) {
  const { rows, acts, passed } = await record({ at, phase, change });
  assert.equal(acts.length, at);
  assert.equal(passed, false);
  assert.ok(rows.slice(0, at).every((row) => row.correct));
  assert.equal(rows[at].result, "fail");
  assert.equal(rows[at].correct, false);
  assert.ok(rows.slice(at).every((row) => row.dispatchMs === null));
  assert.ok(rows.slice(at + 1).every((row) => row.result === "skip"));
}

for (const phase of ["next", "latest"]) {
  for (const [name, change] of Object.entries({
    corner: (r) => r.marks[2].y++,
    stamp: (r) => r.stamp.width--,
    salt: (r) => r.salt++,
    page: (r) => (r.page = "other"),
    target: (r) => r.targets.one.x++,
    stale: (r) => (r.n = 1),
    focus: (r) => (r.focused = false),
  }))
    test(`stop on ${name} drift at ${phase}`, () => stopped(0, phase, change));
  test(`stop on an extra hit of the prior target at ${phase}`, () =>
    stopped(1, phase, (r) => r.count++));
  test(`stop on wrong prior hit at ${phase}`, () => stopped(1, phase, (r) => (r.hit = "scroll")));
}

test("even a subpixel change between the two matching views stops the series", () =>
  stopped(0, "second", (r) => (r.stamp.x += 0.125)));
for (const end of ["from", "to"]) {
  test(`recheck the drag ${end} endpoint immediately before dispatch`, () =>
    stopped(21, "latest", (r) => r.targets[end].x++));
}

test("a healthy run permits modal transitions, scroll and drag", async () => {
  const { rows, acts, passed } = await record();
  assert.ok(passed);
  assert.equal(acts.length, 22);
  assert.deepEqual(
    rows.slice(11, 13).map((r) => r.hit),
    ["open", "close"],
  );
  assert.deepEqual(acts.slice(-2), ["scroll 152 204 0 120", "drag 232 204 312 204"]);
  assert.ok(
    rows.every(
      (r) =>
        r.correct && Number.isFinite(r.dispatchMs) && Number.isFinite(r.eventMs) && r.eventMs >= 0,
    ),
  );
});

test("never retry a missing acknowledgement even if the event and pixels arrived", async () => {
  const { rows, acts, passed } = await record({ lost: true });
  assert.equal(acts.length, 1);
  assert.equal(passed, false);
  assert.equal(rows[0].result, "unknown");
  assert.equal(rows[0].ackMs, null);
  assert.ok(rows[0].visibleSeq > rows[0].beforeSeq);
  assert.ok(rows.slice(1).every((row) => row.result === "skip" && row.dispatchMs === null));
});
