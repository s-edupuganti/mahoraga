import { expect, test } from "@playwright/test";
import type { ScreenCompanionState } from "../../contracts/mahoraga";
import { FreefallCompanion } from "../../electron/freefall/companion";
import type { BrainReply, FreefallHost, FreefallReadiness } from "../../electron/freefall/host";

const APP = "/Applications/Freefall.app";
const READY: ScreenCompanionState = {
  status: "ready",
  mcp: {
    command: `${APP}/Contents/Resources/brain/python/bin/python3`,
    args: ["-m", "freefall", "mcp"],
  },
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
    observed: 0,
    now: 0,
  };
  const host: FreefallHost = {
    findApp: () => mac.app,
    readReadiness: () => mac.readiness,
    isRunning: () => Promise.resolve(mac.running),
    launch: () => {
      mac.launches += 1;
      return mac.launchError ? Promise.reject(mac.launchError) : Promise.resolve();
    },
    ask: (request) => {
      if (request === "observe") mac.observed += 1;
      return Promise.resolve(mac[request]);
    },
    now: () => mac.now,
  };
  const companion = new FreefallCompanion(host);
  const seen: ScreenCompanionState[] = [];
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
  mac.tasks = { kind: "value" };
  await companion.check();
  await companion.check();
  expect(companion.state()).toEqual(READY);
  expect(seen).toEqual([{ status: "starting" }, READY]);
  expect(mac.observed).toBe(0);
});

test("a Freefall that is already open is not opened again", async () => {
  const { mac, companion } = setUp();
  mac.running = true;
  mac.tasks = { kind: "value" };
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
  mac.tasks = { kind: "value" };
  mac.readiness = { screenRecording: true, accessibility: false, microphone: false };
  await companion.check();
  expect(companion.state()).toEqual({ status: "needs-permission", missing: ["accessibility"] });
});

test("a grant counts as soon as a screen frame proves it, though Freefall's file is old", async () => {
  const { mac, companion } = setUp();
  mac.running = true;
  mac.tasks = { kind: "value" };
  mac.readiness = { screenRecording: true, accessibility: false, microphone: false };
  mac.observe = { kind: "value" };
  await companion.check();
  expect(companion.state()).toEqual(READY);
});

test("Freefall closed by the user stays closed", async () => {
  const { mac, companion } = setUp();
  mac.running = true;
  mac.tasks = { kind: "value" };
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
  mac.tasks = { kind: "value" };
  await companion.check();
  expect(companion.state()).toEqual(READY);
});

test("a refused request is put right by the next check that is answered, even after a failure", async () => {
  const { mac, companion } = setUp();
  mac.running = true;
  mac.tasks = { kind: "value" };
  await companion.check();
  mac.tasks = { kind: "error", message: "unauthorized" };
  await companion.check();
  expect(companion.state()).toEqual({ status: "starting" });
  mac.tasks = { kind: "value" };
  await companion.check();
  expect(companion.state()).toEqual(READY);

  mac.tasks = { kind: "error", message: "unauthorized" };
  await companion.check();
  mac.now += 60_000;
  await companion.check();
  expect(companion.state()).toMatchObject({ status: "failed" });
  mac.tasks = { kind: "value" };
  await companion.check();
  expect(companion.state()).toEqual(READY);
});

test("a listener that left hears nothing more", async () => {
  const { companion } = setUp();
  const seen: ScreenCompanionState[] = [];
  companion.subscribe((state) => seen.push(state))();
  await companion.check();
  expect(seen).toEqual([]);
});

test("opening Freefall again after it was closed starts it once more", async () => {
  const { mac, companion } = setUp();
  mac.running = true;
  mac.tasks = { kind: "value" };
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
  mac.tasks = { kind: "value" };
  mac.observe = { kind: "value" };
  await companion.check();
  expect(companion.allowed()).toEqual({
    "screen-recording": true,
    accessibility: true,
    microphone: false,
  });
});

test("the mode is looked up only when asked, and says when Freefall can only practise", async () => {
  const { mac, companion } = setUp();
  mac.tasks = { kind: "value" };
  mac.observe = { kind: "value", mode: "dry-run" };
  await companion.refreshMode();
  expect(mac.observed).toBe(0);
  await companion.check();
  await companion.check();
  expect(mac.observed).toBe(0);
  expect(companion.practising()).toBe(false);

  await companion.refreshMode();
  expect(companion.practising()).toBe(true);
  mac.observe = { kind: "error", message: "busy" };
  mac.now += 60_000;
  await companion.refreshMode();
  expect(companion.practising()).toBe(true);

  mac.observe = { kind: "value", mode: "background" };
  mac.now += 60_000;
  await companion.refreshMode();
  expect(companion.practising()).toBe(false);
});

test("asking for the mode often takes few pictures", async () => {
  const { mac, companion } = setUp();
  mac.tasks = { kind: "value" };
  mac.observe = { kind: "value", mode: "background" };
  await companion.check();
  await Promise.all([companion.refreshMode(), companion.refreshMode()]);
  mac.now += 1_000;
  await companion.refreshMode();
  expect(mac.observed).toBe(1);
  mac.now += 5_000;
  await companion.refreshMode();
  expect(mac.observed).toBe(2);
});

test("a Freefall that was closed is not said to be practising", async () => {
  const { mac, companion } = setUp();
  mac.tasks = { kind: "value" };
  mac.observe = { kind: "value", mode: "dry-run" };
  await companion.check();
  await companion.refreshMode();
  mac.tasks = { kind: "no-brain" };
  await companion.check();
  expect(companion.practising()).toBe(false);
});
