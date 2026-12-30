import { getEventListeners } from "node:events";
import { mock } from "node:test";
import { expect, test } from "@playwright/test";
import type { ScreenBinding } from "../../contracts/screen-driver";
import { createDriveObserve } from "../../electron/freefall/observe";

const endpoint = { port: 8765, build: "build", session: "session", generation: 2 };
const target = Object.freeze({ ...endpoint, mode: "drive", maxAgeMs: 250 } as const);
const frame = { seq: 1, jpeg: "Zml4dHVyZQ==" }; // Base64 for "fixture", never an image.
const value = { ...frame, mode: "drive", label: "private", tasks: [{ text: "private" }] };
const answer = { ...endpoint, reply: { value } };
const signal = new AbortController().signal;

function pin(route: ScreenBinding["route"] = "direct", maxAgeMs = 250): ScreenBinding {
  return Object.freeze({
    driverId: "driver",
    revision: 1,
    threadId: "thread",
    requestId: "request",
    callId: "call",
    route,
    target: Object.freeze({ ...target, maxAgeMs }),
  });
}

function empty(binding: ScreenBinding) {
  return { binding, capture: { freshness: "unknown" } };
}

type Answer = Awaited<ReturnType<Parameters<typeof createDriveObserve>[0]["request"]>>;
function fixture(binding = pin()) {
  const state: { binding?: ScreenBinding; unresolvedAction?: unknown } = { binding };
  let time = 0;
  const calls: {
    port: number;
    request: unknown;
    signal: AbortSignal;
    resolve: (value: Answer) => void;
  }[] = [];
  const observe = createDriveObserve({
    current: () => state,
    now: () => time,
    request: (port, request, signal) =>
      new Promise<Answer>((resolve) => calls.push({ port, request, signal, resolve })),
  });
  return { binding, observe, state, calls, clock: (ms: number) => (time = ms) };
}

for (const route of ["raw", "direct", "delegated"] as const) {
  test(`${route} reads the selected connection once without claiming a fresh capture`, async () => {
    const { binding, observe, calls } = fixture(pin(route));
    const result = observe(binding, signal);
    expect(calls.map(({ port, request }) => ({ port, request }))).toEqual([
      { port: target.port, request: { op: "observe" } },
    ]);
    calls[0]!.resolve(answer);
    const received = await result;
    expect(received.binding).toBe(binding);
    expect(received).toEqual({ ...empty(binding), observation: frame });
    expect(calls).toHaveLength(1);
  });
}

test("ineligible, mutable or already retired bindings never reach the source", async () => {
  const original = pin();
  const frozen = (change: object) => Object.freeze({ ...original, ...change });
  for (const binding of [
    { ...original },
    Object.freeze({
      ...original,
      get target() {
        return target;
      },
    }),
    frozen({ target: { ...target } }),
    ...[
      { revision: 0 },
      { threadId: "" },
      { callId: " " },
      { requestId: "" },
      { driverId: "" },
      { route: "other" },
    ].map(frozen),
    ...[
      { mode: "guide" },
      { generation: -1 },
      { session: "" },
      { build: " " },
      { port: undefined },
      { port: 0 },
      { port: 65536 },
      { maxAgeMs: 0 },
      { maxAgeMs: NaN },
    ].map((change) => frozen({ target: Object.freeze({ ...target, ...change }) })),
  ]) {
    const { observe, calls } = fixture(binding);
    expect(await observe(binding, signal)).toEqual(empty(binding));
    expect(calls).toHaveLength(0);
  }
});

test("a changed binding or unresolved input blocks the read or drops the reply", async () => {
  for (const after of [false, true]) {
    for (const change of [
      { binding: undefined },
      { binding: pin() },
      { unresolvedAction: false },
    ]) {
      const { state, observe, binding, calls } = fixture();
      if (!after) Object.assign(state, change);
      const result = observe(binding, signal);
      if (after) {
        Object.assign(state, change);
        calls[0]!.resolve(answer);
      }
      expect(await result).toEqual(empty(binding));
      expect(calls).toHaveLength(Number(after));
    }
  }
});

test("one mismatched or malformed answer cannot supply an observation", async () => {
  for (const change of [
    { error: "private" },
    { reply: { value: Object.create(value) as unknown } },
    { port: 8766 },
    { build: "other" },
    { session: "other" },
    { generation: 3 },
    { reply: null },
    { reply: { offline: true } },
    { reply: { error: "private", value } },
    { reply: { value: [] } },
    { reply: { value: null } },
    ...[
      { mode: "background" },
      { mode: undefined },
      { jpeg: null },
      { jpeg: "invalid!" },
      { jpeg: "" },
      { seq: 1.1 },
      { seq: Number.MAX_SAFE_INTEGER + 1 },
      { seq: -1 },
      { error: "private" },
      { session: "wrong" },
    ].map((change) => ({ reply: { value: { ...value, ...change } } })),
  ]) {
    const { binding, observe, calls } = fixture();
    const result = observe(binding, signal);
    calls[0]!.resolve({ ...answer, ...change });
    expect(await result).toEqual(empty(binding));
    expect(calls).toHaveLength(1);
  }
});

test("an older look stays superseded even if the new one failed", async () => {
  const { binding, observe, calls } = fixture();
  const old = observe(binding, signal);
  const fresh = observe(binding, signal);
  calls[1]!.resolve({ ...answer, reply: null });
  expect(await fresh).toEqual(empty(binding));
  calls[0]!.resolve(answer);
  expect(await old).toEqual(empty(binding));
  expect(calls).toHaveLength(2);
});

test("late answers cannot win before the timer callback, even at the hard ceiling", async () => {
  for (const [maxAge, duration] of [
    [250, 250],
    [10_000, 5000],
    [250, -1],
    [250, NaN],
  ] as const) {
    const { binding, observe, calls, clock } = fixture(pin("direct", maxAge));
    const result = observe(binding, signal);
    clock(duration);
    calls[0]!.resolve(answer);
    expect(await result).toEqual(empty(binding));
  }
});

test("a stalled source cannot extend the deadline or keep listeners", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    for (const [maxAge, limit] of [
      [250, 250],
      [10_000, 5000],
    ] as const) {
      const { binding, observe, calls } = fixture(pin("direct", maxAge));
      const result = observe(binding, signal);
      mock.timers.tick(limit - 1);
      expect(calls[0]!.signal.aborted).toBe(false);
      mock.timers.tick(1);
      expect(await result).toEqual(empty(binding));
      expect(calls[0]!.signal.aborted).toBe(true);
      expect(getEventListeners(calls[0]!.signal, "abort")).toHaveLength(0);
      expect(getEventListeners(signal, "abort")).toHaveLength(0);
      calls[0]!.resolve(answer);
    }
  } finally {
    mock.timers.reset();
  }
});

test("abort before or during an uncooperative read rejects with the caller's reason", async () => {
  const { binding, observe, calls } = fixture();
  const caller = new AbortController();
  const reason = new Error("Stop");
  const result = observe(binding, caller.signal);
  caller.abort(reason);
  await expect(result).rejects.toBe(reason);
  await expect(observe(binding, caller.signal)).rejects.toBe(reason);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.signal.reason).toBe(reason);
  calls[0]!.resolve(answer);
});

test("a thrown or rejected request cannot fall back to a previous picture", async () => {
  for (const failure of ["throw", "reject"]) {
    let count = 0;
    const binding = pin();
    const observe = createDriveObserve({
      current: () => ({ binding }),
      now: () => 0,
      request: () => {
        if (++count === 1) return Promise.resolve(answer);
        if (failure === "throw") throw new Error("private");
        return Promise.reject(new Error("private"));
      },
    });
    expect((await observe(binding, signal)).observation).toEqual(frame);
    expect(await observe(binding, signal)).toEqual(empty(binding));
    expect(count).toBe(2);
  }
});
