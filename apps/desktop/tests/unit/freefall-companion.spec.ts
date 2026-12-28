import { expect, test } from "@playwright/test";
import { FreefallCompanion, type FreefallState } from "../../electron/freefall/companion";
import type { BrainReply, FreefallHost, FreefallReadiness } from "../../electron/freefall/host";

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
    launchError: undefined as Error | undefined,
    quitError: undefined as Error | undefined,
    choicesMade: true,
    did: [] as string[],
    observed: 0,
    runsTasks: true,
    now: 0,
  };
  const host: FreefallHost = {
    findApp: () => mac.app,
    version: () => "0.3.2",
    readReadiness: () => mac.readiness,
    isRunning: () => Promise.resolve(mac.running),
    launch: () => {
      mac.launches += 1;
      mac.did.push("open");
      return mac.launchError ? Promise.reject(mac.launchError) : Promise.resolve();
    },
    quit: () => {
      mac.did.push("quit");
      if (mac.quitError) return Promise.reject(mac.quitError);
      mac.running = false;
      return Promise.resolve();
    },
    choices: {
      made: () => Promise.resolve(mac.choicesMade),
      save: (mode) => {
        mac.choicesMade = true;
        mac.did.push(`save ${mode}`);
        return Promise.resolve();
      },
      runsTasks: () => {
        mac.did.push("ask for a model");
        return Promise.resolve(mac.runsTasks);
      },
    },
    ask: (request) => {
      if (request === "observe") mac.observed += 1;
      return Promise.resolve(mac[request]);
    },
    now: () => mac.now,
  };
  const companion = new FreefallCompanion(host);
  const seen: FreefallState[] = [];
  companion.subscribe((state) => seen.push(state));
  return { mac, companion, seen };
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

test("a grant counts as soon as a screen frame proves it, though Freefall's file is old", async () => {
  const { mac, companion } = setUp();
  mac.running = true;
  mac.tasks = { kind: "value", port: 8765 };
  mac.readiness = { screenRecording: true, accessibility: false, microphone: false };
  mac.observe = { kind: "value", port: 8765 };
  await companion.check();
  expect(companion.state()).toEqual(READY);
});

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

test("asking for the mode often takes few pictures", async () => {
  const { mac, companion } = setUp();
  mac.tasks = { kind: "value", port: 8765 };
  mac.observe = { kind: "value", port: 8765, mode: "background" };
  await companion.check();
  await Promise.all([companion.refreshMode(), companion.refreshMode()]);
  mac.now += 1_000;
  await companion.refreshMode();
  expect(mac.observed).toBe(1);
  mac.now += 5_000;
  await companion.refreshMode();
  expect(mac.observed).toBe(2);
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
