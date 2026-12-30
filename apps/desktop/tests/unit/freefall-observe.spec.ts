import { getEventListeners } from "node:events";
import { mock } from "node:test";
import { expect, test } from "@playwright/test";
import sharp from "sharp";
import type { ScreenBinding } from "../../contracts/screen-driver";
import { createDriveObserve } from "../../electron/freefall/observe";

const endpoint = { port: 8765, build: "build", session: "session", generation: 2 };
const target = Object.freeze({ ...endpoint, mode: "drive", maxAgeMs: 250 } as const);
const frame = { seq: 1, jpeg: "" };
const value = { ...frame, mode: "drive", label: "private", tasks: [{ text: "private" }] };
const answer = { ...endpoint, reply: { value } };
const signal = new AbortController().signal;

test.beforeAll(async () => {
  const jpeg = await sharp({
    create: { width: 2, height: 2, channels: 3, background: "#369" },
  })
    .jpeg()
    .toBuffer();
  frame.jpeg = jpeg.toString("base64");
  value.jpeg = frame.jpeg;
});

// The simulated clock also controls the deadline while the decoder is working.
test.beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout"] });
});
test.afterEach(() => {
  mock.timers.reset();
});

type Source = Parameters<typeof createDriveObserve>[0];
const decodeJpeg: Source["decodeJpeg"] = async (bytes, limitInputPixels, signal) => {
  signal.throwIfAborted();
  const image = sharp(bytes, { limitInputPixels, failOn: "warning" });
  const { format } = await image.metadata();
  if (format !== "jpeg") throw new Error("wrong format");
  const { info, data } = await image.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { format, width: info.width, height: info.height, rgba: data };
};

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

type Answer = Awaited<ReturnType<Source["request"]>>;
function fixture(binding = pin()) {
  const state: { binding?: ScreenBinding; unresolvedAction?: unknown } = { binding };
  let time = 0;
  const calls: {
    port: number;
    request: unknown;
    signal: AbortSignal;
    resolve: (value: Answer) => void;
  }[] = [];
  const source: Source = {
    decodeJpeg,
    current: () => state,
    now: () => time,
    request: (port, request, signal) =>
      new Promise<Answer>((resolve) => calls.push({ port, request, signal, resolve })),
  };
  const observe = createDriveObserve(source);
  return { source, binding, observe, state, calls, clock: (ms: number) => (time = ms) };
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

test("a late or retired request never inspects its picture", async () => {
  for (const change of ["late", "retired", "unresolved"]) {
    const { binding, observe, state, clock, calls } = fixture();
    let inspected = false;
    const watched = new Proxy(answer.reply, {
      ownKeys(reply) {
        inspected = true;
        return Reflect.ownKeys(reply);
      },
    });
    const result = observe(binding, signal);
    if (change === "late") clock(250);
    if (change === "retired") state.binding = pin();
    if (change === "unresolved") state.unresolvedAction = true;
    calls[0]!.resolve({ ...answer, reply: watched });
    expect(await result).toEqual(empty(binding));
    expect.soft(inspected, change).toBe(false);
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

const invalid = {
  text: () => Buffer.from("fixture"),
  truncated: (jpeg: Buffer) => jpeg.subarray(0, -2),
  corrupt: (jpeg: Buffer) =>
    Buffer.concat([jpeg.subarray(0, Math.floor(jpeg.length / 2)), jpeg.subarray(-2)]),
  PNG: (jpeg: Buffer) => sharp(jpeg).png().toBuffer(),
  oversized: (jpeg: Buffer) =>
    sharp(jpeg).resize({ width: 8193, height: 1, fit: "fill" }).jpeg().toBuffer(),
};
for (const [kind, make] of Object.entries(invalid)) {
  test(`rejects ${kind} in place of a decodable screenshot`, async () => {
    const bytes = await make(Buffer.from(frame.jpeg, "base64"));
    const { binding, observe, calls } = fixture();
    const result = observe(binding, signal);
    calls[0]!.resolve({
      ...endpoint,
      reply: { value: { ...value, jpeg: bytes.toString("base64") } },
    });
    expect(await result).toEqual(empty(binding));
    expect(calls).toHaveLength(1);
  });
}

test("requires a decoder and a complete raster from the selected JPEG", async () => {
  const { binding, observe, source, calls } = fixture();
  Reflect.deleteProperty(source, "decodeJpeg");
  expect(await observe(binding, signal)).toEqual(empty(binding));
  expect(calls).toHaveLength(0);
  source.decodeJpeg = async (bytes, limit, signal) => {
    const decoded = await decodeJpeg(bytes, limit, signal);
    return { ...decoded, rgba: decoded.rgba.subarray(0, -1) };
  };
  const result = observe(binding, signal);
  calls[0]!.resolve(answer);
  expect(await result).toEqual(empty(binding));
});

test("a stalled decoder shares the read deadline and caller cancellation", async () => {
  for (const stop of [false, true]) {
    const { source, binding, calls, observe } = fixture();
    const caller = new AbortController();
    let started!: (signal: AbortSignal) => void;
    const began = new Promise<AbortSignal>((resolve) => (started = resolve));
    source.decodeJpeg = (_, __, signal) => {
      started(signal);
      return new Promise(() => {});
    };
    const result = observe(binding, caller.signal);
    mock.timers.tick(230);
    calls[0]!.resolve(answer);
    const decoding = await began;
    expect(decoding.aborted).toBe(false);
    if (stop) {
      caller.abort("Stop");
      await expect(result).rejects.toBe("Stop");
    } else {
      mock.timers.tick(20);
      expect(await result).toEqual(empty(binding));
    }
    expect(decoding.aborted).toBe(true);
    expect(getEventListeners(decoding, "abort")).toHaveLength(0);
    expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
  }
});

test("late, superseded and retired decodes cannot return pixels", async () => {
  for (const change of ["late", "superseded", "retired"]) {
    const { source, binding, calls, state, observe, clock } = fixture();
    source.decodeJpeg = async (bytes, limit, signal) => {
      const decoded = await decodeJpeg(bytes, limit, signal);
      if (change === "late") clock(250);
      if (change === "retired") state.binding = pin();
      if (change === "superseded") {
        const next = observe(binding, new AbortController().signal);
        calls[1]!.resolve({ ...answer, reply: null });
        await next;
      }
      return decoded;
    };
    const result = observe(binding, signal);
    calls[0]!.resolve(answer);
    expect(await result).toEqual(empty(binding));
    expect(calls).toHaveLength(change === "superseded" ? 2 : 1);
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
      decodeJpeg,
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
