import { mock } from "node:test";
import { expect, test } from "@playwright/test";
import type { ScreenDriverState } from "../../contracts/screen-driver";
import { FreefallCompanion } from "../../electron/freefall/companion";
import type { BrainReply, FreefallHost } from "../../electron/freefall/host";
import { createFreefallLifecycle } from "../../electron/freefall/lifecycle";

const STOPPED = { status: "stopped" } as const;
const STARTING = { status: "starting" } as const;
const READY = { status: "ready" } as const;
const PRIVATE_READY = {
  status: "ready",
  mcp: { command: "/Users/ann/Freefall.app/python3", args: ["-m", "freefall", "mcp"] },
  port: 8765,
  token: "added later",
} as const;
const OPEN_FAILED = { status: "failed", message: "Freefall could not be opened." } as const;

/** A source with no process or port. Like the companion, it sends each state along. */
function synthetic(initial: ScreenDriverState = STOPPED) {
  let current = initial;
  const watchers = new Set<{ readonly tell: (state: ScreenDriverState) => void }>();
  /** Changes the state at once. The notification waits until the returned function is called. */
  const change = (next: ScreenDriverState) => {
    current = next;
    const told = [...watchers];
    return () => told.forEach(({ tell }) => tell(next));
  };
  const source = {
    state: () => current,
    subscribe: (tell: (state: ScreenDriverState) => void) => {
      const watcher = { tell };
      watchers.add(watcher);
      return () => void watchers.delete(watcher);
    },
  };
  return {
    source,
    driver: createFreefallLifecycle(source),
    watchers,
    change,
    become: (next: ScreenDriverState) => change(next)(),
  };
}

function listen(driver: ReturnType<typeof createFreefallLifecycle>) {
  const seen: ScreenDriverState[] = [];
  return { seen, leave: driver.subscribe((state) => seen.push(state)) };
}

test("every state is passed on with only its public part", () => {
  const { driver, become } = synthetic();
  const { seen } = listen(driver);
  expect(driver.state()).toStrictEqual(STOPPED);
  const missing = ["screen-recording", "accessibility"] as const;
  const steps: [ScreenDriverState, ScreenDriverState][] = [
    [STARTING, STARTING],
    [
      { status: "needs-permission", missing },
      { status: "needs-permission", missing },
    ],
    [PRIVATE_READY, READY],
    [{ status: "failed", message: "Freefall could not be opened: EACCES /Users/ann" }, OPEN_FAILED],
    [STOPPED, STOPPED],
    [STARTING, STARTING],
    [PRIVATE_READY, READY],
    [{ status: "not-installed" }, { status: "not-installed" }],
  ];
  for (const [next, shown] of steps) {
    become(next);
    expect(driver.state()).toStrictEqual(shown);
  }
  expect(seen).toStrictEqual(steps.map(([, shown]) => shown));
});

test("a snapshot is a frozen copy", () => {
  const missing: ("screen-recording" | "accessibility")[] = ["screen-recording"];
  const state = { status: "needs-permission" as const, missing };
  const { driver, become } = synthetic();
  const { seen } = listen(driver);
  become(state);
  const read = driver.state();
  missing.push("accessibility");
  Object.assign(state, { status: "ready" });
  for (const kept of [read, seen[0]]) {
    expect(kept).toStrictEqual({ status: "needs-permission", missing: ["screen-recording"] });
    expect(Object.isFrozen(kept)).toBe(true);
    expect(Object.isFrozen(kept?.status === "needs-permission" && kept.missing)).toBe(true);
  }
  for (const next of [READY, STOPPED, { status: "failed", message: "" } as const]) {
    become(next);
    expect(Object.isFrozen(driver.state())).toBe(true);
  }
});

test("a failure in other words than the companion's own becomes one general sentence", () => {
  const { driver, become } = synthetic();
  for (const message of [
    "",
    "connect ENOENT /Users/ann/.freefall/control-8765.sock",
    "Error: Freefall could not be opened: /Users/ann",
  ]) {
    become({ status: "failed", message });
    expect(driver.state()).toStrictEqual({
      status: "failed",
      message: "Freefall is not working.",
    });
  }
});

test("equal states are announced once", () => {
  const { driver, become } = synthetic();
  const { seen } = listen(driver);
  become(STOPPED);
  become(PRIVATE_READY);
  become({ ...PRIVATE_READY, port: 8766 } as ScreenDriverState);
  become({ status: "failed", message: "Freefall could not be opened: EACCES" });
  become({ status: "failed", message: "Freefall could not be opened: ENOENT" });
  become({ status: "needs-permission", missing: ["accessibility"] });
  become({ status: "needs-permission", missing: ["accessibility"] });
  become({ status: "needs-permission", missing: ["screen-recording"] });
  expect(seen).toStrictEqual([
    READY,
    OPEN_FAILED,
    { status: "needs-permission", missing: ["accessibility"] },
    { status: "needs-permission", missing: ["screen-recording"] },
  ]);
});

test("a delayed notification cannot bring back an older state", () => {
  const { driver, change, become } = synthetic();
  const { seen } = listen(driver);
  const ready = change(PRIVATE_READY);
  const stopped = change(STOPPED);
  const starting = change(STARTING);
  starting();
  ready();
  expect(driver.state()).toStrictEqual(STARTING);
  stopped();
  expect(seen).toStrictEqual([STARTING]);
  become(PRIVATE_READY);
  expect(seen).toStrictEqual([STARTING, READY]);
});

test("one who joins before a delayed notification does not hide it from the others", () => {
  const { driver, change } = synthetic();
  const early = listen(driver);
  const ready = change(PRIVATE_READY);
  const late = listen(driver);
  ready();
  expect(early.seen).toStrictEqual([READY]);
  expect(late.seen).toEqual([]);
});

test("removing one subscriber twice leaves the other, also when both are the same function", () => {
  const { driver, watchers, become } = synthetic();
  let told = 0;
  const count = () => (told += 1);
  const leave = driver.subscribe(count);
  driver.subscribe(count);
  become(STARTING);
  expect(told).toBe(2);
  leave();
  leave();
  become(PRIVATE_READY);
  expect(told).toBe(3);
  expect(watchers.size).toBe(1);
});

test("nothing stays on the source after the last one left, and a later one works again", () => {
  const { driver, watchers, become } = synthetic();
  expect(watchers.size).toBe(0);
  for (let round = 0; round < 50; round += 1) {
    const one = listen(driver);
    const two = listen(driver);
    expect(watchers.size).toBe(1);
    become(PRIVATE_READY);
    one.leave();
    expect(watchers.size).toBe(1);
    two.leave();
    expect(watchers.size).toBe(0);
    become(STOPPED);
    expect(driver.state()).toStrictEqual(STOPPED);
    expect([one.seen, two.seen]).toStrictEqual([[READY], [READY]]);
  }
  const first = listen(driver);
  first.leave();
  const next = listen(driver);
  first.leave();
  become(STARTING);
  expect(next.seen).toStrictEqual([STARTING]);
});

test("one who left is not told, even by a notification already on its way", () => {
  const { driver, change, become } = synthetic();
  const gone = listen(driver);
  const late = change(PRIVATE_READY);
  gone.leave();
  late();
  const next = listen(driver);
  late();
  expect([gone.seen, next.seen]).toEqual([[], []]);

  const seen: string[] = [];
  const leaveFirst = driver.subscribe(() => {
    seen.push("first");
    leaveFirst();
    leaveSecond();
  });
  const leaveSecond = driver.subscribe(() => seen.push("second"));
  driver.subscribe(() => seen.push("third"));
  become(STOPPED);
  become(STARTING);
  expect(seen).toEqual(["first", "third", "third"]);
});

test("one who joins while another is told hears only what comes after", () => {
  const { driver, become } = synthetic();
  const seen: ScreenDriverState[] = [];
  const leave = driver.subscribe(() => {
    leave();
    driver.subscribe((state) => seen.push(state));
  });
  become(STARTING);
  expect(seen).toEqual([]);
  become(PRIVATE_READY);
  expect(seen).toStrictEqual([READY]);
});

for (const delayed of [false, true]) {
  test(`a listener that changes the state leaves no older one behind${delayed ? ", also when the notification waits" : ""}`, () => {
    const { driver, change, become } = synthetic();
    let later = () => {};
    const first: ScreenDriverState[] = [];
    driver.subscribe((state) => {
      first.push(state);
      if (state.status !== "ready") return;
      later = change(STOPPED);
      if (!delayed) later();
    });
    const { seen } = listen(driver);
    become(STARTING);
    become(PRIVATE_READY);
    later();
    expect(first).toStrictEqual([STARTING, READY, STOPPED]);
    expect(seen).toStrictEqual([STARTING, STOPPED]);
  });
}

test("a listener that fails does not keep the others from being told", () => {
  const { driver, become } = synthetic();
  const failure = new Error("listener");
  driver.subscribe(() => {
    throw failure;
  });
  const { seen } = listen(driver);
  const logged = mock.method(console, "error", () => {});
  try {
    become(STARTING);
    become(PRIVATE_READY);
    expect(logged.mock.calls.map((call) => call.arguments.at(-1) as unknown)).toEqual([
      failure,
      failure,
    ]);
  } finally {
    logged.mock.restore();
  }
  expect(seen).toStrictEqual([STARTING, READY]);
});

test("it reads and listens, and offers nothing else", () => {
  const { source, change } = synthetic();
  const used = new Set<PropertyKey>();
  const driver = createFreefallLifecycle(
    new Proxy(source, {
      get: (target, name, receiver) => {
        used.add(name);
        return Reflect.get(target, name, receiver) as unknown;
      },
    }),
  );
  const timers = (["setTimeout", "setInterval", "setImmediate"] as const).map((name) =>
    mock.method(globalThis, name),
  );
  try {
    const { seen, leave } = listen(driver);
    change(PRIVATE_READY)();
    leave();
    expect(seen).toStrictEqual([READY]);
    expect(timers.map((timer) => timer.mock.callCount())).toEqual([0, 0, 0]);
  } finally {
    timers.forEach((timer) => timer.mock.restore());
  }
  expect([...used].sort()).toEqual(["state", "subscribe"]);
  expect(Object.keys(driver).sort()).toEqual(["state", "subscribe"]);
});

/** The real companion on a Mac that is not there. `did` holds everything it asked of that Mac. */
function standIn() {
  const did: string[] = [];
  const mac = {
    tasks: { kind: "no-brain" } as BrainReply,
    running: false,
    allowed: true,
    launchError: undefined as Error | undefined,
    now: 0,
  };
  const note = <T>(what: string, value: T): T => {
    did.push(what);
    return value;
  };
  const host: FreefallHost = {
    findApp: () => note("find", "/Users/ann/Freefall.app"),
    version: () => note("version", "0.3.2"),
    readReadiness: () =>
      note("readiness", {
        screenRecording: mac.allowed,
        accessibility: mac.allowed,
        microphone: false,
      }),
    isRunning: () => Promise.resolve(note("running", mac.running)),
    launch: () =>
      note("launch", mac.launchError ? Promise.reject(mac.launchError) : Promise.resolve()),
    quit: () => Promise.resolve(note("quit", undefined)),
    choices: {
      made: () => Promise.resolve(note("made", true)),
      save: () => Promise.resolve(note("save", undefined)),
      runsTasks: () => Promise.resolve(note("runs tasks", true)),
    },
    ask: (request) =>
      Promise.resolve(
        note(`ask ${request}`, request === "tasks" ? mac.tasks : { kind: "no-brain" as const }),
      ),
    now: () => mac.now,
  };
  return { mac, did, companion: new FreefallCompanion(host) };
}

test("it follows the real companion and asks nothing of the Mac", async () => {
  const follow = async (watched: boolean) => {
    const { mac, did, companion } = standIn();
    const driver = createFreefallLifecycle(companion);
    const { seen } = watched ? listen(driver) : { seen: [] };
    const check = async (change: Partial<typeof mac>) => {
      Object.assign(mac, change);
      await companion.check();
      if (watched) driver.state();
    };
    await check({});
    await check({ running: true, allowed: false });
    await check({ tasks: { kind: "value", port: 8765 }, allowed: true });
    await check({ tasks: { kind: "no-brain" }, running: false });
    mac.tasks = { kind: "value", port: 8766 };
    await companion.open();
    await check({});
    return { did, seen };
  };
  const { did, seen } = await follow(true);
  expect(seen).toStrictEqual([
    STARTING,
    { status: "needs-permission", missing: ["screen-recording", "accessibility"] },
    READY,
    STOPPED,
    STARTING,
    READY,
  ]);
  expect(did).toEqual((await follow(false)).did);
});

// The adapter knows the companion's sentences by heart. This fails when one is reworded there.
const later = { now: 40_000 };
const unanswered: BrainReply = { kind: "error", message: "ENOENT /Users/ann" };
for (const [name, changes, message] of [
  [
    "cannot be opened",
    [{ launchError: new Error("EACCES /Users/ann") }],
    "Freefall could not be opened.",
  ],
  ["does not open", [{}, later], "Freefall did not open. Try to start it again."],
  [
    "does not connect",
    [{ running: true }, later],
    "Freefall is open but not connected. Restart it to use the screen.",
  ],
  [
    "does not answer",
    [{ running: true, tasks: unanswered }, later],
    "Freefall is open but not answering.",
  ],
] as const) {
  test(`a Freefall that ${name} is explained without what the system said`, async () => {
    const { mac, companion } = standIn();
    for (const change of changes) {
      Object.assign(mac, change);
      await companion.check();
    }
    expect(createFreefallLifecycle(companion).state()).toStrictEqual({ status: "failed", message });
  });
}
