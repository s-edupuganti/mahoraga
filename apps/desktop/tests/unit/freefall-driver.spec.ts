import { getEventListeners } from "node:events";
import { mock } from "node:test";
import { expect, test } from "@playwright/test";
import type {
  ScreenBinding,
  ScreenDriverState,
  ScreenStep,
  ScreenStepReceipt,
} from "../../contracts/screen-driver";
import { createFreefallDriver } from "../../electron/freefall/driver";
import { createScreenCallOwner } from "../../electron/mahoraga/screen-call-owner";
import {
  PRIVATE,
  testScreenDriver,
  type ScreenDriverHarness,
  type SentMessage,
} from "../helpers/screen-driver-conformance";

type Source = Parameters<typeof createFreefallDriver>[0];
type Act = Parameters<typeof createFreefallDriver>[1];
type Ended = Parameters<Parameters<Source["watch"]>[0]>[0];

/** The smallest whole JPEG: start, one scan, end. */
const JPEG = Buffer.from("ffd8ffda000200ffd9", "hex").toString("base64");
const NOT_SENT = { dispatch: "not-sent", lines: ["not-sent"], lastCompletedIndex: null };
const signal = new AbortController().signal;

test.beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
test.afterEach(() => mock.timers.reset());

/** Lets everything run that waits for nothing but its turn. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** What a call ends with, without any time passing. With `setTimeout` held, the test's own time
 * limit does not run either, so a call that never ends would hang the run. */
async function soon<T>(call: Promise<T>): Promise<T> {
  let ended = false;
  const mark = () => (ended = true);
  call.then(mark, mark);
  await settle();
  if (!ended) throw new Error("the call ends");
  return call;
}

/** One controller at the end of one connection, and all that was ever written to it. */
function connect(controller: { port: number; build: string; session: string; generation: number }) {
  return { controller, open: true, written: [] as SentMessage["op"][] };
}

/** The assembled driver with the real owner of calls. The controllers, and what puts input out, are
 * made up: nothing leaves this file. */
function assemble({ lineByLine = false } = {}) {
  const owner = createScreenCallOwner();
  const sent: (SentMessage & { readonly signal: AbortSignal })[] = [];
  const watchers = new Set<(reason: Ended) => void>();
  const listeners = new Set<() => void>();
  let connection = connect({ port: 8765, build: "build", session: "first", generation: 1 });
  /** The connection of each call, from its start. */
  const connections = new WeakMap<ScreenBinding, typeof connection>();
  let state: ScreenDriverState = { status: "ready" };
  let keys: "up" | "down" | "unknown" = "up";
  let allowed = true;
  let approval = Promise.resolve();
  let clock = 1_000;
  let calls = 0;
  let pictures = 0;

  /** Waits for the test to answer. */
  function send(
    op: SentMessage["op"],
    { written }: typeof connection,
    until: AbortSignal,
    lines: readonly string[] = [],
  ) {
    written.push(op);
    return new Promise<number>((resolve, reject) => {
      const message = {
        op,
        lines,
        signal: until,
        current: owner.current().binding,
        picture: undefined as { seq: number; jpeg: string } | undefined,
        answer(told = lines.length) {
          if (op === "observe") message.picture ??= { seq: (pictures += 1), jpeg: JPEG };
          resolve(told);
        },
        drop: () => reject(new Error(PRIVATE)),
      };
      sent.push(message);
    });
  }

  /** Writes on the call's own connection, which fails once that has closed. */
  async function write(
    op: "input" | "stop",
    binding: ScreenBinding,
    until: AbortSignal,
    asked?: readonly string[],
  ) {
    const own = connections.get(binding);
    if (!own?.open) throw new Error(PRIVATE);
    const told = await send(op, own, until, asked);
    if (!own.open) throw new Error(PRIVATE);
    return told;
  }

  /** Reads go to whoever has the port, and that one answers. */
  async function read(
    request: { readonly op: "status"; readonly probe: string } | { readonly op: "observe" },
    until: AbortSignal,
  ) {
    await send(request.op, connection, until);
    const { port: _, ...identity } = connection.controller;
    const value =
      request.op === "observe"
        ? { mode: "drive", seq: pictures, jpeg: JPEG, label: PRIVATE }
        : {
            ...identity,
            protocol: 1,
            capabilities: ["status"],
            probe: request.probe,
            mode: "drive",
            inputReady: true,
            takeoverReady: true,
            capture: "running",
            frameAgeMs: 0,
            activeJob: null,
            pendingConfirmation: false,
            blockedReason: null,
          };
    return { ...connection.controller, reply: { value } };
  }

  /** In place of Core's dispatch (#379): asks, looks again before each message, and lets each line
   * out once. */
  const act: Act = async ({ binding, lines: asked, deadlineMs }, caller) => {
    caller.throwIfAborted();
    const messages = lineByLine ? asked.map((each) => [each]) : [[...asked]];
    const results = asked.map((): ScreenStepReceipt["lines"][number] => "not-sent");
    let over = () => {};
    const ended = new Promise<undefined>((resolve) => (over = () => resolve(undefined)));
    const timer = setTimeout(over, deadlineMs - clock);
    caller.addEventListener("abort", over);
    try {
      await Promise.race([approval, ended]);
      caller.throwIfAborted();
      let at = 0;
      for (const message of messages) {
        if (!allowed || clock >= deadlineMs || caller.aborted) break;
        if (at === 0 ? !owner.beginInput(binding) : owner.current().binding !== binding) break;
        results.fill("unknown", at, at + message.length);
        const answer = write("input", binding, caller, message).catch(() => 0);
        const told = (await Promise.race([answer, ended])) ?? 0;
        results.fill("acknowledged", at, at + told);
        if (told < message.length) break;
        at += message.length;
      }
    } finally {
      clearTimeout(timer);
      caller.removeEventListener("abort", over);
    }
    const last = results.lastIndexOf("acknowledged");
    const sent = results.includes("not-sent") ? "partial" : "sent";
    return {
      receipt: {
        binding,
        dispatch: results.includes("unknown") ? "unknown" : last < 0 ? "not-sent" : sent,
        lines: results,
        lastCompletedIndex: last < 0 ? null : last,
        capture: { freshness: "unknown" },
        effect: "unverified",
      },
    };
  };

  const source: Source = {
    state: () => state,
    subscribe: (changed) => {
      const listener = () => changed();
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    watch: (ended) => {
      watchers.add(ended);
      return () => void watchers.delete(ended);
    },
    current: owner.current,
    retire: owner.retire,
    request: (_, request, until) => read(request, until),
    connection(binding) {
      const own = connections.get(binding);
      return (
        own && {
          controller: own.controller,
          request: async ({ op, stopId }, until) => {
            await write(op, binding, until);
            const inputs = [{ input: "shift", state: keys }];
            return { stopId, acknowledged: true, complete: true, inputs, said: PRIVATE };
          },
        }
      );
    },
    decodeJpeg: () =>
      Promise.resolve({ format: "jpeg", width: 1, height: 1, rgba: new Uint8Array(4) }),
    now: () => clock,
  };
  const driver = createFreefallDriver(source, act);
  const end = (reason: Ended) => [...watchers].forEach((tell) => tell(reason));
  function begin(route: ScreenBinding["route"] = "direct", threadId = "thread") {
    const begun = owner.begin({
      driverId: "driver",
      route,
      threadId,
      requestId: "request",
      callId: `call ${(calls += 1)}`,
      target: { ...connection.controller, mode: "drive", maxAgeMs: 250 },
    });
    if (!begun) throw new Error("the call begins");
    connections.set(begun.binding, connection);
    return begun;
  }
  /** Another controller, or the same one again. The connection before it closes, unless that
   * controller goes on at its own port. Returns both, the older one first. */
  function take(change: Partial<typeof connection.controller>) {
    const before = connection;
    connection = connect({ ...before.controller, ...change });
    before.open = connection.controller.port !== before.controller.port;
    return [before, connection] as const;
  }
  const harness: ScreenDriverHarness = {
    driver,
    sent,
    begin: (route) => begin(route).binding,
    now: () => clock,
    pass(ms) {
      clock += ms;
      mock.timers.tick(ms);
    },
    allow: (input) => (allowed = input),
    holdApproval() {
      let give = () => {};
      approval = new Promise((resolve) => (give = resolve));
      return () => give();
    },
    replace() {
      take({ session: "second" });
      return () => end("replaced");
    },
    setKeys: (read) => (keys = read === "unreadable" ? "unknown" : read),
  };
  return {
    ...harness,
    harness,
    driver,
    source,
    owner,
    sent,
    begin,
    end,
    take,
    watchers,
    listeners,
    /** Changes the state now. The returned function lets it be known. */
    become(next: ScreenDriverState) {
      state = next;
      const told = [...listeners];
      return () => told.forEach((tell) => tell());
    },
    ops: () => sent.map(({ op }) => op),
    step: (binding: ScreenBinding): ScreenStep => ({
      binding,
      lines: ["click 1 2"],
      deadlineMs: clock + 1_000,
    }),
    stop: (binding: ScreenBinding, reason: "stop" | "cancelled" | "superseded" = "stop") =>
      driver.stopInput(binding, reason, clock + 1_000),
  };
}

/** Both reads of a call, and what they say once it is over. */
const readBoth = ({ driver }: ReturnType<typeof assemble>, binding: ScreenBinding) =>
  Promise.all([driver.status(binding, signal), driver.observe(binding, signal)]);
const over = (binding: ScreenBinding) => [
  { binding, decision: "stale" },
  { binding, capture: { freshness: "unknown" } },
];
const good = (binding: ScreenBinding) => [
  { binding, decision: "check_permission" },
  {
    binding,
    capture: { freshness: "unknown" },
    observation: { seq: expect.any(Number) as number, jpeg: JPEG },
  },
];

testScreenDriver("the assembled driver, lines in one message", () => assemble().harness);
testScreenDriver(
  "the assembled driver, line by line",
  () => assemble({ lineByLine: true }).harness,
);

for (const route of ["direct", "delegated"] as const)
  for (const [name, reason, change] of [
    ["another controller on the same port", "replaced", { session: "second" }],
    ["a controller on another port", "replaced", { session: "second", port: 8766 }],
    ["a lost connection to the same controller", "disconnected", {}],
  ] as const) {
    test(`${name} ends the ${route} call and its reads, though the state stays ready`, async () => {
      const all = assemble();
      const { driver, sent, owner } = all;
      const told: ScreenDriverState[] = [];
      driver.subscribe((state) => told.push(state));
      expect(driver.state()).toEqual({ status: "ready" });
      const first = all.begin(route);
      const pending = readBoth(all, first.binding);
      const waiting = [...sent];

      all.take(change);
      all.end(reason);
      expect(first.signal.reason).toBe(reason);
      expect(owner.current().binding).toBeUndefined();
      expect(waiting.map((message) => message.signal.aborted)).toEqual([true, true]);
      // Nobody answers, and no time passes.
      expect(await soon(pending)).toEqual(over(first.binding));

      const second = all.begin(route, "another thread");
      waiting.forEach((message) => message.answer());
      expect(await soon(readBoth(all, first.binding))).toEqual(over(first.binding));
      expect(all.ops()).toEqual(["status", "observe"]);
      const next = readBoth(all, second.binding);
      sent.slice(2).forEach((message) => message.answer());
      expect(await soon(next)).toEqual(good(second.binding));
      expect(all.ops()).toEqual(["status", "observe", "status", "observe"]);
      expect(told).toEqual([]);
    });
  }

test("a lost connection ends the call before anybody else hears of it", async () => {
  const all = assemble();
  const { driver, sent, owner } = all;
  const order: string[] = [];
  const first = all.begin();
  const reads = readBoth(all, first.binding);
  sent[0]!.signal.addEventListener("abort", () => order.push("its read ends"));
  driver.subscribe(({ status }) =>
    order.push(`${status}, ${owner.current().binding === next?.binding}`),
  );
  let next: ReturnType<typeof all.begin> | undefined;
  let again: ReturnType<typeof readBoth> | undefined;
  first.signal.addEventListener("abort", () => {
    order.push("the call ends");
    // Those who used the call may react at once.
    next = all.begin();
    again = readBoth(all, next.binding);
  });
  const tell = all.become({ status: "stopped" });
  all.end("disconnected");
  tell();
  expect(order).toEqual(["the call ends", "its read ends", "stopped, true"]);
  expect(await soon(reads)).toEqual(over(first.binding));
  sent.slice(2).forEach((message) => message.answer());
  expect(await soon(again!)).toEqual(good(next!.binding));
});

for (const route of ["direct", "delegated"] as const)
  test(`input that was out when the ${route} controller was replaced stays unknown and is not sent again`, async () => {
    const all = assemble();
    const { driver, sent, owner } = all;
    const first = all.begin(route);
    const step = driver.actAndObserve(all.step(first.binding), signal);
    await settle();
    all.take({ session: "second" });
    all.end("replaced");
    sent[0]!.answer();
    expect((await soon(step)).receipt).toMatchObject({ dispatch: "unknown", lines: ["unknown"] });
    expect(owner.current()).toEqual({ binding: undefined, unresolvedAction: true });

    const second = all.begin(route, "another thread");
    for (const { binding } of [first, second]) {
      const again = await soon(driver.actAndObserve(all.step(binding), signal));
      expect(again.receipt).toMatchObject({ binding, dispatch: "not-sent" });
    }
    expect((await soon(driver.status(second.binding, signal))).decision).toBe("unverified");
    expect((await soon(driver.observe(second.binding, signal))).observation).toBeUndefined();
    // Longer would also run out the time limit of the test itself, which waits on the same clock.
    all.pass(10_000);
    await settle();
    expect(all.ops()).toEqual(["input"]);
    expect(owner.current().unresolvedAction).toBe(true);
  });

for (const noticed of [false, true])
  test(`a replacement on the same port gets no stop, ${noticed ? "after" : "before"} anybody notices`, async () => {
    const all = assemble();
    const retired = all.begin();
    all.owner.retire("target-changed");
    const { binding } = all.begin();
    const [, replacement] = all.take({ session: "second" });
    if (noticed) all.end("replaced");
    for (const call of [binding, retired.binding, binding])
      expect(await soon(all.stop(call))).toEqual({ binding: call, state: "unknown" });
    expect(replacement.written).toEqual([]);
  });

test("a retired call gets its one stop on its own connection, though another has taken over", async () => {
  const all = assemble();
  const { binding } = all.begin();
  const [own, other] = all.take({ session: "second", port: 8766 });
  all.end("replaced");
  const stops = [all.stop(binding), all.stop(binding, "cancelled")];
  all.sent[0]!.answer();
  for (const stopped of stops) expect(await soon(stopped)).toEqual({ binding, state: "released" });
  expect(own.written).toEqual(["stop"]);
  expect(other.written).toEqual([]);
});

test("no stop goes to a replacement that comes while the call is retired for it", async () => {
  const all = assemble();
  const { binding, signal: lifetime } = all.begin();
  let written: readonly string[] = ["not replaced"];
  lifetime.addEventListener("abort", () => {
    written = all.take({ session: "second" })[1].written;
    all.end("replaced");
  });
  expect(await soon(all.stop(binding))).toEqual({ binding, state: "unknown" });
  expect(lifetime.reason).toBe("stop");
  expect(written).toEqual([]);
});

test("another mode ends the call, which can still be stopped", async () => {
  const all = assemble();
  const { sent } = all;
  const { binding, signal: lifetime } = all.begin();
  const reads = readBoth(all, binding);
  all.end("mode-changed");
  expect(lifetime.reason).toBe("mode-changed");
  expect(await soon(reads)).toEqual(over(binding));
  const stopped = all.stop(binding);
  sent.at(-1)!.answer();
  expect(await soon(stopped)).toEqual({ binding, state: "released" });
});

test("a stop for a call that another one followed is not sent, as it would stop that one", async () => {
  const all = assemble();
  const older = all.begin();
  const newer = all.begin();
  expect(await soon(all.stop(older.binding))).toEqual({ binding: older.binding, state: "unknown" });
  expect(all.owner.current().binding).toBe(newer.binding);
  expect(newer.signal.aborted).toBe(false);
  expect(all.sent).toEqual([]);
});

for (const [where, change] of [
  ["the same connection", undefined],
  ["a new connection to the same controller", {}],
  ["another controller", { session: "second" }],
] as const)
  test(`a late stop sends nothing to the next call on ${where}, which works on as before`, async () => {
    const all = assemble();
    const older = all.begin().binding;
    const own = change ? all.take(change)[1] : undefined;
    if (own) all.end("replaced");
    const { binding } = all.begin();
    for (const reason of ["stop", "cancelled", "superseded"] as const)
      expect(await soon(all.stop(older, reason))).toEqual({ binding: older, state: "unknown" });
    expect(all.sent).toEqual([]);

    const reads = readBoth(all, binding);
    all.sent.forEach((message) => message.answer());
    expect(await soon(reads)).toEqual(good(binding));
    const step = all.driver.actAndObserve(all.step(binding), signal);
    await settle();
    all.sent.at(-1)!.answer();
    expect((await soon(step)).receipt).toMatchObject({ binding, dispatch: "sent" });
    const stopped = all.stop(binding);
    all.sent.at(-1)!.answer();
    expect(await soon(stopped)).toEqual({ binding, state: "released" });
    expect(all.ops()).toEqual(["status", "observe", "input", "stop"]);
    if (own) expect(own.written).toEqual(all.ops());
  });

test("stopping a call while the next one begins leaves the next one alone", async () => {
  const all = assemble();
  const first = all.begin();
  const stops: ReturnType<typeof all.stop>[] = [];
  first.signal.addEventListener("abort", () => stops.push(all.stop(first.binding, "superseded")));
  const next = all.begin();
  expect(all.owner.current().binding).toBe(next.binding);
  expect(next.signal.aborted).toBe(false);
  stops.push(all.stop(next.binding, "cancelled"));
  expect(next.signal.reason, "the owner's own word for it").toBe("stop");
  all.sent.forEach((message) => message.answer());
  for (const stopped of stops) expect((await soon(stopped)).state).toBe("released");
});

test("a connection that ends while a call begins is not the new call's", () => {
  const all = assemble();
  all.begin().signal.addEventListener("abort", () => all.end("replaced"));
  expect(all.begin).toThrow("the call begins");
  expect(all.owner.current().binding).toBeUndefined();
});

test("a raw call gets no read and no input, but it can be stopped", async () => {
  const all = assemble();
  const { driver, sent } = all;
  const { binding } = all.begin("raw");
  expect([...driver.routes]).toEqual(["direct", "delegated"]);
  expect(await soon(readBoth(all, binding))).toEqual([
    { binding, decision: "unsupported" },
    { binding, capture: { freshness: "unknown" } },
  ]);
  expect((await soon(driver.actAndObserve(all.step(binding), signal))).receipt).toEqual({
    binding,
    ...NOT_SENT,
    capture: { freshness: "unknown" },
    effect: "unverified",
    reason: "unsupported",
  });
  expect(sent).toEqual([]);
  const stopped = all.stop(binding);
  sent[0]!.answer();
  expect((await soon(stopped)).state).toBe("released");
});

test("an aborted call rejects with the caller's reason, also when the connection ends with it", async () => {
  for (const first of ["abort", "loss"]) {
    const all = assemble();
    const { driver } = all;
    const { binding } = all.begin();
    const caller = new AbortController();
    const reason = new Error("cancelled");
    const reads = [driver.status(binding, caller.signal), driver.observe(binding, caller.signal)];
    if (first === "abort") caller.abort(reason);
    all.end("disconnected");
    caller.abort(reason);
    const raw = all.begin("raw").binding;
    const calls = [
      ...reads,
      driver.status(raw, caller.signal),
      driver.observe(raw, caller.signal),
      driver.actAndObserve(all.step(raw), caller.signal),
    ];
    const ends = await soon(Promise.allSettled(calls));
    expect(ends, `${first} first`).toEqual(calls.map(() => ({ status: "rejected", reason })));
    expect(getEventListeners(caller.signal, "abort")).toEqual([]);
  }
});

test("a fault in the source is not taken for a lost connection", async () => {
  const all = assemble();
  const fault = new Error("fault");
  const { binding } = all.begin();
  const { current } = all.source;
  all.source.current = () => {
    all.source.current = current;
    throw fault;
  };
  await expect(all.driver.status(binding, signal)).rejects.toBe(fault);
});

test("a call that ends in the turn its answer arrives gets none", async () => {
  const all = assemble();
  const { binding } = all.begin();
  const status = all.driver.status(binding, signal);
  const { current } = all.source;
  all.source.current = () => {
    all.source.current = current;
    // Right after the status itself looked for the last time.
    queueMicrotask(() => all.owner.retire("stop"));
    return current();
  };
  all.sent[0]!.answer();
  expect(await soon(status)).toEqual({ binding, decision: "stale" });
});

test("its subscribers share one subscription, which the last one to leave ends", () => {
  const { driver, listeners } = assemble();
  const leave = [driver.subscribe(() => {}), driver.subscribe(() => {})];
  expect(listeners.size).toBe(1);
  leave[0]!();
  expect(listeners.size).toBe(1);
  leave[1]!();
  expect(listeners.size).toBe(0);
  driver.subscribe(() => {});
  expect(listeners.size).toBe(1);
});

test("a step and its result pass through as they are", async () => {
  const { source, begin, step } = assemble();
  const seen: unknown[] = [];
  const result = Promise.resolve({ receipt: "Core's" } as never);
  const driver = createFreefallDriver(source, (...given) => {
    seen.push(...given);
    return result;
  });
  const own = step(begin().binding);
  expect(await driver.actAndObserve(own, signal)).toBe(await result);
  expect(seen[0]).toBe(own);
  expect(seen[1]).toBe(signal);
  expect(seen).toHaveLength(2);
});

test("closing it leaves no listener, timer or subscription, and nothing goes out any more", async () => {
  const all = assemble();
  const { driver, sent, owner, watchers, listeners } = all;
  const started = mock.method(globalThis, "setTimeout");
  const cleared = mock.method(globalThis, "clearTimeout");
  try {
    const told: ScreenDriverState[] = [];
    const leave = driver.subscribe((state) => told.push(state));
    const caller = new AbortController();
    const first = all.begin();
    const reads = [
      driver.status(first.binding, caller.signal),
      driver.observe(first.binding, caller.signal),
    ];
    const late = all.become({ status: "stopped" });
    const [lateEnd] = watchers;
    expect([watchers.size, listeners.size]).toEqual([1, 1]);

    driver.close();
    expect(first.signal.reason).toBe("disconnected");
    expect(await soon(Promise.all(reads))).toEqual(over(first.binding));
    expect([watchers.size, listeners.size]).toEqual([0, 0]);
    expect(getEventListeners(caller.signal, "abort")).toEqual([]);
    const stillOn = new Set(started.mock.calls.map((call) => call.result as unknown));
    for (const call of cleared.mock.calls) stillOn.delete(call.arguments[0]);
    expect(started.mock.callCount()).toBeGreaterThan(0);
    expect(stillOn.size).toBe(0);

    const second = all.begin();
    late();
    lateEnd!("replaced");
    driver.close();
    sent.forEach((message) => message.answer());
    leave();
    driver.subscribe((state) => told.push(state));
    all.become({ status: "ready" })();
    expect(owner.current().binding).toBe(second.binding);
    expect(await soon(readBoth(all, second.binding))).toEqual(over(second.binding));
    expect(
      (await soon(driver.actAndObserve(all.step(second.binding), signal))).receipt,
    ).toMatchObject({
      ...NOT_SENT,
      reason: "stale",
    });
    expect(all.ops()).toEqual(["status", "observe"]);
    expect([watchers.size, listeners.size, told.length]).toEqual([0, 0, 0]);
  } finally {
    started.mock.restore();
    cleared.mock.restore();
  }
});

test("a stop still goes out once it is closed, on the connection of its call", async () => {
  const all = assemble();
  const { binding } = all.begin();
  const step = all.driver.actAndObserve(all.step(binding), signal);
  await settle();
  expect(all.ops()).toEqual(["input"]);
  all.driver.close();
  const stopped = all.stop(binding);
  all.sent.forEach((message) => message.answer());
  expect((await soon(stopped)).state).toBe("released");
  expect((await soon(step)).receipt.binding).toBe(binding);
  expect(all.ops()).toEqual(["input", "stop"]);
});

test("a subscriber that closes it is the last one told", () => {
  const { driver, become } = assemble();
  const told: string[] = [];
  driver.subscribe(() => {
    told.push("first");
    driver.close();
  });
  driver.subscribe(() => told.push("second"));
  become({ status: "stopped" })();
  expect(told).toEqual(["first"]);
});

test("making it sends nothing and only starts to watch the connection", () => {
  const { source } = assemble();
  const used: PropertyKey[] = [];
  createFreefallDriver(
    new Proxy(source, {
      get: (target, name, receiver) => {
        if (typeof target[name as keyof Source] === "function" && name !== "now") used.push(name);
        return Reflect.get(target, name, receiver) as unknown;
      },
    }),
    () => Promise.reject(new Error("no step")),
  );
  expect(used).toEqual(["watch"]);
});
