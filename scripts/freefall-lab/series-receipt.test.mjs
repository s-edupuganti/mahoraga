import assert from "node:assert/strict";
import test from "node:test";
import { SERIES_TARGETS, startPage } from "./page.mjs";
import { planSeries } from "./series.mjs";

const rect = { x: 10, y: 10, width: 40, height: 40 };
const layout = { page: "fixture", visible: true, focused: true, marks: Array(4).fill(rect) };
const start = {
  ...layout,
  count: 0,
  hit: null,
  salt: 42,
  escaped: false,
  stamp: rect,
  targets: Object.fromEntries(SERIES_TARGETS.map((id) => [id, rect])),
};
const first = { ...start, count: 1, hit: "one" };

async function fixture(t, series = true) {
  const page = await startPage({ series });
  t.after(page.close);
  const { hostname, origin } = new URL(page.url);
  assert.equal(hostname, "127.0.0.1");
  const post = async (n, report) => {
    const response = await fetch(page.url + "state", {
      method: "POST",
      headers: { Origin: origin },
      redirect: "error",
      body: JSON.stringify({ ...report, n }),
    });
    assert.equal(response.status, 204);
    return page.latest();
  };
  return { page, post };
}

for (const [name, change] of [
  ["a different hit for the same event", { hit: "two" }],
  ["a counter going backwards", { count: 0, hit: null }],
  ["a skipped event", { count: 3 }],
  ["a different salt on a heartbeat", { salt: 43 }],
  ["a different salt on a new hit", { salt: 43, count: 2, hit: "two" }],
]) {
  test(`a newer report with ${name} stops even if the next poll looks normal`, async (t) => {
    const { page, post } = await fixture(t);
    await post(1, start);
    const original = await post(2, first);
    assert.equal(original.escaped, false);
    const next = page.next(2000);
    const before = performance.now();
    const changed = await post(3, { ...first, ...change });
    assert.equal(await next, changed);
    assert.equal(changed.escaped, true);
    assert.ok(
      changed.receivedMs >= before,
      "a contradiction cannot borrow an earlier event's time",
    );
    await post(4, first);
    assert.equal((await post(5, first)).escaped, true);
  });
}

test("a series must start before any hit", async (t) => {
  const { post } = await fixture(t);
  assert.equal((await post(1, first)).escaped, true);
});

test("duplicate, late and foreign reports cannot change a receipt or stop its page", async (t) => {
  const { post } = await fixture(t);
  await post(1, start);
  const original = await post(5, first);
  assert.equal(await post(5, { ...first, hit: "two" }), original);
  assert.equal(await post(4, { ...start, escaped: true }), original);
  assert.equal(await post(99, { ...start, page: "another", salt: 1 }), original);
  const heartbeat = await post(6, first);
  assert.equal(heartbeat.n, 6);
  assert.equal(heartbeat.escaped, false);
  assert.equal(heartbeat.receivedMs, original.receivedMs);
});

test("focus loss, hidden pages and explicit stops stay sticky on ordinary heartbeats", async (t) => {
  for (const change of [{ focused: false }, { visible: false }, { escaped: true }]) {
    const { post } = await fixture(t);
    const before = await post(1, start);
    await post(2, { ...start, ...change });
    const after = await post(3, start);
    assert.equal(after.escaped, true);
    assert.equal(after.receivedMs, before.receivedMs);
  }
});

test("all 22 actions keep their own first arrival across heartbeats and gaps in report numbers", async (t) => {
  const { post } = await fixture(t);
  await post(1, start);
  const plan = planSeries(123);
  assert.equal(plan.length, 22);
  for (const [index, { target }] of plan.entries()) {
    const report = { ...start, count: index + 1, hit: target, receivedMs: -1 };
    const n = 3 * index + 3;
    const before = performance.now();
    const event = await post(n, report);
    assert.equal(event.escaped, false);
    assert.equal(event.hit, target);
    assert.ok(event.receivedMs >= before);
    const heartbeat = await post(n + 1, report);
    assert.equal(heartbeat.n, n + 1);
    assert.equal(heartbeat.escaped, false);
    assert.equal(heartbeat.receivedMs, event.receivedMs);
  }
});

test("ordinary lab reports do not acquire series state", async (t) => {
  const { post } = await fixture(t, false);
  const ordinary = {
    ...layout,
    button: rect,
    input: rect,
    parity: rect,
    inputValue: "",
    inputFocused: false,
    edits: 0,
    clicks: 0,
  };
  await post(1, { ...ordinary, focused: false });
  const latest = { ...ordinary, clicks: 2 };
  assert.deepEqual(await post(2, latest), { ...latest, n: 2 });
});
