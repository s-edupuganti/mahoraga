import { mock } from "node:test";
import { expect, test } from "@playwright/test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { LostScreen } from "../../contracts/ipc";
import { levelTooLowReason } from "../../contracts/held-step";
import { createLostScreen } from "../../electron/application/lost-screen";
import { FreefallCompanion, type FreefallState } from "../../electron/freefall/companion";
import {
  freefallPython,
  type BrainReply,
  type FreefallHost,
  type FreefallReadiness,
} from "../../electron/freefall/host";
import { createFreefallLifecycle } from "../../electron/freefall/lifecycle";
import { createScreenSetup } from "../../electron/freefall/setup";
import { createMahoragaExtension } from "../../electron/mahoraga/extension";
import { StoppedScreen } from "../../electron/mahoraga/stopped-screen";

// One check of a ready Freefall that brings no whole answer. What it is let pass for, what still
// ends at once, and what everybody who follows Freefall sees until the next answer.

const APP = "/Applications/Freefall.app";
const STARTING = { status: "starting" } as const;
const LET_PASS = { status: "starting", missedOn: 8765 } as const;
const ready = (port = 8765, app = APP): FreefallState => ({
  status: "ready",
  mcp: { command: freefallPython(app), args: ["-m", "freefall", "mcp"] },
  port,
});

/** What Freefall does with the next question. */
type Answer = "good" | "late" | "refuses" | "offline" | "nobody" | "replaced meanwhile";

function setUp() {
  const mac = {
    app: APP as string | undefined,
    version: "0.4.0",
    running: true,
    readiness: { screenRecording: true, accessibility: true, microphone: false } as
      FreefallReadiness | undefined,
    answer: "good" as Answer,
    port: 8765,
    /** Goes up when another Freefall takes the socket over. */
    generation: 0,
    mode: "drive" as string | undefined,
    looks: 0,
    checks: 0,
    did: [] as string[],
    now: 0,
  };
  const heardFrom = new WeakMap<BrainReply, { generation: number; missedAt?: number }>();
  const waits = new Map<string, Promise<void>>();
  const hold = (question: "observe" | "runsTasks" | "quit") => {
    let letGo = () => {};
    waits.set(question, new Promise<void>((done) => (letGo = done)));
    return () => letGo();
  };
  const reply = (request: "tasks" | "observe"): BrainReply => {
    const { port, generation } = mac;
    const said: BrainReply =
      mac.answer === "good"
        ? {
            kind: "value",
            port,
            // A look that works brings a new picture.
            ...(request === "observe" ? { mode: mac.mode, picture: mac.looks } : {}),
          }
        : mac.answer === "offline"
          ? { kind: "offline" }
          : mac.answer === "nobody"
            ? { kind: "no-brain" }
            : mac.answer === "replaced meanwhile"
              ? { kind: "replaced" }
              : { kind: "error", message: mac.answer };
    heardFrom.set(said, { generation, ...(mac.answer === "late" ? { missedAt: port } : {}) });
    return said;
  };
  const host: FreefallHost = {
    findApp: () => mac.app,
    version: () => mac.version,
    readReadiness: () => mac.readiness,
    isRunning: async () => mac.running,
    launch: async () => void mac.did.push("open"),
    quit: async () => {
      mac.did.push("quit");
      await waits.get("quit");
    },
    choices: {
      made: async () => true,
      save: async (mode) => void mac.did.push(`save ${mode}`),
      runsTasks: async () => {
        await waits.get("runsTasks");
        return true;
      },
    },
    ask: async (request) => {
      if (request === "observe") mac.looks += 1;
      else mac.checks += 1;
      const said = reply(request);
      if (request === "observe") await waits.get("observe");
      return said;
    },
    replacedSince: (said) => heardFrom.get(said)?.generation !== mac.generation,
    missedAt: (said) => heardFrom.get(said)?.missedAt,
    now: () => mac.now,
  };
  const companion = new FreefallCompanion(host);
  const seen: FreefallState[] = [];
  companion.subscribe((state) => seen.push(state));
  const check = async (changes: Partial<typeof mac> = {}) => {
    Object.assign(mac, changes);
    await companion.check();
    return companion.state();
  };
  return { mac, companion, seen, check, hold };
}

/** A ready Freefall whose last answer did not come. */
async function waiting() {
  const all = setUp();
  expect(await all.check()).toStrictEqual(ready());
  expect(await all.check({ answer: "late" })).toStrictEqual(LET_PASS);
  return all;
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test.describe("the rule", () => {
  test("one missed answer is let pass, and the next good one makes it ready again", async () => {
    const { mac, seen, check } = await waiting();
    expect(await check({ answer: "good" })).toStrictEqual(ready());
    expect(seen).toStrictEqual([ready(), LET_PASS, ready()]);
    expect(mac.did).toEqual([]);
  });

  test("a second one in a row ends it, and Freefall is called failed as soon as before", async () => {
    const { check } = await waiting();
    expect(await check()).toStrictEqual(STARTING);
    expect(await check({ now: 39_999 })).toStrictEqual(STARTING);
    expect(await check({ now: 40_000 })).toStrictEqual({
      status: "failed",
      message: "Freefall is open but not answering: late",
    });
  });

  // The last column is for a Freefall that already missed an answer, where that differs.
  for (const [name, changes, next, later] of [
    ["nothing listens", { answer: "nobody" }, STARTING],
    ["its app is not connected", { answer: "offline" }, STARTING],
    ["it refuses the question", { answer: "refuses" }, STARTING],
    ["the silence comes from another port", { answer: "late", port: 8766 }, STARTING],
    ["another one answers on another port", { port: 8766 }, ready(8766), STARTING],
    ["another one took its socket since", { answer: "late", generation: 1 }, STARTING],
    ["it is replaced meanwhile", { answer: "replaced meanwhile" }, { status: "stopped" }, STARTING],
    ["another copy is installed", { answer: "late", app: "/Users/ann/Freefall.app" }, STARTING],
    ["another version is installed", { answer: "late", version: "0.5.0" }, STARTING],
    ["it is not running", { answer: "late", running: false }, { status: "stopped" }],
    [
      "its file says a permission is missing",
      {
        answer: "late",
        readiness: { screenRecording: true, accessibility: false, microphone: false },
      },
      { status: "needs-permission", missing: ["accessibility"] },
    ],
    [
      "it is not installed any more",
      { answer: "late", app: undefined },
      { status: "not-installed" },
    ],
  ] as const) {
    test(`it ends at once when ${name}`, async () => {
      const first = setUp();
      await first.check();
      expect(await first.check({ answer: "good", ...changes })).toStrictEqual(next);
      const second = await waiting();
      expect(await second.check({ answer: "good", ...changes })).toStrictEqual(later ?? next);
    });
  }

  for (const [name, changes, after] of [
    ["another port", { port: 8766 }, ready(8766)],
    ["another Freefall on the same port", { generation: 1 }, ready()],
    ["another version", { version: "0.5.0" }, ready()],
    ["another copy", { app: "/Users/ann/Freefall.app" }, ready(8765, "/Users/ann/Freefall.app")],
  ] as const) {
    test(`a good answer from ${name} ends the old connection before it starts one`, async () => {
      const { seen, check } = await waiting();
      expect(await check({ answer: "good", ...changes })).toStrictEqual(STARTING);
      expect(await check()).toStrictEqual(after);
      expect(seen).toStrictEqual([ready(), LET_PASS, STARTING, after]);
    });
  }

  test("a Freefall that keeps missing every other answer is let pass once, not for ever", async () => {
    const { seen, check } = setUp();
    for (let turn = 0; turn < 300; turn += 1) await check({ answer: turn % 2 ? "late" : "good" });
    const lost = seen.filter(({ status }) => status === "starting");
    expect(lost).toHaveLength(150);
    expect(lost.filter((state) => "missedOn" in state)).toEqual([LET_PASS]);
    expect(lost[0]).toStrictEqual(LET_PASS);
  });

  for (const [good, next] of [
    [29, STARTING],
    [30, LET_PASS],
  ] as const) {
    test(`after ${good} good answers the next missed one ${next === LET_PASS ? "is let pass" : "ends it"}`, async () => {
      const { check } = await waiting();
      for (let turn = 0; turn < good; turn += 1) await check({ answer: "good" });
      expect(await check({ answer: "late" })).toStrictEqual(next);
    });
  }

  test("the next question comes a quarter of a second later, then every two seconds again", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const { mac, companion } = setUp();
    try {
      companion.start();
      await settle();
      const pass = async (ms: number) => {
        mock.timers.tick(ms);
        await settle();
        return mac.checks;
      };
      expect(companion.state()).toStrictEqual(ready());
      mac.answer = "late";
      expect(await pass(2_000)).toBe(2);
      expect(companion.state()).toStrictEqual(LET_PASS);
      expect(await pass(249)).toBe(2);
      expect(await pass(1)).toBe(3);
      expect(companion.state()).toStrictEqual(STARTING);
      expect(await pass(1_999)).toBe(3);
      expect(await pass(1)).toBe(4);
    } finally {
      companion.stop();
      mock.timers.reset();
    }
  });

  test("a look at the mode ends it as soon as another Freefall took the socket over", async () => {
    const { mac, companion } = await waiting();
    mac.generation = 1;
    await companion.refreshMode();
    expect(companion.state()).toStrictEqual(STARTING);
    expect(mac.looks).toBe(0);
  });

  for (const restart of ["open", "use"] as const) {
    test(`${restart === "open" ? "opening it again" : "another mode"} ends it at once while an answer is missing`, async () => {
      const { mac, companion, seen, hold } = await waiting();
      const letGo = hold("quit");
      const done = restart === "open" ? companion.open() : companion.use("background");
      await settle();
      expect(seen.at(-1)).toStrictEqual(STARTING);
      letGo();
      await done;
      expect(mac.did).toEqual(restart === "open" ? ["open"] : ["quit", "save background", "open"]);
    });
  }
});

// A status or a Stop is about work that one Freefall has, so nobody else may get it.
test.describe("the Freefall that has the work", () => {
  const ENOUGH = 60_000;
  const identityOf = (companion: FreefallCompanion) => {
    const identity = companion.readyIdentity();
    if (!identity) throw new Error("no Freefall is ready");
    return identity;
  };

  test("is the same one after a missed answer, and is waited for", async () => {
    const { companion, check } = await waiting();
    const identity = identityOf(companion);
    let known = false;
    const there = companion.isStillThere(identity, ENOUGH).finally(() => (known = true));
    await settle();
    expect(known).toBe(false);
    await check({ answer: "good" });
    expect(await there).toBe(true);
    expect(companion.readyIdentity()).toBe(identity);
  });

  for (const [name, changes] of [
    ["another one answers on another port", { port: 8766 }],
    ["another one answers in its place", { generation: 1 }],
    ["another version answers", { version: "0.5.0" }],
    ["it misses the next answer too", { answer: "late" }],
    ["nobody answers any more", { answer: "nobody" }],
    ["it is replaced during the check", { answer: "replaced meanwhile" }],
  ] as const) {
    test(`is not there when ${name}`, async () => {
      const { companion, check } = await waiting();
      const identity = identityOf(companion);
      const there = companion.isStillThere(identity, ENOUGH);
      await check({ answer: "good", ...changes });
      expect(await there).toBe(false);
      expect(companion.readyIdentity()).toBeUndefined();
      // Whoever is ready next is not taken for it.
      for (let turn = 0; turn < 2; turn += 1) await check({ answer: "good" });
      expect(companion.state()).toMatchObject({ status: "ready" });
      expect(await companion.isStillThere(identity, ENOUGH)).toBe(false);
      expect(await companion.isStillThere(identityOf(companion), ENOUGH)).toBe(true);
    });
  }

  test("is not there once another one took its place, before and after a check sees it", async () => {
    const { mac, companion, seen, check } = setUp();
    await check();
    const identity = identityOf(companion);
    expect(await companion.isStillThere(identity, ENOUGH)).toBe(true);
    mac.generation = 1;
    expect(await companion.isStillThere(identity, ENOUGH)).toBe(false);
    await check();
    // Nobody is told, as the port and the tools are the same.
    expect(seen).toStrictEqual([ready()]);
    expect(await companion.isStillThere(identity, ENOUGH)).toBe(false);
    expect(await companion.isStillThere(identityOf(companion), ENOUGH)).toBe(true);
  });

  test("is not known to be there when the wait ends before the next answer", async () => {
    const { companion, check } = await waiting();
    const identity = identityOf(companion);
    expect(await companion.isStillThere(identity, 0)).toBe(false);
    const over = new AbortController();
    const there = companion.isStillThere(identity, ENOUGH, over.signal);
    over.abort();
    expect(await there).toBe(false);
    expect(await companion.isStillThere(identity, ENOUGH, over.signal)).toBe(false);
    await check({ answer: "good" });
    expect(await companion.isStillThere(identity, 0)).toBe(true);
  });

  /** Whether an answer about this Freefall is there without a wait, while one is missing. */
  const isKnownAtOnce = async (companion: FreefallCompanion, identity: object, waitMs = ENOUGH) => {
    let there: boolean | undefined;
    const over = new AbortController();
    const asked = companion.isStillThere(identity, waitMs, over.signal);
    asked.then(
      (answer) => (there = answer),
      () => undefined,
    );
    await settle();
    const known = there !== undefined;
    over.abort();
    expect(await asked).toBe(false);
    return known;
  };

  test("is not waited for while another one misses an answer", async () => {
    const { companion, check } = setUp();
    await check();
    const before = identityOf(companion);
    await check({ port: 8766 });
    const now = identityOf(companion);
    expect(now).not.toBe(before);
    await check({ answer: "late" });
    expect(companion.state()).toMatchObject({ missedOn: 8766 });
    expect(await isKnownAtOnce(companion, before)).toBe(true);
    // The one that missed it can still come back.
    expect(await isKnownAtOnce(companion, now)).toBe(false);
  });

  test("is not waited for once its socket or secret changed, or when there is no time for it", async () => {
    const { mac, companion } = await waiting();
    const identity = identityOf(companion);
    expect(await isKnownAtOnce(companion, identity)).toBe(false);
    expect(await isKnownAtOnce(companion, identity, 0)).toBe(true);
    mac.generation = 1;
    expect(await isKnownAtOnce(companion, identity)).toBe(true);
  });
});

test.describe("until the next answer", () => {
  test("Setup sees no Ready, no mode and only the permissions Freefall's file gives", async () => {
    const { mac, companion, check } = setUp();
    // Ready proves the first two when the file says nothing. #399 wants two pictures for that.
    mac.readiness = undefined;
    for (let turn = 0; turn < 2; turn += 1) await check();
    await companion.refreshMode();
    const setup = createScreenSetup({
      companion,
      installer: { percent: () => undefined, install: () => Promise.resolve() },
      offered: true,
      openUrl: () => Promise.resolve(),
    });
    const allowed = { "screen-recording": true, accessibility: true, microphone: false };
    expect(setup.read()).toMatchObject({ status: "ready", mode: "drive", allowed });

    await check({ answer: "late" });
    const looks = mac.looks;
    const none = { "screen-recording": false, accessibility: false, microphone: false };
    expect(setup.read()).toStrictEqual({ status: "starting", allowed: none, needsChoice: false });
    // Nothing is asked for on the strength of the old answer, not even by a click.
    await companion.refreshMode({ force: true });
    expect(mac.looks).toBe(looks);
    expect(companion.mode()).toBeUndefined();
  });

  test("an old mode does not come back with the next answer, nor does a look from before", async () => {
    const { mac, companion, check, hold } = setUp();
    await check();
    await companion.refreshMode();
    expect(companion.mode()).toBe("drive");
    mac.now += 15_000;
    const letGo = hold("observe");
    const look = companion.refreshMode();
    await check({ answer: "late" });
    expect(companion.mode()).toBeUndefined();
    // Meanwhile the person picked another mode in Freefall itself.
    await check({ answer: "good", mode: "guide" });
    expect(companion.mode()).toBeUndefined();
    letGo();
    await look;
    expect(companion.mode()).toBeUndefined();
    await companion.refreshMode();
    expect(companion.mode()).toBe("guide");
  });

  test("a stopped step offers no Reopen, and a click changes nothing", async () => {
    const { mac, companion, check } = setUp();
    const stopped = new StoppedScreen(companion, () => undefined);
    await check();
    stopped.found("step");
    expect(stopped.callId()).toBe("step");
    await check({ answer: "late" });
    expect(stopped.callId()).toBeNull();
    expect(await stopped.reopen()).toBe(false);
    expect(mac.did).toEqual([]);
    await check({ answer: "good" });
    expect(stopped.callId()).toBe("step");
  });

  test("the driver's state and the window hear that it is starting, once and nothing more", async () => {
    const { companion, check } = setUp();
    const driver = createFreefallLifecycle(companion);
    const told: unknown[] = [];
    driver.subscribe((state) => told.push(state));
    const lost: (LostScreen | null)[] = [];
    const screen = createLostScreen(companion, (next) => lost.push(next));
    await check();
    await check({ answer: "late" });
    expect(driver.state()).toStrictEqual(STARTING);
    expect(screen.current()).toStrictEqual({ ...STARTING, since: expect.any(String) });
    await check();
    expect(told).toStrictEqual([{ status: "ready" }, STARTING]);
    expect(lost).toStrictEqual([{ ...STARTING, since: expect.any(String) }]);
  });

  test("whether it can do whole tasks is not known, also when that was being looked up", async () => {
    const { companion, check, hold } = setUp();
    await check();
    const letGo = hold("runsTasks");
    const asked = companion.runsTasks();
    await check({ answer: "late" });
    letGo();
    expect(await asked).toBe(false);
    expect(await companion.runsTasks()).toBe(false);
    await check({ answer: "good" });
    expect(await companion.runsTasks()).toBe(true);
  });

  test("the level check does not go by the mode from before", async () => {
    const { companion, check } = setUp();
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    await createMahoragaExtension({
      stopped: { found: () => undefined, working: () => undefined },
      settings: () => ({ defaultLevel: "act", shellFirst: true }),
      ownFolders: { app: "/own/app", agent: "/own/agent" },
      screen: companion,
    })({
      on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) =>
        void handlers.set(event, handler),
      registerTool: () => undefined,
      getAllTools: () => [],
    } as unknown as ExtensionAPI);
    const ctx = { cwd: "/project", hasUI: false };
    const tool = (name: string) => `mcp__freefall__freefall_${name}`;
    const click = (toolCallId: string) =>
      handlers.get("tool_call")?.(
        { toolCallId, toolName: tool("act"), input: { lines: ["click 10 10"] } },
        ctx,
      );
    const look = async (toolCallId: string) => {
      const event = { toolCallId, toolName: tool("observe"), input: {} };
      await handlers.get("tool_call")?.(event, ctx);
      const content = [{ type: "text", text: JSON.stringify({ mode: "background" }) }];
      handlers.get("tool_result")?.({ ...event, content, isError: false }, ctx);
    };
    await check();
    await look("look-1");
    expect(await click("click-1")).toBeUndefined();
    const needsDrive = { block: true, reason: levelTooLowReason("screen", "drive", "act") };
    await check({ answer: "late" });
    expect(await click("click-2")).toEqual(needsDrive);
    await check({ answer: "good" });
    expect(await click("click-3")).toEqual(needsDrive);
    await look("look-2");
    expect(await click("click-4")).toBeUndefined();
  });
});
