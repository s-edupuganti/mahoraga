import { mock } from "node:test";
import { inspect } from "node:util";
import { expect, test } from "@playwright/test";
import type { ScreenBinding } from "../../contracts/screen-driver";
import { createDriveStop, type StopConnection } from "../../electron/freefall/stop";
import { createScreenCallOwner } from "../../electron/mahoraga/screen-call-owner";

const target = Object.freeze({
  port: 8765,
  mode: "drive",
  generation: 2,
  session: "session",
  build: "build",
  maxAgeMs: 250,
} as const);
const pin = (callId = "call", route: ScreenBinding["route"] = "direct"): ScreenBinding =>
  Object.freeze({
    driverId: "driver",
    revision: 1,
    route,
    threadId: "thread",
    requestId: "request",
    callId,
    target,
  });
const identity = { port: 8765, build: "build", session: "session", generation: 2 };
const UP = [
  { input: "shift", state: "up" },
  { input: "left button", state: "up" },
];

/** One connection, opened to that controller. */
const connected = (
  request: StopConnection["request"],
  controller: StopConnection["controller"] = identity,
): StopConnection => ({ controller, request });
const released = ({ stopId }: { readonly stopId: string }) =>
  Promise.resolve({ stopId, acknowledged: true, complete: true, inputs: UP } as const);

/** The least that has the screen for one call, and gives it up when told. */
function owning(binding: ScreenBinding) {
  const state: { binding: ScreenBinding | undefined } = { binding };
  return { current: () => state, invalidate: () => (state.binding = undefined) };
}

/** A controller that answers when the test says so, on a clock the test moves. */
function fixture(binding: ScreenBinding | undefined = pin(), controller: object = {}) {
  const did: string[] = [];
  const state = { binding };
  const sent: {
    readonly stopId: string;
    readonly signal: AbortSignal;
    readonly answer: (reply?: object | null) => void;
    readonly fail: (error: Error) => void;
  }[] = [];
  let clock = 1_000;
  const stop = createDriveStop({
    current: () => state,
    invalidate: (_, reason) => {
      did.push(`invalidate ${reason}`);
      state.binding = undefined;
    },
    connection: () =>
      connected(
        ({ op, stopId }, signal) => {
          did.push(op);
          return new Promise((resolve, reject) =>
            sent.push({
              stopId,
              signal,
              fail: reject,
              answer: (reply = {}) =>
                resolve(
                  (reply && {
                    stopId,
                    acknowledged: true,
                    complete: true,
                    inputs: UP,
                    ...reply,
                  }) as never,
                ),
            }),
          );
        },
        { ...identity, ...controller },
      ),
    now: () => clock,
  });
  return {
    binding: binding ?? pin(),
    did,
    sent,
    state,
    stop,
    pass: (ms: number) => {
      clock += ms;
      mock.timers.tick(ms);
    },
    turnBack: (ms: number) => (clock -= ms),
    now: () => clock,
  };
}

test.beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
test.afterEach(() => mock.timers.reset());

for (const route of ["raw", "direct", "delegated"] as const) {
  test(`a ${route} call is retired before the stop goes out, and proof of release ends it`, async () => {
    const binding = pin("call", route);
    const { did, sent, stop, now } = fixture(binding);
    const receipt = stop(binding, "stop", now() + 500);
    expect(did).toEqual(["invalidate stop", "stop"]);
    sent[0]?.answer();
    expect(await receipt).toEqual({ binding, state: "released" });
    expect(sent).toHaveLength(1);
  });
}

const UNPROVEN: readonly (readonly [string, object])[] = [
  ["no reading", { inputs: undefined }],
  ["a key still down", { inputs: [...UP, { input: "a", state: "down" }] }],
  ["a key nobody could read", { inputs: [...UP, { input: "a", state: "unknown" }] }],
  ["a reading that is not complete", { complete: undefined }],
  ["a reading that only says it is complete in words", { complete: "true" }],
  ["a key without a name", { inputs: [{ input: " ", state: "up" }] }],
  ["an empty place in the list", { inputs: Array<unknown>(1) }],
  ["something that is not a list", { inputs: { length: 0 } }],
  ["an entry that is not an object", { inputs: [null] }],
];
for (const [what, reply] of UNPROVEN) {
  test(`an acknowledged stop with ${what} is only requested`, async () => {
    const { binding, sent, stop, now } = fixture();
    const receipt = stop(binding, "stop", now() + 500);
    sent[0]?.answer(reply);
    expect((await receipt).state).toBe("requested");
  });
}

test("a controller that pressed nothing has nothing to let go of", async () => {
  const { binding, sent, stop, now } = fixture();
  const receipt = stop(binding, "stop", now() + 500);
  sent[0]?.answer({ inputs: [] });
  expect((await receipt).state).toBe("released");
});

const UNFIT: readonly (readonly [string, object | null])[] = [
  ["to an earlier stop", { stopId: "earlier" }],
  ["that refuses", { acknowledged: false }],
  ["that says yes in words", { acknowledged: "yes" }],
  ["that is empty", null],
];
for (const [what, reply] of UNFIT) {
  test(`an answer ${what} proves nothing`, async () => {
    const { binding, sent, stop, now } = fixture();
    const receipt = stop(binding, "stop", now() + 500);
    sent[0]?.answer(reply);
    expect((await receipt).state).toBe("unknown");
  });
}

for (const [who, controller] of [
  ["on another port", { port: 8766 }],
  ["of another build", { build: "other" }],
  ["with another session on the same port", { session: "other" }],
  ["that has restarted", { generation: 3 }],
] as const) {
  test(`a controller ${who} is never sent the stop`, async () => {
    const { binding, did, stop, now } = fixture(pin(), controller);
    // With no time left nobody waits, and a stop that may go out still would.
    expect((await stop(binding, "stop", now())).state).toBe("unknown");
    expect(did).toEqual(["invalidate stop"]);
  });
}

/** What cannot name a controller, though the call and its connection agree on it. */
const NAMELESS: readonly object[] = [
  ...["", " "].flatMap((name) => [{ build: name }, { session: name }]),
  ...[0, -1, 0.5, 2 ** 53, Number.NaN].map((generation) => ({ generation })),
];
for (const nameless of NAMELESS) {
  test(`a controller that is only known as ${inspect(nameless)} is never sent the stop`, async () => {
    const binding = Object.freeze({
      ...pin(),
      target: Object.freeze({ ...target, ...nameless }),
    }) as ScreenBinding;
    const { did, stop, now } = fixture(binding, nameless);
    expect((await stop(binding, "stop", now())).state).toBe("unknown");
    expect(did).toEqual(["invalidate stop"]);
  });
}

/** Two controllers that take the same port one after the other. Each call keeps its connection. */
function replaced() {
  const [older, newer] = [pin("older"), pin("newer")];
  const written: string[] = [];
  const open = new Set(["first", "second"]);
  const state: { binding: ScreenBinding | undefined } = { binding: older };
  const to = (name: string, session: string) =>
    connected(
      (request) => {
        if (!open.has(name)) return Promise.reject(new Error("closed"));
        written.push(name);
        return released(request);
      },
      { ...identity, session },
    );
  const connections = new Map([
    [older, to("first", "session")],
    [newer, to("second", "replacement")],
  ]);
  const stop = createDriveStop({
    current: () => state,
    invalidate: (binding) => {
      if (state.binding === binding) state.binding = undefined;
    },
    connection: (binding) => connections.get(binding),
    now: () => 0,
  });
  return { older, newer, written, open, state, connections, stop };
}

test("a controller that took the port before anybody noticed is not sent the older call's stop", async () => {
  const { older, written, open, stop } = replaced();
  open.delete("first");
  expect((await stop(older, "stop", 500)).state).toBe("unknown");
  expect(written).toEqual([]);
});

test("nor when the older call is given the connection to the new controller by mistake", async () => {
  const { older, newer, written, connections, stop } = replaced();
  connections.set(older, connections.get(newer)!);
  expect((await stop(older, "stop", 500)).state).toBe("unknown");
  expect(written).toEqual([]);
});

test("a retired call still gets its one stop, on the connection it was made on", async () => {
  const { older, written, state, stop } = replaced();
  state.binding = undefined;
  expect((await stop(older, "stop", 500)).state).toBe("released");
  expect(written).toEqual(["first"]);
});

test("a connection that has become another controller's by the time it answers proves nothing", async () => {
  const binding = pin();
  const controller = { ...identity };
  const stop = createDriveStop({
    ...owning(binding),
    connection: () =>
      connected((request) => {
        controller.session = "other";
        return released(request);
      }, controller),
    now: () => 0,
  });
  expect((await stop(binding, "stop", 500)).state).toBe("unknown");
});

for (const what of ["fails", "begins another call", "notices a disconnect"] as const) {
  test(`when looking for the connection ${what}, nothing is sent`, async () => {
    const binding = pin();
    const state: { binding?: ScreenBinding } = {};
    let written = 0;
    let inner: ReturnType<typeof stop> | undefined;
    const stop: ReturnType<typeof createDriveStop> = createDriveStop({
      current: () => state,
      invalidate: () => undefined,
      connection: () => {
        if (what === "fails") throw new Error("no connection");
        if (what === "begins another call") state.binding = pin("newer");
        else inner = stop(binding, "disconnected", 0);
        return connected((request) => {
          written += 1;
          return released(request);
        });
      },
      now: () => 0,
    });
    expect((await stop(binding, "stop", 500)).state).toBe("unknown");
    await inner;
    expect(written).toBe(0);
  });
}

test("a failed connection is unknown, and what it said stays out of the receipt", async () => {
  const { binding, sent, stop, now } = fixture();
  const receipt = stop(binding, "cancelled", now() + 500);
  sent[0]?.fail(new Error("/Users/someone/.freefall/control.sock"));
  expect(JSON.stringify(await receipt)).toBe(JSON.stringify({ binding, state: "unknown" }));
});

test("the deadline is the stop's own, and an answer after it changes nothing", async () => {
  const { binding, sent, stop, pass, now } = fixture();
  const receipt = stop(binding, "stop", now() + 500);
  pass(499);
  const early = await Promise.race([receipt, Promise.resolve().then(() => "still waiting")]);
  expect(early).toBe("still waiting");
  pass(1);
  expect((await receipt).state).toBe("unknown");
  sent[0]?.answer();
  expect((await receipt).state).toBe("unknown");
});

test("an answer that waited behind a busy app past the deadline is late too", async () => {
  const binding = pin();
  let clock = 0;
  const stop = createDriveStop({
    ...owning(binding),
    connection: () =>
      connected((request) => {
        clock = 501;
        return released(request);
      }),
    now: () => clock,
  });
  expect((await stop(binding, "stop", 500)).state).toBe("unknown");
});

for (const [when, deadline] of [
  ["has passed", 0],
  ["is not a time", Number.NaN],
] as const) {
  test(`a stop whose deadline ${when} still goes out, and nobody waits for it`, async () => {
    const { binding, did, stop } = fixture();
    expect((await stop(binding, "stop", deadline)).state).toBe("unknown");
    expect(did).toEqual(["invalidate stop", "stop"]);
  });
}

test("a stop that is out is not withdrawn when its caller stops waiting", async () => {
  const { binding, sent, stop, pass, now } = fixture();
  const receipt = stop(binding, "stop", now() + 100);
  pass(100);
  await receipt;
  expect(sent[0]?.signal.aborted).toBe(false);
  pass(4_900);
  expect(sent[0]?.signal.aborted).toBe(true);
});

test("a far deadline and a connection that ignores cancelling end after five seconds", async () => {
  const { binding, stop, pass, now } = fixture();
  const receipt = stop(binding, "stop", now() + 60_000);
  pass(5_000);
  expect((await receipt).state).toBe("unknown");
});

test("a stop for an older call leaves the newer one alone", async () => {
  const { did, stop, state, now } = fixture(pin("newer"));
  expect((await stop(pin("older"), "stop", now())).state).toBe("unknown");
  expect(did).toEqual([]);
  expect(state.binding?.callId).toBe("newer");
});

test("a call that was already retired is still stopped", async () => {
  const { binding, did, sent, stop, state, now } = fixture();
  state.binding = undefined;
  const receipt = stop(binding, "stop", now() + 500);
  expect(did).toEqual(["invalidate stop", "stop"]);
  sent[0]?.answer();
  expect((await receipt).state).toBe("released");
});

test("two stops for one call share a request, each with its own deadline", async () => {
  const { binding, did, sent, stop, pass, now } = fixture();
  const hasty = stop(binding, "stop", now() + 100);
  const patient = stop(binding, "cancelled", now() + 1_000);
  pass(100);
  expect((await hasty).state).toBe("unknown");
  sent[0]?.answer();
  expect((await patient).state).toBe("released");
  expect(did.filter((step) => step === "stop")).toHaveLength(1);

  const again = stop(binding, "stop", now() + 100);
  expect(did.filter((step) => step === "stop")).toHaveLength(2);
  expect(sent[1]?.stopId).not.toBe(sent[0]?.stopId);
  sent[1]?.answer();
  expect((await again).state).toBe("released");
});

test("after a disconnect nothing is sent, as another app may have the port", async () => {
  const { binding, did, stop, now } = fixture();
  expect((await stop(binding, "disconnected", now())).state).toBe("unknown");
  expect(did).toEqual(["invalidate disconnected"]);
});

for (const port of [undefined, 0, -1, 65_536, 1.5, Number.NaN]) {
  for (const where of ["the call", "the call and its connection"] as const) {
    test(`with the port ${port} on ${where}, the call is retired and nothing is sent`, async () => {
      const binding = Object.freeze({
        ...pin(),
        target: Object.freeze({ ...target, port }),
      }) as ScreenBinding;
      const { did, stop, now } = fixture(binding, where === "the call" ? {} : { port });
      // With no time left nobody waits, and a stop that may go out still would.
      expect((await stop(binding, "stop", now())).state).toBe("unknown");
      expect(did).toEqual(["invalidate stop"]);
    });
  }
}

test("the first and the last port are fine", async () => {
  for (const port of [1, 65_535]) {
    const binding = Object.freeze({ ...pin(), target: Object.freeze({ ...target, port }) });
    const { sent, stop, now } = fixture(binding, { port });
    const receipt = stop(binding, "stop", now() + 500);
    sent[0]?.answer();
    expect((await receipt).state).toBe("released");
  }
});

test("nothing in the app can keep a stop from going out", async () => {
  const sent: string[] = [];
  const stop = createDriveStop({
    current: () => {
      throw new Error("no owner");
    },
    invalidate: () => {
      throw new Error("a listener failed");
    },
    connection: () =>
      connected(({ op }) => {
        sent.push(op);
        throw new Error("no connection");
      }),
  });
  expect((await stop(pin(), "stop", performance.now() + 500)).state).toBe("unknown");
  expect(sent).toEqual(["stop"]);
});

for (const [what, state, invalidate] of [
  ["throws before it retires the call", "unknown", "throw"],
  ["does nothing", "unknown", "nothing"],
  ["retires the call only once the stop is out", "unknown", "late"],
  ["throws after it retired the call", "released", "retire and throw"],
  ["retires the call", "released", "retire"],
] as const) {
  test(`when the owner ${what}, the stop goes out once and ends as ${state}`, async () => {
    const binding = pin();
    const owner = owning(binding);
    let written = 0;
    const stop = createDriveStop({
      current: owner.current,
      invalidate: () => {
        if (invalidate.startsWith("retire")) owner.invalidate();
        if (invalidate.endsWith("throw")) throw new Error("a listener failed");
      },
      connection: () =>
        connected((request) => {
          written += 1;
          if (invalidate === "late") owner.invalidate();
          return released(request);
        }),
      now: () => 0,
    });
    expect((await stop(binding, "stop", 500)).state).toBe(state);
    expect(written).toBe(1);
  });
}

test("a release does not count when the call has the screen again, or nobody can tell", async () => {
  for (const after of ["again", "unknown"] as const) {
    const binding = pin();
    const owner = owning(binding);
    let answered = false;
    const stop = createDriveStop({
      current: () => {
        if (!answered) return owner.current();
        if (after === "unknown") throw new Error("no owner");
        return { binding };
      },
      invalidate: owner.invalidate,
      connection: () =>
        connected((request) => {
          answered = true;
          return released(request);
        }),
      now: () => 0,
    });
    expect((await stop(binding, "stop", 500)).state, after).toBe("unknown");
  }
});

/** The owner as each look at it finds it, once the connection was looked up. The last one stays. */
const LOOKS: readonly (readonly [
  string,
  readonly ("newer" | "nobody" | "fails")[],
  number,
  string,
])[] = [
  ["a newer call", ["newer"], 0, "unknown"],
  ["a newer call, and then fails", ["newer", "fails"], 0, "unknown"],
  ["nobody", ["nobody"], 1, "released"],
  ["nobody, and then a newer call", ["nobody", "newer"], 1, "released"],
  ["nobody, and then fails", ["nobody", "fails"], 1, "unknown"],
  ["nothing, as it fails", ["fails"], 1, "unknown"],
  ["nothing, as it fails, and then nobody", ["fails", "nobody"], 1, "unknown"],
];
for (const [what, looks, writes, state] of LOOKS) {
  test(`when the last look at the owner finds ${what}, that decides alone`, async () => {
    const binding = pin();
    const owner = owning(binding);
    let left: string[] | undefined;
    let written = 0;
    const stop = createDriveStop({
      current: () => {
        if (!left) return owner.current();
        const found = left.length > 1 ? left.shift() : left[0];
        if (found === "fails") throw new Error("no owner");
        return found === "newer" ? { binding: pin("newer") } : {};
      },
      invalidate: owner.invalidate,
      connection: () => {
        left = [...looks];
        return connected((request) => {
          written += 1;
          return released(request);
        });
      },
      now: () => 0,
    });
    expect((await stop(binding, "stop", 500)).state).toBe(state);
    expect(written).toBe(writes);
  });
}

test("a release still counts when the next call has begun by the time it is known", async () => {
  const { binding, sent, state, stop, now } = fixture();
  const receipt = stop(binding, "stop", now() + 500);
  state.binding = pin("next");
  sent[0]?.answer();
  expect((await receipt).state).toBe("released");
});

for (const how of ["at once", "later"] as const) {
  test(`a stop that failed ${how} does not stand in the way of the next one`, async () => {
    const binding = pin();
    let tries = 0;
    const stop = createDriveStop({
      ...owning(binding),
      connection: () =>
        connected((request) => {
          tries += 1;
          if (tries > 1) return released(request);
          if (how === "at once") throw new Error("no connection");
          return Promise.reject(new Error("no connection"));
        }),
      now: () => 0,
    });
    expect((await stop(binding, "stop", 500)).state).toBe("unknown");
    expect((await stop(binding, "stop", 500)).state).toBe("released");
    expect(tries).toBe(2);
  });
}

test("a disconnected call is never sent a stop again, even with nobody else on the screen", async () => {
  const { binding, did, stop, now } = fixture();
  await stop(binding, "disconnected", now());
  // With no time left nothing waits, and a stop that may go out still would.
  for (const reason of ["stop", "cancelled", "superseded"] as const)
    expect((await stop(binding, reason, now())).state).toBe("unknown");
  expect(did).not.toContain("stop");
});

test("an answer after five seconds is late, whatever the caller would wait and the timer missed", async () => {
  const binding = pin();
  let clock = 0;
  const answerAt = async (ms: number) => {
    clock = 0;
    const stop = createDriveStop({
      ...owning(binding),
      connection: () =>
        connected((request) => {
          clock = ms;
          return released(request);
        }),
      now: () => clock,
    });
    return (await stop(binding, "stop", 60_000)).state;
  };
  expect(await answerAt(4_999)).toBe("released");
  expect(await answerAt(5_000)).toBe("unknown");
  expect(await answerAt(5_001)).toBe("unknown");
});

test("a disconnect does not wait for a stop that is out", async () => {
  const { binding, sent, stop, now } = fixture();
  const receipt = stop(binding, "stop", now() + 500);
  expect((await stop(binding, "disconnected", now() + 500)).state).toBe("unknown");
  sent[0]?.answer();
  expect((await receipt).state).toBe("released");
  expect(sent).toHaveLength(1);
});

test("a call that disconnects behind a newer one is never sent a stop, and the newer one goes on", async () => {
  const { did, stop, state, now } = fixture(pin("newer"));
  const older = pin("older");
  const newer = state.binding;
  await stop(older, "disconnected", now());
  expect(did, "the newer call is left alone").toEqual([]);
  expect(state.binding).toBe(newer);
  state.binding = undefined;
  for (const reason of ["stop", "cancelled", "superseded"] as const)
    expect((await stop(older, reason, now())).state).toBe("unknown");
  expect(did).not.toContain("stop");
});

test("a clock that goes back for one caller is not trusted for the other", async () => {
  const { binding, sent, stop, pass, turnBack, now } = fixture();
  const first = stop(binding, "stop", now() + 500);
  pass(300);
  const second = stop(binding, "cancelled", now() + 5_000);
  turnBack(100);
  sent[0]?.answer();
  expect((await Promise.all([first, second])).map(({ state }) => state)).toEqual([
    "unknown",
    "unknown",
  ]);
  expect(sent).toHaveLength(1);
  const next = stop(binding, "stop", now() + 500);
  sent[1]?.answer();
  expect((await next).state, "a new stop starts afresh").toBe("released");
});

test("a stop asked for again from inside the connection shares the one request", async () => {
  const binding = pin();
  let requests = 0;
  let inner: ReturnType<typeof stop> | undefined;
  const stop: ReturnType<typeof createDriveStop> = createDriveStop({
    ...owning(binding),
    connection: () =>
      connected((request) => {
        requests += 1;
        if (requests === 1) inner = stop(binding, "cancelled", 400);
        return released(request);
      }),
    now: () => 0,
  });
  expect((await stop(binding, "stop", 500)).state).toBe("released");
  expect((await inner)?.state).toBe("released");
  expect(requests).toBe(1);
});

/** What the clock says at each look at it; a missing entry throws. */
async function onClock(...readings: readonly (number | undefined)[]) {
  const binding = pin();
  const unhandled: unknown[] = [];
  const note = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", note);
  let look = 0;
  let requests = 0;
  const stop = createDriveStop({
    ...owning(binding),
    connection: () =>
      connected((request) => {
        requests += 1;
        return released(request);
      }),
    now: () => {
      const reading = readings[Math.min(look++, readings.length - 1)];
      if (reading === undefined) throw new Error("no clock");
      return reading;
    },
  });
  try {
    const { state } = await stop(binding, "stop", 1_500);
    await new Promise((resolve) => setImmediate(resolve));
    return { state, requests, unhandled };
  } finally {
    process.off("unhandledRejection", note);
  }
}

for (const [what, readings] of [
  ["throws from the start", [undefined]],
  ["throws later", [1_000, undefined]],
  ["throws at the very end", [1_000, 1_000, 1_000, 1_000, undefined]],
  ["runs backwards", [1_000, 1_000, 999]],
  ["runs backwards at the very end", [1_000, 1_000, 1_000, 1_000, 999]],
  // Start, after the lookup, first look of the caller, answer, last look of the caller.
  ["runs backwards from the answer to its caller", [1_000, 1_000, 1_100, 1_600, 1_200]],
  ["runs backwards from the caller to the answer", [1_000, 1_000, 1_400, 1_200, 1_450]],
  ["is not a number", [Number.NaN]],
  ["stops being a number", [1_000, 1_000, Number.NaN]],
  ["is endless", [Number.POSITIVE_INFINITY]],
] as const) {
  test(`with a clock that ${what} the stop still goes out, and nothing is claimed`, async () => {
    expect(await onClock(...readings)).toEqual({ state: "unknown", requests: 1, unhandled: [] });
  });
}

test("an answer right at the deadline is late, and one just before it is not", async () => {
  expect((await onClock(1_000, 1_000, 1_000, 1_400, 1_499)).state).toBe("released");
  expect((await onClock(1_000, 1_000, 1_000, 1_400, 1_500)).state).toBe("unknown");
});

for (const [lookup, ends] of [
  [0, 5_000],
  [2_000, 5_000],
  [4_999, 5_000],
  [5_000, 5_000],
  [5_500, 5_500],
] as const) {
  test(`when finding the connection takes ${lookup} ms and nobody answers, all of it ends after ${ends}`, async () => {
    const binding = pin();
    let clock = 0;
    let signal: AbortSignal | undefined;
    const stop = createDriveStop({
      ...owning(binding),
      connection: () => {
        clock += lookup;
        return connected((_, aborted) => {
          signal = aborted;
          return new Promise(() => undefined);
        });
      },
      now: () => clock,
    });
    const times: { aborted?: number; settled?: number } = {};
    void stop(binding, "stop", 25_000).then(
      ({ state }) => {
        expect(state).toBe("unknown");
        times.settled = clock;
      },
      () => undefined,
    );
    signal?.addEventListener("abort", () => (times.aborted = clock));
    for (; times.settled === undefined && clock < 30_000; clock += 1) {
      mock.timers.tick(clock === lookup ? 0 : 1);
      if (signal?.aborted) await new Promise((resolve) => setImmediate(resolve));
    }
    expect(times).toEqual({ aborted: ends, settled: ends });
  });
}

test("a caller without a deadline waits for the answer, and both timers are cleared", async () => {
  const { binding, sent, stop } = fixture();
  const running = new Map<unknown, number | undefined>();
  const { setTimeout: start, clearTimeout: clear } = globalThis;
  try {
    globalThis.setTimeout = ((run: () => void, ms?: number) => {
      const timer = start(run, ms);
      running.set(timer, ms);
      return timer;
    }) as typeof setTimeout;
    globalThis.clearTimeout = (timer) => {
      running.delete(timer);
      clear(timer);
    };
    const receipt = stop(binding, "stop", Number.POSITIVE_INFINITY);
    expect([...running.values()], "the stop's own and its caller's").toEqual([5_000, 5_000]);
    sent[0]?.answer();
    expect((await receipt).state).toBe("released");
    expect(running.size).toBe(0);
  } finally {
    Object.assign(globalThis, { setTimeout: start, clearTimeout: clear });
  }
});

test("a clock that fails does not withdraw a stop that is out before its five seconds", async () => {
  const binding = pin();
  let signal: AbortSignal | undefined;
  const stop = createDriveStop({
    ...owning(binding),
    connection: () =>
      connected((_, aborted) => {
        signal = aborted;
        return new Promise(() => undefined);
      }),
    now: () => Number.NaN,
  });
  expect((await stop(binding, "stop", 1_500)).state).toBe("unknown");
  mock.timers.tick(4_999);
  expect(signal?.aborted).toBe(false);
  mock.timers.tick(1);
  expect(signal?.aborted).toBe(true);
});

test("a clock that stands still or moves on is fine", async () => {
  expect((await onClock(1_000)).state).toBe("released");
  expect((await onClock(1_000, 1_001, 1_002, 1_003, 1_004)).state).toBe("released");
});

/** The stop with the owner of the screen's calls, on one clock. */
function owned() {
  const owner = createScreenCallOwner();
  const { revision: _, ...call } = pin();
  const order: string[] = [];
  const stop = createDriveStop({
    current: owner.current,
    invalidate: () => owner.retire("stop"),
    connection: () =>
      connected((request) => {
        order.push("sent");
        return released(request);
      }),
    now: () => 0,
  });
  return { owner, call, order, stop, begun: owner.begin(call)! };
}

test("with the real owner, Stop aborts the call and leaves an uncertain action uncertain", async () => {
  const { owner, order, stop, begun } = owned();
  owner.beginInput(begun.binding);
  begun.signal.addEventListener("abort", () => order.push(`aborted ${begun.signal.reason}`));
  expect((await stop(begun.binding, "stop", 500)).state).toBe("released");
  expect(order).toEqual(["aborted stop", "sent"]);
  expect(owner.current()).toEqual({ binding: undefined, unresolvedAction: true });
});

test("a call that begins while the old one is aborted is not hit by the old one's stop", async () => {
  const { owner, call, order, stop, begun } = owned();
  let next: ReturnType<typeof owner.begin>;
  begun.signal.addEventListener("abort", () => (next = owner.begin({ ...call, callId: "next" })));
  expect((await stop(begun.binding, "stop", 500)).state).toBe("unknown");
  expect(order).toEqual([]);
  expect(owner.current().binding).toBe(next?.binding);
  expect(next?.signal.aborted).toBe(false);
});
