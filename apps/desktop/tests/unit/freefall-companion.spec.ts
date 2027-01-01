import { mock } from "node:test";
import { expect, test } from "@playwright/test";
import { FreefallCompanion, type FreefallState } from "../../electron/freefall/companion";
import type { BrainReply, FreefallHost, FreefallReadiness } from "../../electron/freefall/host";
import { createScreenSetup, createScreenSetupAtRest } from "../../electron/freefall/setup";
import { StoppedScreen } from "../../electron/mahoraga/stopped-screen";

const APP = "/Applications/Freefall.app";
const READY: FreefallState = {
  status: "ready",
  mcp: {
    command: `${APP}/Contents/Resources/brain/python/bin/python3`,
    args: ["-m", "freefall", "mcp"],
  },
  port: 8765,
};

function setUp() {
  const mac = {
    app: APP as string | undefined,
    running: false,
    readiness: { screenRecording: true, accessibility: true, microphone: false } as
      FreefallReadiness | undefined,
    tasks: { kind: "no-brain" } as BrainReply,
    observe: { kind: "error", message: "held" } as BrainReply,
    launches: 0,
    probes: [] as number[],
    launchError: undefined as Error | undefined,
    saveError: undefined as Error | undefined,
    quitError: undefined as Error | undefined,
    choicesMade: true,
    did: [] as string[],
    observed: 0,
    runsTasks: true,
    now: 0,
  };
  const held = new Map<string, Promise<void>>();
  /** Holds back the next answer to one question, already given, until it is let go. */
  const hold = (
    question: "tasks" | "observe" | "isRunning" | "made" | "quit" | "launch" | "runsTasks",
  ) => {
    let letGo!: (failure?: Error) => void;
    held.set(
      question,
      new Promise<void>((resolve, reject) => {
        letGo = (failure) => (failure ? reject(failure) : resolve());
      }),
    );
    return letGo;
  };
  const answer = async <T>(question: string, value: T): Promise<T> => {
    const wait = held.get(question);
    held.delete(question);
    await wait;
    return value;
  };
  const host: FreefallHost = {
    findApp: () => mac.app,
    version: () => "0.3.2",
    readReadiness: () => mac.readiness,
    isRunning: () => answer("isRunning", mac.running),
    launch: () => {
      mac.launches += 1;
      mac.did.push("open");
      return mac.launchError ? Promise.reject(mac.launchError) : answer("launch", undefined);
    },
    quit: () => {
      mac.did.push("quit");
      if (mac.quitError) return Promise.reject(mac.quitError);
      mac.running = false;
      return answer("quit", undefined);
    },
    choices: {
      made: () => answer("made", mac.choicesMade),
      save: (mode) => {
        if (mac.saveError) return Promise.reject(mac.saveError);
        mac.choicesMade = true;
        mac.did.push(`save ${mode}`);
        return Promise.resolve();
      },
      runsTasks: () => {
        mac.did.push("ask for a model");
        return answer("runsTasks", mac.runsTasks);
      },
    },
    ask: (request) => {
      if (request === "observe") mac.observed += 1;
      else mac.probes.push(mac.now);
      const reply = mac[request];
      // A look that works brings a new picture.
      if (request === "observe" && reply.kind === "value")
        Object.assign(reply, { picture: mac.observed });
      return answer(request, reply);
    },
    now: () => mac.now,
  };
  const companion = new FreefallCompanion(host);
  const seen: FreefallState[] = [];
  companion.subscribe((state) => seen.push(state));
  return { mac, companion, seen, hold, host };
}

test("without Freefall on the Mac it says so and launches nothing", async () => {
  const { mac, companion } = setUp();
  mac.app = undefined;
  await companion.check();
  expect(companion.state()).toEqual({ status: "not-installed" });
  expect(mac.launches).toBe(0);
});

test("it opens Freefall once, then reports ready with the MCP command", async () => {
  const { mac, companion, seen } = setUp();
  await companion.check();
  await companion.check();
  expect(companion.state()).toEqual({ status: "starting" });
  expect(mac.launches).toBe(1);
  mac.running = true;
  mac.tasks = { kind: "value", port: 8765 };
  await companion.check();
  await companion.check();
  expect(companion.state()).toEqual(READY);
  expect(seen).toEqual([{ status: "starting" }, READY]);
  expect(mac.observed).toBe(0);
});

test("a replaced controller cannot trigger a first launch now or on a later check", async () => {
  const { mac, companion } = setUp();
  mac.tasks = { kind: "replaced" };
  await companion.check();
  expect(companion.state()).toEqual({ status: "stopped" });
  mac.tasks = { kind: "no-brain" };
  await companion.check();
  mac.now += 60_000;
  await companion.check();
  expect(companion.state()).toEqual({ status: "stopped" });
  expect(mac.observed).toBe(0);
  expect(mac.launches).toBe(0);
  mac.tasks = { kind: "value", port: 8765 };
  await companion.check();
  expect(companion.state()).toEqual(READY);
  expect(mac.did).toEqual([]);
});

for (const probe of ["tasks", "permission", "mode"]) {
  test(`replacement during a ${probe} check drops Drive and shows the current missing permission`, async () => {
    const { mac, companion, hold } = setUp();
    mac.tasks = { kind: "value", port: 8765 };
    mac.observe = { kind: "value", port: 8765, mode: "drive" };
    await companion.check();
    await companion.refreshMode();
    expect(companion.mode()).toBe("drive");
    mac.now += 20_000;
    if (probe === "permission")
      mac.readiness = { screenRecording: false, accessibility: true, microphone: false };
    const op = probe === "tasks" ? "tasks" : "observe";
    mac[op] = { kind: "replaced" };
    const release = hold(op);
    const pending = probe === "mode" ? companion.refreshMode() : companion.check();
    await settle();
    mac.readiness = { screenRecording: true, accessibility: false, microphone: false };
    release();
    await pending;
    expect(companion.state()).toEqual({ status: "needs-permission", missing: ["accessibility"] });
    expect(companion.mode()).toBeUndefined();
    expect(mac.observed).toBe(probe === "tasks" ? 1 : 2);
    expect(mac.did).toEqual([]);
    mac.tasks = { kind: "value", port: 8765 };
    mac.observe = { kind: "value", port: 8765, mode: "background" };
    await companion.check();
    await companion.check();
    await companion.refreshMode();
    expect(companion.state()).toEqual(READY);
    expect(companion.mode()).toBe("background");
  });
}

for (const phase of ["tasks", "observe"] as const) {
  test(`late ${phase} replacement drops only mode evidence from before its check`, async () => {
    for (const look of ["throttled", "busy", "fresh", "fresh drive", "delayed"]) {
      const { mac, companion, hold } = await driving();
      if (phase === "observe")
        mac.readiness = { screenRecording: true, accessibility: false, microphone: false };
      mac[phase] = { kind: "replaced" };
      const release = hold(phase);
      const old = companion.check();
      await settle();
      if (phase === "observe") expect(mac.observed).toBe(2);

      mac.tasks = { kind: "value", port: 8765 };
      mac.readiness = { screenRecording: true, accessibility: true, microphone: false };
      await companion.check();
      expect(companion.state()).toEqual(READY);
      const mode = look === "fresh drive" ? "drive" : "guide";
      mac.observe = { kind: "value", port: 8765, mode };
      let finish: (() => void) | undefined;
      let pending: Promise<void> | undefined;
      if (look === "busy") {
        mac.now += 15_000;
        mac.observe = { kind: "error", message: "busy" };
        await companion.refreshMode();
        expect(companion.mode()).toBe("drive");
      } else if (look === "delayed") {
        mac.now += 15_000;
        finish = hold("observe");
        pending = companion.refreshMode();
      } else if (look !== "throttled") {
        await companion.refreshMode({ force: true });
      }
      release();
      await old;
      expect(companion.state()).toEqual(READY);
      if (look === "fresh" || look === "fresh drive") {
        expect(companion.mode()).toBe(mode);
      } else {
        expect.soft(companion.mode(), look).toBeUndefined();
        if (finish) {
          const count = mac.observed;
          mac.observe = { kind: "error", message: "busy" };
          await companion.refreshMode();
          expect.soft(mac.observed).toBe(count);
          finish();
          await pending;
          mac.now += 14_999;
          await companion.refreshMode();
          expect.soft(mac.observed).toBe(count);
        } else {
          mac.observe = { kind: "value", port: 8765, mode };
          await companion.refreshMode();
        }
        expect.soft(companion.mode(), look).toBe("guide");
      }
      expect(mac.did).toEqual([]);
    }
  });
}

test("a newer forced look may supersede a pending one and a failed replacement look can retry", async () => {
  for (const result of ["success", "error", "rejected"]) {
    const { mac, companion, hold } = await driving();
    mac.tasks = { kind: "replaced" };
    const finishCheck = hold("tasks");
    const old = companion.check();
    mac.tasks = { kind: "value", port: 8765 };
    await companion.check();
    mac.now += 15_000;
    const finishPending = hold("observe");
    const pending = companion.refreshMode();
    mac.observe =
      result === "error"
        ? { kind: "error", message: "busy" }
        : { kind: "value", port: 8765, mode: "guide" };
    const finishForced = hold("observe");
    const forced = companion.refreshMode({ force: true });
    const count = mac.observed;
    expect(count).toBe(3);
    finishCheck();
    await old;
    finishPending();
    await pending;
    await companion.refreshMode();
    expect(mac.observed).toBe(count);
    expect(companion.mode()).toBeUndefined();
    if (result === "rejected") {
      finishForced(new Error("disconnected"));
      await expect(forced).rejects.toThrow("disconnected");
    } else {
      finishForced();
      await forced;
    }
    mac.observe = { kind: "value", port: 8765, mode: "background" };
    await companion.refreshMode();
    expect.soft(companion.mode()).toBe(result === "success" ? "guide" : "background");
    expect.soft(mac.observed).toBe(result === "success" ? count : count + 1);
  }
});

test("a mode read during the old check still belongs to the replaced controller", async () => {
  for (const phase of ["tasks", "observe"] as const) {
    for (const after of ["none", "error", "reopen"]) {
      const { mac, companion, hold } = await driving();
      if (phase === "observe")
        mac.readiness = { screenRecording: true, accessibility: false, microphone: false };
      mac[phase] = { kind: "replaced" };
      const release = hold(phase);
      const old = companion.check();
      await settle();
      mac.observe = { kind: "value", port: 8765, mode: "drive" };
      await companion.refreshMode({ force: true });
      expect(companion.mode()).toBe("drive");

      mac.tasks = { kind: "value", port: 8765 };
      mac.readiness = { screenRecording: true, accessibility: true, microphone: false };
      if (after === "reopen") await companion.open();
      await companion.check();
      if (after === "error") {
        mac.now += 15_000;
        mac.observe = { kind: "error", message: "busy" };
        await companion.refreshMode();
      }
      mac.observe = { kind: "value", port: 8765, mode: "guide" };
      if (after === "reopen") {
        await companion.refreshMode();
        await companion.check();
      }
      release();
      await old;
      expect(companion.state()).toEqual(READY);
      expect.soft(companion.mode()).toBe(after === "reopen" ? "guide" : undefined);
      await companion.refreshMode();
      expect.soft(companion.mode()).toBe("guide");
    }
  }
});

test("a late successful mode answer cannot survive evidence of a replacement during a check", async () => {
  const { mac, companion, hold } = await driving();
  mac.now += 15_000;
  const finishLook = hold("observe");
  const pending = companion.refreshMode();
  mac.tasks = { kind: "replaced" };
  const finishCheck = hold("tasks");
  const check = companion.check();
  mac.tasks = { kind: "value", port: 8765 };
  await companion.check();
  finishCheck();
  await check;
  finishLook();
  await pending;
  expect(companion.state()).toEqual(READY);
  expect(companion.mode()).toBeUndefined();
});

test("a stale mode replacement preserves a new answer but not a preexisting one after an error", async () => {
  for (const next of ["error", "fresh", "reopen"]) {
    const { mac, companion, hold } = await driving();
    mac.now += 15_000;
    mac.observe = { kind: "replaced" };
    const release = hold("observe");
    const old = companion.refreshMode();
    if (next === "reopen") {
      await companion.open();
      await companion.check();
    }
    mac.now += 15_000;
    mac.observe =
      next === "error"
        ? { kind: "error", message: "busy" }
        : { kind: "value", port: 8765, mode: "guide" };
    await companion.refreshMode();
    release();
    await old;
    expect(companion.state()).toEqual(READY);
    expect(companion.mode()).toBe(next === "error" ? undefined : "guide");
  }
});

for (const source of ["mode", "tasks"] as const) {
  for (const result of ["replaced", "error", "abort"] as const) {
    test(`late ${source} ${result} rechecks the listener behind the most recent Ready`, async () => {
      for (const gone of [false, true]) {
        const { host, mac, companion, hold, seen } = await driving();
        const retired = new Set<BrainReply>();
        host.replacedSince = (reply) => retired.has(reply);
        const first = mac.tasks;
        const op = source === "mode" ? "observe" : "tasks";
        mac[op] = result === "replaced" ? { kind: "replaced" } : { kind: "error", message: "busy" };
        const release = hold(op);
        mac.now += 15_000;
        const old = source === "mode" ? companion.refreshMode() : companion.check();
        if (!gone) retired.add(first);
        mac.tasks = { kind: "value", port: 8765 };
        await companion.check();
        expect(seen).toEqual([READY]);
        if (gone) retired.add(mac.tasks);
        else {
          mac.observe = { kind: "value", port: 8765, mode: "guide" };
          await companion.refreshMode({ force: true });
        }
        if (result === "abort") {
          release(new Error("aborted"));
          await expect(old).rejects.toThrow("aborted");
        } else {
          release();
          await old;
        }
        expect(seen).toEqual(gone ? [READY, { status: "stopped" }] : [READY]);
        expect(companion.mode()).toBe(gone ? undefined : "guide");
        expect(mac.did).toEqual([]);
      }
    });
  }
}

test("only a proven replacement resets the same-port connection and both caches", async () => {
  const { host, mac, companion, seen } = await ready();
  const initial = companion.state();
  const retired = new Set<BrainReply>();
  host.replacedSince = (reply) => retired.has(reply);
  await companion.refreshMode(); // The failed look still owns the normal 15-second interval.
  expect(await companion.runsTasks()).toBe(true);
  mac.runsTasks = false;
  mac.observe = { kind: "value", port: 8765, mode: "guide" };
  mac.tasks = { kind: "value", port: 8765 };
  await companion.check();
  expect(companion.state()).toBe(initial);
  await companion.refreshMode();
  expect(mac.observed).toBe(1);
  expect(await companion.runsTasks()).toBe(true);

  retired.add(mac.tasks);
  mac.tasks = { kind: "value", port: 8765 };
  await companion.check();
  expect.soft(companion.state()).not.toBe(initial);
  expect(companion.state()).toEqual(READY);
  expect(seen).toEqual([READY]);
  await companion.refreshMode();
  expect.soft(companion.mode()).toBe("guide");
  expect(await companion.runsTasks()).toBe(false);
});

for (const timing of ["cached", "pending"]) {
  test(`a ${timing} model lookup cannot offer whole tasks after the listener changes`, async () => {
    const { host, mac, companion, hold } = await ready();
    if (timing === "cached") expect(await companion.runsTasks()).toBe(true);
    const release = timing === "pending" ? hold("runsTasks") : undefined;
    const lookup = companion.runsTasks();
    const previous = mac.tasks;
    host.replacedSince = (reply) => reply === previous;
    release?.();
    expect(await lookup).toBe(false);
    expect(await companion.runsTasks()).toBe(false);
    expect(mac.did).toEqual(["ask for a model"]);
    mac.tasks = { kind: "value", port: 8765 };
    await companion.check();
    expect(await companion.runsTasks()).toBe(true);
    expect(mac.did).toEqual(["ask for a model", "ask for a model"]);
  });
}

test("a pending model lookup cannot offer whole tasks for a replacement", async () => {
  const { mac, companion, host, hold } = await ready();
  const release = hold("runsTasks");
  const old = companion.runsTasks();
  const previous = mac.tasks;
  host.replacedSince = (reply) => reply === previous;
  mac.tasks = { kind: "value", port: 8765 };
  mac.runsTasks = false;
  await companion.check();
  expect(await companion.runsTasks()).toBe(false);
  release();
  expect(await old).toBe(false);
});

test("a pending Reopen click cannot apply the replacement's mode to a new connection", async () => {
  const { host, mac, companion, hold } = await ready();
  const stopped = new StoppedScreen(companion, () => undefined);
  stopped.found("step");
  const release = hold("observe");
  const click = stopped.reopen();
  const previous = mac.tasks;
  host.replacedSince = (reply) => reply === previous;
  mac.tasks = { kind: "value", port: 8765 };
  await companion.check();
  mac.observe = { kind: "value", port: 8765, mode: "drive" };
  await companion.refreshMode({ force: true });
  mac.saveError = new Error("unexpected mode change");
  release();
  expect(await click).toBe(false);
  expect(companion.mode()).toBe("drive");
  expect(mac.did).toEqual([]);
});

for (const missing of [false, true]) {
  test(`Setup reads one snapshot when the listener disappears with missing permission ${missing}`, async () => {
    const { host, mac, companion } = await driving();
    const setup = createScreenSetup({
      companion,
      offered: true,
      installer: { percent: () => undefined, install: async () => {} },
      openUrl: async () => {},
    });
    mac.readiness = { screenRecording: true, accessibility: !missing, microphone: false };
    host.replacedSince = (reply) => reply === mac.tasks;
    const snapshot = setup.read();
    expect(companion.state().status).toBe(missing ? "needs-permission" : "stopped");
    expect(snapshot?.status).toBe(companion.state().status);
    expect(snapshot?.allowed).toEqual(companion.allowed());
    expect(snapshot?.mode).toBeUndefined();
    expect(mac.observed).toBe(1);
    expect(mac.did).toEqual([]);
  });
}

test("a retired permission frame invalidates Ready before another observation, even while throttled", async () => {
  const { mac, companion, host } = await driving();
  mac.readiness = { screenRecording: true, accessibility: false, microphone: false };
  const frame: BrainReply = { kind: "value", port: 8765 };
  mac.observe = frame;
  await companion.check();
  await companion.check();
  expect(companion.state()).toEqual(READY);
  host.replacedSince = (reply) => reply === frame;
  await companion.refreshMode();
  // The picture had shown what is written to be wrong, so that says nothing about the next one.
  expect(companion.state()).toEqual({ status: "stopped" });
  expect(companion.mode()).toBeUndefined();
  expect(mac.observed).toBe(3);
  expect(mac.did).toEqual([]);
});

test("late mode turnover cannot retire a newer same-port Ready", async () => {
  const { mac, companion, hold } = await driving();
  mac.now += 15_000;
  mac.observe = { kind: "replaced" };
  const release = hold("observe");
  const old = companion.refreshMode();
  await companion.check();
  release();
  await old;
  expect(companion.mode()).toBeUndefined();
  expect(companion.state()).toEqual(READY);
  mac.observe = { kind: "value", port: 8765, mode: "guide" };
  await companion.refreshMode();
  expect(companion.mode()).toBe("guide");
  expect(mac.did).toEqual([]);
});

for (const source of ["tasks", "mode"]) {
  for (const timing of ["completed", "pending"]) {
    test(`late ${source} turnover preserves a ${timing} mode through a second Ready check`, async () => {
      const { mac, companion, hold } = await driving();
      const op = source === "tasks" ? "tasks" : "observe";
      mac[op] = { kind: "replaced" };
      const release = hold(op);
      const old = source === "mode" ? companion.refreshMode({ force: true }) : companion.check();
      await settle();
      mac.tasks = { kind: "value", port: 8765 };
      await companion.check();
      mac.observe = { kind: "value", port: 8765, mode: "guide" };
      const resume = timing === "pending" ? hold("observe") : undefined;
      const fresh = companion.refreshMode({ force: true });
      if (!resume) await fresh;
      await companion.check();
      release();
      await old;
      expect(companion.state()).toEqual(READY);
      resume?.();
      await fresh;
      expect(companion.mode()).toBe("guide");
      expect(mac.did).toEqual([]);
    });
  }
}

test("retiring the Ready listener invalidates a check already waiting on its replacement", async () => {
  const { mac, host, companion, hold, seen } = await driving();
  const original = mac.tasks;
  // A new listener can answer on the same port before the old Ready is retired.
  // Its delayed answer is valid in isolation, but the check predates retirement.
  mac.tasks = { kind: "value", port: 8765 };
  const release = hold("tasks");
  const pending = companion.check();
  host.replacedSince = (reply) => reply === original;
  await companion.refreshMode();
  expect(mac.observed).toBe(1);
  expect(companion.state()).toEqual({ status: "stopped" });
  expect(companion.mode()).toBeUndefined();

  release();
  await pending;
  expect(seen).toEqual([READY, { status: "stopped" }]);
  expect(companion.state()).toEqual({ status: "stopped" });
  expect(companion.mode()).toBeUndefined();

  mac.tasks = { kind: "value", port: 8765 };
  mac.observe = { kind: "value", port: 8765, mode: "guide" };
  await companion.check();
  await companion.refreshMode();
  expect(companion.state()).toEqual(READY);
  expect(companion.mode()).toBe("guide");
  expect(mac.did).toEqual([]);
});

test("a mode probe that detects replacement retires overlapping readiness checks", async () => {
  const { mac, companion, hold } = await driving();
  const release = hold("tasks");
  const pending = companion.check();
  mac.observe = { kind: "replaced" };
  await companion.refreshMode({ force: true });
  expect(companion.state()).toEqual({ status: "stopped" });
  release();
  await pending;
  expect(companion.state()).toEqual({ status: "stopped" });
  expect(companion.mode()).toBeUndefined();
  await companion.check();
  expect(companion.state()).toEqual(READY);
  expect(mac.did).toEqual([]);
});

test("a replaced picture from before a manual reopen cannot mark the new app as seen", async () => {
  const { mac, companion, hold } = await ready();
  mac.readiness = { screenRecording: false, accessibility: false, microphone: false };
  mac.observe = { kind: "replaced" };
  const release = hold("observe");
  const pending = companion.check();
  await settle();
  expect(mac.observed).toBe(1);
  mac.running = false;
  mac.tasks = { kind: "no-brain" };
  await companion.open();
  release();
  await pending;
  await companion.check();
  expect(companion.state()).toEqual({ status: "starting" });
  expect(mac.did).toEqual(["open"]);
});

test("a Freefall that is already open is not opened again", async () => {
  const { mac, companion } = setUp();
  mac.running = true;
  mac.tasks = { kind: "value", port: 8765 };
  await companion.check();
  expect(companion.state()).toEqual(READY);
  expect(mac.launches).toBe(0);
});

test("missing permissions are named, even before Freefall connects", async () => {
  const { mac, companion } = setUp();
  mac.running = true;
  mac.readiness = { screenRecording: false, accessibility: false, microphone: false };
  await companion.check();
  expect(companion.state()).toEqual({
    status: "needs-permission",
    missing: ["screen-recording", "accessibility"],
  });
  mac.tasks = { kind: "value", port: 8765 };
  mac.readiness = { screenRecording: true, accessibility: false, microphone: false };
  await companion.check();
  expect(companion.state()).toEqual({ status: "needs-permission", missing: ["accessibility"] });
});

test("a grant counts as soon as a new screen frame proves it, though Freefall's file is old", async () => {
  const { mac, companion } = setUp();
  mac.running = true;
  mac.tasks = { kind: "value", port: 8765 };
  mac.readiness = { screenRecording: true, accessibility: false, microphone: false };
  mac.observe = { kind: "value", port: 8765 };
  await companion.check();
  // The first can be from before the file was written. The next one shows that it is new.
  expect(companion.state()).toEqual({ status: "needs-permission", missing: ["accessibility"] });
  await companion.check();
  expect(companion.state()).toEqual(READY);
});

for (const reply of [
  { kind: "value", port: 8766 },
  { kind: "no-brain" },
  { kind: "offline" },
  { kind: "error", message: "timeout" },
] as const) {
  test(`a look answered with ${reply.kind === "value" ? "a different port" : reply.kind} proves no missing permissions`, async () => {
    const { mac, companion } = await ready();
    mac.readiness = { screenRecording: false, accessibility: false, microphone: false };
    mac.observe = reply;
    await companion.check();
    expect(companion.state()).toEqual({
      status: "needs-permission",
      missing: ["screen-recording", "accessibility"],
    });
    expect(companion.allowed()).toEqual({
      "screen-recording": false,
      accessibility: false,
      microphone: false,
    });
    expect(mac.observed).toBe(1);
    expect(mac.did).toEqual([]);
    mac.observe = { kind: "value", port: 8765 };
    await companion.check();
    await companion.check();
    expect(companion.state()).toEqual(READY);
  });
}

test("Freefall closed by the user stays closed", async () => {
  const { mac, companion } = setUp();
  mac.running = true;
  mac.tasks = { kind: "value", port: 8765 };
  await companion.check();
  mac.running = false;
  mac.tasks = { kind: "no-brain" };
  await companion.check();
  mac.now += 60_000;
  await companion.check();
  expect(companion.state()).toEqual({ status: "stopped" });
  expect(mac.launches).toBe(0);
});

test("a Freefall that never opens, or cannot be opened, is a failure", async () => {
  const slow = setUp();
  await slow.companion.check();
  slow.mac.now += 60_000;
  await slow.companion.check();
  expect(slow.companion.state()).toMatchObject({ status: "failed" });

  const broken = setUp();
  broken.mac.launchError = new Error("not allowed");
  await broken.companion.check();
  expect(broken.companion.state()).toEqual({
    status: "failed",
    message: "Freefall could not be opened: not allowed",
  });
});

test("a Freefall that is open but not set up fails after a wait, and recovers", async () => {
  const { mac, companion } = setUp();
  mac.running = true;
  mac.tasks = { kind: "offline" };
  await companion.check();
  expect(companion.state()).toEqual({ status: "starting" });
  mac.now += 60_000;
  await companion.check();
  expect(companion.state()).toMatchObject({ status: "failed" });
  mac.tasks = { kind: "value", port: 8765 };
  await companion.check();
  expect(companion.state()).toEqual(READY);
});

test("a refused request is put right by the next check that is answered, even after a failure", async () => {
  const { mac, companion } = setUp();
  mac.running = true;
  mac.tasks = { kind: "value", port: 8765 };
  await companion.check();
  mac.tasks = { kind: "error", message: "unauthorized" };
  await companion.check();
  expect(companion.state()).toEqual({ status: "starting" });
  mac.tasks = { kind: "value", port: 8765 };
  await companion.check();
  expect(companion.state()).toEqual(READY);

  mac.tasks = { kind: "error", message: "unauthorized" };
  await companion.check();
  mac.now += 60_000;
  await companion.check();
  expect(companion.state()).toMatchObject({ status: "failed" });
  mac.tasks = { kind: "value", port: 8765 };
  await companion.check();
  expect(companion.state()).toEqual(READY);
});

test("a listener that left hears nothing more", async () => {
  const { companion } = setUp();
  const seen: FreefallState[] = [];
  companion.subscribe((state) => seen.push(state))();
  await companion.check();
  expect(seen).toEqual([]);
});

test("opening Freefall again after it was closed starts it once more", async () => {
  const { mac, companion } = setUp();
  mac.running = true;
  mac.tasks = { kind: "value", port: 8765 };
  await companion.check();
  mac.running = false;
  mac.tasks = { kind: "no-brain" };
  await companion.check();
  await companion.open();
  await companion.check();
  expect(mac.launches).toBe(1);
  expect(companion.state()).toEqual({ status: "starting" });
});

test("ready ticks the permissions it proves, and the microphone only when allowed", async () => {
  const { mac, companion } = setUp();
  mac.readiness = { screenRecording: false, accessibility: false, microphone: false };
  expect(companion.allowed()).toEqual({
    "screen-recording": false,
    accessibility: false,
    microphone: false,
  });
  mac.tasks = { kind: "value", port: 8765 };
  mac.observe = { kind: "value", port: 8765 };
  await companion.check();
  await companion.check();
  expect(companion.allowed()).toEqual({
    "screen-recording": true,
    accessibility: true,
    microphone: false,
  });
});

test("the mode is looked up only when asked, and the last one Freefall gave is kept", async () => {
  const { mac, companion } = setUp();
  mac.tasks = { kind: "value", port: 8765 };
  mac.observe = { kind: "value", port: 8765, mode: "dry-run" };
  await companion.refreshMode();
  expect(mac.observed).toBe(0);
  await companion.check();
  await companion.check();
  expect(mac.observed).toBe(0);
  expect(companion.mode()).toBeUndefined();

  await companion.refreshMode();
  expect(companion.mode()).toBe("dry-run");
  mac.observe = { kind: "error", message: "busy" };
  mac.now += 60_000;
  await companion.refreshMode();
  expect(companion.mode()).toBe("dry-run");

  for (const mode of ["background", "drive"]) {
    mac.observe = { kind: "value", port: 8765, mode };
    mac.now += 60_000;
    await companion.refreshMode();
    expect(companion.mode()).toBe(mode);
  }
});

const REFUSED: BrainReply = { kind: "error", message: "busy" };
const MODELESS: BrainReply = { kind: "value", port: 8765 };
for (const [name, first, second] of [
  ["two refused looks", REFUSED, REFUSED],
  ["two looks without a mode", MODELESS, MODELESS],
  ["a refused look and one without a mode", REFUSED, MODELESS],
  ["a look without a mode and a refused one", MODELESS, REFUSED],
] as const) {
  test(`after ${name} the old mode is unknown, at no more pictures, until the next one`, async () => {
    const { mac, companion } = await driving();
    const look = async (after: number) => {
      mac.now += after;
      await companion.refreshMode();
      return { mode: companion.mode(), pictures: mac.observed };
    };
    mac.observe = first;
    expect(await look(15_000)).toEqual({ mode: "drive", pictures: 2 });
    mac.observe = second;
    expect(await look(14_999)).toEqual({ mode: "drive", pictures: 2 });
    expect(await look(1)).toEqual({ mode: undefined, pictures: 3 });
    expect(await look(1)).toEqual({ mode: undefined, pictures: 3 });
    expect(await look(14_998)).toEqual({ mode: undefined, pictures: 3 });
    expect(await look(1)).toEqual({ mode: undefined, pictures: 4 });
    mac.observe = { kind: "value", port: 8765, mode: "background" };
    expect(await look(14_999)).toEqual({ mode: undefined, pictures: 4 });
    expect(await look(1)).toEqual({ mode: "background", pictures: 5 });
    expect(companion.state()).toEqual(READY);
    expect(mac.did).toEqual([]);
  });
}

test("missed looks count only in a row, and only since the last mode", async () => {
  const { mac, companion } = await driving();
  for (const mode of ["drive", "guide", "drive"]) {
    for (const reply of [REFUSED, { kind: "value", port: 8765, mode }] as const) {
      const before = companion.mode();
      mac.observe = reply;
      mac.now += 15_000;
      await companion.refreshMode();
      expect(companion.mode()).toBe(reply === REFUSED ? before : mode);
    }
  }
  // A forced look is for acting on the answer, so there the first miss is enough.
  mac.observe = REFUSED;
  await companion.refreshMode({ force: true });
  expect(companion.mode()).toBeUndefined();
});

test("asking for the mode often takes few pictures", async () => {
  const { mac, companion } = setUp();
  mac.tasks = { kind: "value", port: 8765 };
  mac.observe = { kind: "value", port: 8765, mode: "background" };
  await companion.check();
  await Promise.all([companion.refreshMode(), companion.refreshMode()]);
  mac.now += 1_000;
  await companion.refreshMode();
  expect(mac.observed).toBe(1);
  mac.now += 13_999;
  await companion.refreshMode();
  expect(mac.observed).toBe(1);
  await companion.refreshMode({ force: true });
  expect(mac.observed).toBe(2);
  mac.now += 14_999;
  await companion.refreshMode();
  expect(mac.observed).toBe(2);
  mac.now += 1;
  await companion.refreshMode();
  expect(mac.observed).toBe(3);
});

test("the mode of a Freefall that is not ready is not asked for, even when forced", async () => {
  const { mac, companion } = setUp();
  await companion.refreshMode({ force: true });
  expect(mac.observed).toBe(0);
});

test("a Freefall that was closed has no mode, and is asked again once it is back", async () => {
  const { mac, companion } = setUp();
  mac.tasks = { kind: "value", port: 8765 };
  mac.observe = { kind: "value", port: 8765, mode: "drive" };
  await companion.check();
  await companion.refreshMode();
  mac.tasks = { kind: "no-brain" };
  await companion.check();
  expect(companion.mode()).toBeUndefined();

  mac.tasks = { kind: "value", port: 8765 };
  await companion.check();
  expect(companion.mode()).toBeUndefined();
  await companion.refreshMode();
  expect(companion.mode()).toBe("drive");
});

test("a Freefall that was never set up stays closed until a mode is picked", async () => {
  const { mac, companion } = setUp();
  mac.choicesMade = false;
  await companion.check();
  mac.now += 60_000;
  await companion.check();
  expect(companion.state()).toEqual({ status: "stopped" });
  expect(companion.needsChoice()).toBe(true);
  expect(mac.did).toEqual([]);

  await companion.use("drive");
  expect(mac.did).toEqual(["save drive", "open"]);
  expect(companion.needsChoice()).toBe(false);
  await companion.check();
  expect(companion.state()).toEqual({ status: "starting" });
  expect(mac.launches).toBe(1);
});

test("an open Freefall is closed before its mode is saved, then opened again", async () => {
  const { mac, companion } = setUp();
  mac.running = true;
  mac.tasks = { kind: "value", port: 8765 };
  await companion.check();
  await companion.use("background");
  expect(mac.did).toEqual(["quit", "save background", "open"]);
});

test("a check while Freefall restarts never reports it as stopped", async () => {
  const { mac, companion, seen, hold } = await ready();
  const old = companion.check();
  const closed = hold("quit");
  const opened = hold("launch");
  const change = companion.use("drive");
  await old;
  mac.tasks = { kind: "no-brain" };
  await expect.poll(() => mac.did).toEqual(["quit"]);
  await companion.check();
  expect(companion.state()).toEqual({ status: "starting" });
  closed();
  await expect.poll(() => mac.did).toEqual(["quit", "save drive", "open"]);
  await companion.check();
  opened();
  await change;
  await companion.check();
  mac.running = true;
  mac.tasks = { kind: "value", port: 8765 };
  await companion.check();
  expect(seen).toEqual([READY, { status: "starting" }, READY]);
});

test("a Freefall that does not close for a new mode is ready again at the next check", async () => {
  const { mac, companion } = await ready();
  mac.quitError = new Error("Freefall did not close");
  await expect(companion.use("drive")).rejects.toThrow("Freefall did not close");
  expect(mac.did).toEqual(["quit"]);
  await companion.check();
  expect(companion.state()).toEqual(READY);
});

test("whether Freefall has a model for whole tasks is asked only while it is ready", async () => {
  const { mac, companion } = setUp();
  mac.runsTasks = false;
  expect(await companion.runsTasks()).toBe(true);
  expect(mac.did).toEqual([]);
  mac.running = true;
  mac.tasks = { kind: "value", port: 8765 };
  await companion.check();
  expect(await companion.runsTasks()).toBe(false);
});

test("a Freefall that comes back on another port is news", async () => {
  const { mac, companion, seen } = setUp();
  mac.running = true;
  mac.tasks = { kind: "value", port: 8765 };
  await companion.check();
  mac.tasks = { kind: "value", port: 8766 };
  await companion.check();
  await companion.check();
  expect(seen).toEqual([READY, { ...READY, port: 8766 }]);
});

async function failed() {
  const all = setUp();
  all.mac.running = true;
  all.mac.tasks = { kind: "no-brain" };
  await all.companion.check();
  all.mac.now += 60_000;
  await all.companion.check();
  expect(all.companion.state()).toMatchObject({ status: "failed" });
  return all;
}

test("opening a Freefall that did not connect closes it first, and it gets its time again", async () => {
  const { mac, companion } = await failed();
  await companion.open();
  expect(mac.did).toEqual(["quit", "open"]);
  expect(companion.state()).toEqual({ status: "starting" });
  mac.running = true;
  await companion.check();
  expect(companion.state()).toEqual({ status: "starting" });
  mac.tasks = { kind: "value", port: 8766 };
  await companion.check();
  expect(companion.state()).toEqual({ ...READY, port: 8766 });
});

test("a Freefall that does not close is not opened a second time", async () => {
  const { mac, companion } = await failed();
  mac.quitError = new Error("Freefall did not close");
  await expect(companion.open()).rejects.toThrow("Freefall did not close");
  expect(mac.did).toEqual(["quit"]);
  mac.now += 60_000;
  await companion.check();
  await companion.check();
  mac.now += 60_000;
  await companion.check();
  expect(companion.state()).toMatchObject({ status: "failed" });
});

test("a failed Freefall stays failed until the person acts", async () => {
  const { mac, companion } = await failed();
  mac.now += 600_000;
  await companion.check();
  expect(mac.did).toEqual([]);
});

async function ready() {
  const all = setUp();
  all.mac.running = true;
  all.mac.tasks = { kind: "value", port: 8765 };
  await all.companion.check();
  expect(all.companion.state()).toEqual(READY);
  return all;
}

const lookups = (did: readonly string[]) => did.filter((it) => it === "ask for a model").length;

test("whether Freefall runs whole tasks is remembered for 20 seconds", async () => {
  const { mac, companion } = await ready();
  mac.runsTasks = false;
  expect(await Promise.all([companion.runsTasks(), companion.runsTasks()])).toEqual([false, false]);
  mac.runsTasks = true;
  mac.now += 19_999;
  expect(await companion.runsTasks()).toBe(false);
  expect(lookups(mac.did)).toBe(1);
  mac.now += 1;
  expect(await companion.runsTasks()).toBe(true);
  expect(lookups(mac.did)).toBe(2);
});

test("it is looked up again after a new mode, and after Freefall went away and came back", async () => {
  const { mac, companion } = await ready();
  await companion.runsTasks();
  await companion.use("drive");
  mac.running = true;
  await companion.check();
  mac.runsTasks = false;
  expect(await companion.runsTasks()).toBe(false);

  mac.tasks = { kind: "no-brain" };
  await companion.check();
  mac.tasks = { kind: "value", port: 8765 };
  await companion.check();
  mac.runsTasks = true;
  expect(await companion.runsTasks()).toBe(true);
});

/** Lets everything that is not held back run. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

for (const phase of ["tasks", "observe"] as const) {
  test(`a late ${phase} answer cannot replace the controller a newer check found`, async () => {
    const { mac, companion, hold, seen } = setUp();
    mac.readiness = { screenRecording: false, accessibility: false, microphone: false };
    mac.tasks = mac.observe = { kind: "value", port: 8765 };
    const release = hold(phase);
    const old = companion.check();
    await settle();
    mac.tasks = mac.observe = { kind: "value", port: 8766 };
    await companion.check();
    await companion.check();
    const current = { ...READY, port: 8766 };
    expect(companion.state()).toEqual(current);
    release();
    await old;
    expect(seen.at(-1)).toEqual(current);
    expect(seen.map(({ status }) => status)).toEqual(["needs-permission", "ready"]);
    expect(mac.observed).toBe(phase === "tasks" ? 2 : 3);
    expect(mac.did).toEqual([]);
  });
}

test("even an unchanged readiness answer supersedes an older check", async () => {
  const { mac, companion, hold, seen } = await driving();
  mac.tasks = { kind: "value", port: 8766 };
  const release = hold("tasks");
  const old = companion.check();
  mac.tasks = { kind: "value", port: 8765 };
  await companion.check();
  release();
  await old;
  expect(seen).toEqual([READY]);
  expect(companion.mode()).toBe("drive");
});

test("an earlier successful look cannot clear a newer denial", async () => {
  const { mac, companion, hold } = await ready();
  mac.readiness = { screenRecording: true, accessibility: false, microphone: false };
  mac.observe = { kind: "value", port: 8765 };
  const release = hold("observe");
  const old = companion.check();
  await settle();
  mac.observe = { kind: "error", message: "held" };
  await companion.check();
  release();
  await old;
  expect(companion.state()).toEqual({ status: "needs-permission", missing: ["accessibility"] });
});

test("an older settings read cannot undo setup while a new controller proves its permissions", async () => {
  const { mac, companion, hold } = setUp();
  mac.choicesMade = false;
  const releaseSettings = hold("made");
  const old = companion.check();
  await settle();
  mac.readiness = { screenRecording: false, accessibility: false, microphone: false };
  mac.tasks = mac.observe = { kind: "value", port: 8765 };
  const releaseLook = hold("observe");
  const current = companion.check();
  await settle();
  releaseSettings();
  await old;
  releaseLook();
  await current;
  await companion.check();
  expect(companion.state()).toEqual(READY);
  expect(companion.needsChoice()).toBe(false);
  expect(mac.did).toEqual([]);
});

test("a pending frame cannot settle a first choice before validation", async () => {
  const { mac, companion, hold } = setUp();
  mac.choicesMade = false;
  await companion.check();
  expect(companion.needsChoice()).toBe(true);
  mac.tasks = mac.observe = { kind: "value", port: 8765 };
  mac.readiness = { screenRecording: true, accessibility: false, microphone: false };
  const release = hold("observe");
  const pending = companion.check();
  await settle();
  expect(mac.observed).toBe(1);
  expect.soft(companion.needsChoice()).toBe(true);
  release();
  await pending;
  expect(companion.needsChoice()).toBe(false);
  await companion.check();
  expect(companion.state()).toEqual(READY);
});

test("an outdated frame can retire Drive without undoing a newer Ready", async () => {
  const { host, mac, companion, hold } = await driving();
  const frame: BrainReply = { kind: "error", message: "retired" };
  host.replacedSince = (reply) => reply === frame;
  mac.observe = frame;
  mac.readiness = { screenRecording: true, accessibility: false, microphone: false };
  const release = hold("observe");
  const old = companion.check();
  await settle();
  expect(mac.observed).toBe(2);
  mac.readiness = { screenRecording: true, accessibility: true, microphone: false };
  await companion.check();
  expect(companion.mode()).toBe("drive");
  release();
  await old;
  expect(companion.state()).toEqual(READY);
  expect(companion.mode()).toBeUndefined();
});

test("slow checks can make progress while a newer check is pending", async () => {
  const { mac, companion, hold, seen } = setUp();
  mac.running = true;
  const first = hold("tasks");
  const starting = companion.check();
  mac.tasks = { kind: "value", port: 8765 };
  const second = hold("tasks");
  const readySoon = companion.check();
  first();
  await starting;
  expect(companion.state()).toEqual({ status: "starting" });
  second();
  await readySoon;
  expect(seen).toEqual([{ status: "starting" }, READY]);
});

for (const reopen of ["open", "use"] as const) {
  for (const question of ["tasks", "isRunning"] as const) {
    test(`a check held up at "${question}" does not undo ${reopen}`, async () => {
      const { mac, companion, hold } = await ready();
      if (question === "isRunning") mac.tasks = { kind: "no-brain" };
      const letGo = hold(question);
      const old = companion.check();
      await settle();
      await (reopen === "open" ? companion.open() : companion.use("drive"));
      expect(companion.state()).toEqual({ status: "starting" });
      letGo();
      await old;
      expect(companion.state()).toEqual({ status: "starting" });

      // Freefall has not appeared yet, which must not read as closed by the person.
      mac.running = false;
      mac.tasks = { kind: "no-brain" };
      await companion.check();
      expect(companion.state()).toEqual({ status: "starting" });
    });
  }
}

test("a check from before the first mode was picked does not ask for one again", async () => {
  const { mac, companion, hold } = setUp();
  mac.choicesMade = false;
  const letGo = hold("made");
  const old = companion.check();
  await settle();
  await companion.use("drive");
  letGo();
  await old;
  expect(companion.needsChoice()).toBe(false);
  expect(companion.state()).toEqual({ status: "starting" });
});

test("a mode asked for before Freefall was put in another one is not kept", async () => {
  const { mac, companion, hold } = await ready();
  mac.observe = { kind: "value", port: 8765, mode: "background" };
  const letGo = hold("observe");
  const asking = companion.refreshMode();
  await companion.use("drive");
  mac.running = true;
  await companion.check();
  letGo();
  await asking;
  expect(companion.state()).toEqual(READY);
  expect(companion.mode()).toBeUndefined();
});

async function driving() {
  const all = await ready();
  all.mac.observe = { kind: "value", port: 8765, mode: "drive" };
  await all.companion.refreshMode();
  expect(all.companion.mode()).toBe("drive");
  return all;
}

for (const [name, reply] of [
  ["an error", { kind: "error", message: "busy" }],
  ["offline", { kind: "offline" }],
  ["no Freefall", { kind: "no-brain" }],
  ["no mode", { kind: "value", port: 8765 }],
  ["another Freefall's mode", { kind: "value", port: 8766, mode: "drive" }],
] as const satisfies readonly (readonly [string, BrainReply])[]) {
  test(`a forced look answered with ${name} leaves no mode to act on`, async () => {
    const { mac, companion } = await driving();
    mac.observe = reply;
    await companion.refreshMode({ force: true });
    expect(companion.mode()).toBeUndefined();
  });
}

test("a forced look leaves no old mode while it waits", async () => {
  const { mac, companion, hold } = await driving();
  mac.observe = { kind: "value", port: 8765, mode: "background" };
  const letGo = hold("observe");
  const asking = companion.refreshMode({ force: true });
  expect(companion.mode()).toBeUndefined();
  letGo();
  await asking;
  expect(companion.mode()).toBe("background");
});

test("an older answer that comes late does not replace a newer one", async () => {
  const { mac, companion, hold } = await ready();
  mac.observe = { kind: "value", port: 8765, mode: "drive" };
  const letGo = hold("observe");
  const old = companion.refreshMode();
  mac.observe = { kind: "value", port: 8765, mode: "background" };
  await companion.refreshMode({ force: true });
  expect(companion.mode()).toBe("background");
  letGo();
  await old;
  expect(companion.mode()).toBe("background");
});

test("an older answer does not stand in for a forced look that failed", async () => {
  const { mac, companion, hold } = await ready();
  mac.observe = { kind: "value", port: 8765, mode: "drive" };
  const letGo = hold("observe");
  const old = companion.refreshMode();
  mac.observe = { kind: "error", message: "busy" };
  await companion.refreshMode({ force: true });
  letGo();
  await old;
  expect(companion.mode()).toBeUndefined();
});

test("a Freefall on another port has no mode yet, and is asked at once", async () => {
  const { mac, companion } = await driving();
  mac.tasks = { kind: "value", port: 8766 };
  await companion.check();
  expect(companion.mode()).toBeUndefined();
  mac.observe = { kind: "value", port: 8766, mode: "background" };
  await companion.refreshMode();
  expect(companion.mode()).toBe("background");
});

test("an answer from before Freefall went away and came back is dropped", async () => {
  const { mac, companion, hold } = await ready();
  mac.observe = { kind: "value", port: 8765, mode: "drive" };
  const letGo = hold("observe");
  const old = companion.refreshMode();
  mac.running = false;
  mac.tasks = { kind: "no-brain" };
  await companion.check();
  mac.tasks = { kind: "value", port: 8765 };
  await companion.check();
  letGo();
  await old;
  expect(companion.state()).toEqual(READY);
  expect(companion.mode()).toBeUndefined();
  await companion.refreshMode();
  expect(companion.mode()).toBe("drive");
});

test("a look that finds Freefall gone is asked again as soon as it is back", async () => {
  for (const gone of [{ kind: "offline" }, { kind: "no-brain" }] as const) {
    const { mac, companion } = await driving();
    mac.now += 15_000;
    mac.observe = gone;
    await companion.refreshMode();
    expect(companion.mode()).toBeUndefined();
    mac.observe = { kind: "value", port: 8765, mode: "background" };
    await companion.refreshMode();
    expect(companion.mode()).toBe("background");
  }
});

test("there is no mode to act on while Freefall is being put in another one", async () => {
  const { companion, hold } = await driving();
  const letGo = hold("isRunning");
  const change = companion.use("background");
  await companion.refreshMode({ force: true });
  expect(companion.mode()).toBeUndefined();
  letGo();
  await change;
});

/** Advance the host clock and let each check finish before the next timer fires. */
async function watching(
  app: ReturnType<typeof setUp>,
  run: (advance: (ms: number) => Promise<void>) => Promise<void>,
) {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    app.companion.start();
    await settle();
    await run(async (ms) => {
      app.mac.now += ms;
      mock.timers.tick(ms);
      await settle();
    });
  } finally {
    app.companion.stop();
    mock.timers.reset();
  }
}

for (const action of ["launch", "reopen", "switch"] as const) {
  for (const [healthyAt, expectedAt] of [
    [75, 125],
    [725, 1_000],
    [5_225, 6_000],
    [undefined, 40_000],
  ] as const) {
    const when = healthyAt === undefined ? "no listener" : `a listener after ${healthyAt} ms`;
    test(`${action} with ${when} backs off to the idle watch`, async () => {
      const app = action === "launch" ? setUp() : await ready();
      const { mac, companion } = app;
      if (action === "reopen") {
        mac.running = false;
        mac.tasks = { kind: "no-brain" };
      }
      await watching(app, async (advance) => {
        if (action !== "launch") {
          mac.probes.length = 0;
          mac.tasks = { kind: "no-brain" };
          if (action === "reopen") await companion.open();
          else await companion.use("background");
        }
        expect(companion.state().status).toBe("starting");
        while (mac.now < 44_000 && companion.state().status === "starting") {
          if (mac.now + 25 === healthyAt) mac.tasks = { kind: "value", port: 8765 };
          await advance(25);
        }
        const probes = mac.probes.length;
        console.log(
          "Freefall watch",
          JSON.stringify({
            action,
            healthyAt: healthyAt ?? null,
            detectedAt: mac.now,
            latency: healthyAt === undefined ? null : mac.now - healthyAt,
            probes,
          }),
        );
        expect(companion.state().status).toBe(healthyAt === undefined ? "failed" : "ready");
        expect(mac.now).toBe(expectedAt);
        expect(mac.probes).toEqual([
          ...(action === "launch" ? [0] : []),
          ...[125, 250, 500, 1_000].filter((at) => at <= mac.now),
          ...Array.from({ length: Math.floor(mac.now / 2_000) }, (_, i) => (i + 1) * 2_000),
        ]);
        await advance(1_999);
        expect(mac.probes).toHaveLength(probes);
        await advance(1);
        await advance(2_000);
        expect(mac.probes).toHaveLength(probes + 2);
        expect(mac.launches).toBe(1);
        expect(mac.observed).toBe(0);
        expect(companion.mode()).toBeUndefined();
      });
    });
  }
}

for (const action of ["open", "use"]) {
  test(`socket replacement during ${action} keeps the quick startup checks`, async () => {
    const app = await driving();
    const { mac, companion, seen } = app;
    await watching(app, async (advance) => {
      mac.probes.length = 0;
      seen.length = 0;
      if (action === "open") await companion.open();
      else await companion.use("drive");
      mac.tasks = { kind: "replaced" };
      await advance(125);
      expect(companion.state()).toEqual({ status: "starting" });
      expect(companion.mode()).toBeUndefined();
      mac.tasks = { kind: "value", port: 8765 };
      await advance(125);
      expect(mac.probes).toEqual([125, 250]);
      expect(seen).toEqual([{ status: "starting" }, READY]);
      expect(mac.launches).toBe(1);
      expect(companion.mode()).toBeUndefined();
    });
  });
}

test("a retired permission probe does not end Reopen during a brief gap", async () => {
  const app = await driving();
  const { mac, companion, seen } = app;
  await watching(app, async (advance) => {
    seen.length = 0;
    mac.probes.length = 0;
    await companion.use("drive");
    mac.readiness = { screenRecording: false, accessibility: true, microphone: false };
    mac.observe = { kind: "replaced" };
    await advance(125);
    expect(companion.state()).toEqual({ status: "starting" });
    mac.tasks = { kind: "no-brain" };
    mac.running = false;
    await advance(125);
    expect(companion.state()).toEqual({ status: "starting" });
    mac.readiness = { screenRecording: true, accessibility: true, microphone: false };
    mac.tasks = { kind: "value", port: 8765 };
    await advance(250);
    expect(mac.probes).toEqual([125, 250, 500]);
    expect(seen).toEqual([{ status: "starting" }, READY]);
    expect(mac.launches).toBe(1);
    expect(companion.mode()).toBeUndefined();
  });
});

test("Reopen forgets a disconnected process seen before listener turnover", async () => {
  const app = await driving();
  const { mac, companion, seen } = app;
  await watching(app, async (advance) => {
    seen.length = 0;
    mac.probes.length = 0;
    await companion.use("drive");
    mac.running = true;
    mac.tasks = { kind: "no-brain" };
    await advance(125);
    mac.tasks = { kind: "replaced" };
    await advance(125);
    mac.running = false;
    mac.tasks = { kind: "no-brain" };
    await advance(250);
    expect(companion.state()).toEqual({ status: "starting" });
    mac.tasks = { kind: "value", port: 8765 };
    await advance(500);
    expect(mac.probes).toEqual([125, 250, 500, 1000]);
    expect(seen).toEqual([{ status: "starting" }, READY]);
    expect(mac.launches).toBe(1);
    expect(companion.mode()).toBeUndefined();
  });
});

for (const previouslyLaunched of [false, true]) {
  test(`an external process closing after turnover stays stopped ${previouslyLaunched ? "after our launch" : "on first contact"}`, async () => {
    const { mac, companion } = setUp();
    if (previouslyLaunched) {
      await companion.check();
      mac.tasks = { kind: "value", port: 8765 };
      await companion.check();
      expect(companion.state()).toEqual(READY);
      mac.tasks = { kind: "no-brain" };
      await companion.check();
      expect(companion.state()).toEqual({ status: "stopped" });
    }
    mac.running = true;
    await companion.check();
    expect(companion.state()).toEqual({ status: "starting" });
    mac.tasks = { kind: "replaced" };
    await companion.check();
    mac.running = false;
    mac.tasks = { kind: "no-brain" };
    await companion.check();
    expect(companion.state()).toEqual({ status: "stopped" });
    expect(mac.launches).toBe(previouslyLaunched ? 1 : 0);
  });
}

test("turnover cannot extend the startup grace period", async () => {
  const { mac, companion } = await driving();
  await companion.open();
  mac.tasks = { kind: "replaced" };
  mac.now += 39_999;
  await companion.check();
  expect(companion.state().status).toBe("starting");
  mac.now += 1;
  await companion.check();
  expect(companion.state().status).toBe("failed");
  expect(mac.launches).toBe(1);
  expect(companion.mode()).toBeUndefined();
});

test("repeated turnover past the startup deadline keeps Reopen able to quit first", async () => {
  const { mac, companion } = await driving();
  await companion.open();
  mac.tasks = { kind: "replaced" };
  mac.now += 40_000;
  await companion.check();
  const failure = companion.state();
  expect(failure.status).toBe("failed");
  mac.now += 2_000;
  await companion.check();
  expect.soft(companion.state()).toEqual(failure);
  expect(companion.mode()).toBeUndefined();
  expect(mac.did).toEqual(["open"]);
  await companion.open();
  expect(mac.did).toEqual(["open", "quit", "open"]);
  expect(companion.state()).toEqual({ status: "starting" });
});

for (const [next, expected] of Object.entries({
  fresh: READY,
  permission: { status: "needs-permission", missing: ["accessibility"] },
  closed: { status: "stopped" },
})) {
  test(`a ${next} result supersedes the previous failure after listener turnover`, async () => {
    const { mac, companion } = await failed();
    mac.tasks = { kind: "replaced" };
    await companion.check();
    expect.soft(companion.state().status).toBe("failed");
    if (next === "fresh") mac.tasks = { kind: "value", port: 8765 };
    if (next === "permission")
      mac.readiness = { screenRecording: true, accessibility: false, microphone: false };
    if (next === "closed") {
      mac.tasks = { kind: "no-brain" };
      mac.running = false;
    }
    await companion.check();
    expect(companion.state()).toEqual(expected);
    expect(mac.did).toEqual([]);
  });
}

test("a late check cannot revive a stopped watch or launch Freefall", async () => {
  const app = setUp();
  const { mac, companion, hold } = app;
  const release = hold("tasks");
  await watching(app, async (advance) => {
    companion.start();
    companion.stop();
    release();
    await settle();
    await advance(5_000);
    expect(mac.probes).toEqual([0]);
    expect(mac.launches).toBe(0);
    expect(companion.state().status).toBe("stopped");
  });
});

test("a slow watch never overlaps a restart or creates a second polling loop", async () => {
  const app = await driving();
  const { mac, companion, hold } = app;
  const release = hold("tasks");
  await watching(app, async (advance) => {
    const before = mac.probes.length;
    mac.tasks = { kind: "no-brain" };
    const launch = hold("launch");
    const change = companion.use("background");
    await settle();
    await advance(3_000);
    launch();
    await change;
    await advance(3_000);
    expect(mac.probes).toHaveLength(before);
    release();
    await settle();
    expect(companion.state().status).toBe("starting");
    expect(companion.mode()).toBeUndefined();
    mac.tasks = { kind: "value", port: 8766 };
    await advance(125);
    expect(companion.state()).toEqual({ ...READY, port: 8766 });
    expect(companion.mode()).toBeUndefined();
    expect(mac.did).toEqual(["quit", "save background", "open"]);
    await advance(2_000);
    expect(mac.probes).toHaveLength(before + 2);
  });
});

test("an early answer from the wrong listener cannot prove permissions or reopen after quit", async () => {
  const app = setUp();
  const { mac, companion } = app;
  await watching(app, async (advance) => {
    mac.readiness = { screenRecording: true, accessibility: false, microphone: false };
    mac.tasks = { kind: "value", port: 8765 };
    mac.observe = { kind: "value", port: 8766 };
    await advance(125);
    expect(companion.state()).toEqual({ status: "needs-permission", missing: ["accessibility"] });
    await advance(1_999);
    expect(mac.observed).toBe(1);
    mac.tasks = { kind: "no-brain" };
    await advance(1);
    await advance(2_000);
    expect(companion.state()).toEqual({ status: "stopped" });
    expect(mac.launches).toBe(1);
  });
});

test("a failed restart discards the old ready answer and its mode and skips fast probes", async () => {
  const app = await driving();
  const { mac, companion, hold } = app;
  const release = hold("tasks");
  await watching(app, async (advance) => {
    const before = mac.probes.length;
    mac.tasks = { kind: "no-brain" };
    mac.launchError = new Error("not allowed");
    await expect(companion.use("background")).rejects.toThrow("not allowed");
    release();
    await settle();
    await advance(1_999);
    expect(mac.probes).toHaveLength(before);
    expect(companion.state().status).not.toBe("ready");
    expect(companion.mode()).toBeUndefined();
    await advance(1);
    expect(mac.probes).toHaveLength(before + 1);
    expect(mac.launches).toBe(1);
  });
});

test("stop and start during a check never duplicate the watch or accept a stale ready", async () => {
  const app = setUp();
  const { mac, companion, hold, seen } = app;
  mac.tasks = { kind: "value", port: 8765 };
  const release = hold("tasks");
  await watching(app, async (advance) => {
    companion.stop();
    mac.tasks = { kind: "value", port: 8766 };
    companion.start();
    await advance(500);
    expect(mac.probes).toHaveLength(1);
    release();
    await settle();
    await advance(2_000);
    await advance(2_000);
    expect(mac.probes).toHaveLength(3);
    expect(seen).toEqual([{ ...READY, port: 8766 }]);
    companion.stop();
    await advance(2_000);
    expect(mac.probes).toHaveLength(3);
  });
});

test("a failed mode save after the app disappeared cannot restore an old ready or Drive", async () => {
  const { mac, companion } = await driving();
  mac.running = false;
  mac.saveError = new Error("cannot write");
  await expect(companion.use("background")).rejects.toThrow("cannot write");
  expect(companion.state().status).not.toBe("ready");
  expect(companion.mode()).toBeUndefined();
  expect(mac.launches).toBe(0);
});

// Freefall's answers carry a port and no identity, so two of these cases cannot be told apart yet.
// They need an answer that names the running Freefall, as `session` and `generation` do in
// contracts/screen-driver.ts. `test.fail` marks the one check that fails until then: remove it once
// the check passes.
test.describe("another Freefall on the same port", () => {
  const NO_IDENTITY = "Freefall's answers do not say which Freefall gave them";
  const readyInDrive = async () => {
    const app = setUp();
    app.mac.tasks = { kind: "value", port: 8765 };
    app.mac.observe = { kind: "value", port: 8765, mode: "drive" };
    await app.companion.check();
    await app.companion.refreshMode();
    expect(app.companion.state()).toEqual(READY);
    expect(app.companion.mode()).toBe("drive");
    return app;
  };

  test("a late picture from the old one does not prove the new one's permission", async () => {
    const { mac, companion, hold } = setUp();
    mac.readiness = { screenRecording: true, accessibility: false, microphone: false };
    mac.tasks = mac.observe = { kind: "value", port: 8765 };
    await companion.check();
    const release = hold("observe");
    const check = companion.check();
    await settle();
    mac.observe = { kind: "error", message: "held" };
    release();
    await check;
    const { status } = companion.state();
    expect(mac.observed).toBe(2);
    test.fail(true, NO_IDENTITY);
    expect(status).not.toBe("ready");
  });

  test("a late mode from the old one is not taken for the new one's", async () => {
    const { mac, companion, hold } = await readyInDrive();
    mac.now += 15_000;
    mac.observe = { kind: "value", port: 8765, mode: "background" };
    const release = hold("observe");
    const look = companion.refreshMode();
    mac.observe = { kind: "value", port: 8765, mode: "guide" };
    const checks = mac.probes.length;
    await companion.check();
    expect(mac.probes).toHaveLength(checks + 1);
    expect(companion.state()).toEqual(READY);
    release();
    await look;
    const mode = companion.mode();
    test.fail(true, NO_IDENTITY);
    expect(mode).not.toBe("background");
  });

  test("a late mode from the old one is dropped once the new one gave its own", async () => {
    const { mac, companion, hold } = await readyInDrive();
    mac.now += 15_000;
    const release = hold("observe");
    const look = companion.refreshMode();
    mac.readiness = { screenRecording: true, accessibility: false, microphone: false };
    mac.observe = { kind: "error", message: "held" };
    const looks = mac.observed;
    await companion.check();
    expect(mac.observed).toBe(looks + 1);
    expect(companion.state()).toEqual({ status: "needs-permission", missing: ["accessibility"] });
    expect(companion.mode()).toBeUndefined();
    mac.readiness = { screenRecording: true, accessibility: true, microphone: false };
    mac.observe = { kind: "value", port: 8765, mode: "guide" };
    await companion.check();
    await companion.refreshMode();
    expect(companion.state()).toEqual(READY);
    expect(companion.mode()).toBe("guide");
    release();
    await look;
    expect(companion.state()).toEqual(READY);
    expect(companion.mode()).toBe("guide");
    expect(mac.did).toEqual([]);
  });
});

test("a Freefall that is left alone is only looked at: whether it is there, and was set up", async () => {
  for (const [app, choicesMade, said] of [
    [undefined, false, { status: "not-installed", needsChoice: false }],
    [APP, false, { status: "stopped", needsChoice: true }],
    [APP, true, { status: "stopped", needsChoice: false }],
  ] as const) {
    const { mac, companion } = setUp();
    Object.assign(mac, { app, choicesMade, running: true, tasks: { kind: "value", port: 8765 } });
    const setup = createScreenSetupAtRest({ companion, offered: true });
    expect(await setup.read()).toMatchObject(said);
    // Setup asks every second. Once is enough.
    mac.choicesMade = !choicesMade;
    expect(await setup.read()).toMatchObject(said);
    for (const action of [
      setup.openApp(),
      setup.install(),
      setup.useMode("drive"),
      setup.openDownload(),
      setup.openPermission("accessibility"),
    ]) {
      await expect(action).rejects.toThrow("Mahoraga does not use Freefall now.");
    }
    expect(mac.did).toEqual([]);
    expect(mac.probes).toEqual([]);
    expect(mac.observed).toBe(0);
  }
  const { companion } = setUp();
  expect(createScreenSetupAtRest({ companion, offered: false }).read()).toBeNull();
});
