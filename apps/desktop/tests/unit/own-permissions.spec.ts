import { existsSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { OwnPermission, OwnPermissions } from "../../contracts/ipc";
import { usesBuiltInScreenDriver } from "../../electron/application/built-in-screen-driver";
import {
  createOwnPermissions,
  macOsFor,
  type StandInMacOs,
} from "../../electron/platform/own-permissions";

type Electron = Parameters<typeof macOsFor>[0]["electron"];

/** Fails the test when anything of macOS is touched, even looked up. */
const forbidden = new Proxy({} as Electron, {
  get: (_target, part) => {
    throw new Error(`An automated run reached macOS through ${String(part)}`);
  },
});

const standIn = (answers: Partial<Record<OwnPermission, boolean>> = {}) =>
  macOsFor({
    env: { PI_APP_TEST_MODE: "background", PI_APP_TEST_OWN_PERMISSIONS: JSON.stringify(answers) },
    debugged: false,
    electron: forbidden,
  }) as StandInMacOs;

async function setUp(
  answers: Partial<Record<OwnPermission, boolean>> = {
    "screen-recording": false,
    accessibility: false,
  },
) {
  const askedFile = join(await mkdtemp(join(tmpdir(), "own-")), "own-permissions.json");
  const open = (macOs: StandInMacOs) => {
    const told: OwnPermissions[] = [];
    const own = createOwnPermissions({ macOs, askedFile, onChange: (next) => told.push(next) });
    return { own, macOs, told };
  };
  return { askedFile, open, ...open(standIn(answers)) };
}

test("only the exact word picks the driver inside Mahoraga", () => {
  expect(usesBuiltInScreenDriver({})).toBe(false);
  for (const other of [
    "",
    "freefall",
    "Builtin",
    "built-in",
    " builtin",
    "builtin ",
    "1",
    "true",
  ]) {
    expect(usesBuiltInScreenDriver({ MAHORAGA_SCREEN_DRIVER: other }), other).toBe(false);
  }
  expect(usesBuiltInScreenDriver({ MAHORAGA_SCREEN_DRIVER: "builtin" })).toBe(true);
});

test("an automated run never reaches macOS, whatever it reads, asks or opens", async () => {
  for (const [env, debugged] of [
    [{ PI_APP_TEST_MODE: "background" }, false],
    [{ PI_APP_TEST_MODE: "foreground" }, false],
    // A mode the app does not know is still a test.
    [{ PI_APP_TEST_MODE: "" }, false],
    [{ PI_APP_TEST_LANE: "core" }, false],
    // The conversation proof drives the app with Playwright and leaves the test mode out.
    [{}, true],
  ] as const) {
    const macOs = macOsFor({ env, debugged, electron: forbidden });
    for (const permission of ["screen-recording", "accessibility"] as const) {
      expect(macOs.read(permission)).toBeUndefined();
      await macOs.ask(permission);
      await macOs.openSettings(permission);
    }
  }
});

test("a person's run reads without asking, and each call goes to the right part of macOS", async () => {
  const calls: unknown[][] = [];
  let screen = "denied";
  const macOs = macOsFor({
    env: {},
    debugged: false,
    electron: {
      systemPreferences: {
        isTrustedAccessibilityClient: (prompt) => {
          calls.push(["trusted", prompt]);
          return false;
        },
        getMediaAccessStatus: (kind) => {
          calls.push(["status", kind]);
          return screen as "granted";
        },
      },
      desktopCapturer: {
        getSources: (options) => {
          calls.push(["sources", options]);
          // What Electron says as long as the person has not allowed it.
          return Promise.reject(new Error("Failed to get sources."));
        },
      },
      shell: {
        openExternal: (url) => {
          calls.push(["open", url]);
          return Promise.resolve();
        },
      },
    },
  });
  const last = () => calls.splice(0);

  expect(macOs.read("accessibility")).toBe(false);
  expect(last()).toEqual([["trusted", false]]);
  for (const [status, allowed] of [
    ["granted", true],
    ["denied", false],
    ["restricted", false],
    ["not-determined", false],
    ["unknown", undefined],
  ] as const) {
    screen = status;
    expect(macOs.read("screen-recording"), status).toBe(allowed);
    expect(last()).toEqual([["status", "screen"]]);
  }

  await macOs.ask("accessibility");
  expect(last()).toEqual([["trusted", true]]);
  await macOs.ask("screen-recording");
  // No picture is taken: it only makes macOS ask.
  expect(last()).toEqual([
    ["sources", { types: ["screen"], thumbnailSize: { width: 0, height: 0 } }],
  ]);

  await macOs.openSettings("accessibility");
  await macOs.openSettings("screen-recording");
  expect(last()).toEqual([
    ["open", "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"],
    ["open", "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"],
  ]);
});

test("it says on, off or not known, and asks nothing by itself", async () => {
  const { own, macOs, told } = await setUp({ "screen-recording": true, accessibility: false });
  expect(own.read()).toEqual({
    status: { "screen-recording": "on", accessibility: "off" },
    asked: [],
    reopen: false,
  });
  macOs.answers = { accessibility: true };
  own.becameActive();
  expect(own.read().status).toEqual({ "screen-recording": "unknown", accessibility: "on" });
  macOs.read = () => {
    throw new Error("This system has no such permission");
  };
  own.becameActive();
  expect(own.read().status).toEqual({ "screen-recording": "unknown", accessibility: "unknown" });
  expect(told).toHaveLength(2);
  expect(macOs.did).toEqual([]);
});

test("coming back to the app reads once, and only a change is passed on", async () => {
  const { own, macOs, told } = await setUp();
  const read = macOs.read;
  let reads = 0;
  macOs.read = (permission) => {
    reads += 1;
    return read(permission);
  };
  own.becameActive();
  expect(reads).toBe(2);
  expect(told).toEqual([]);
  macOs.answers = { "screen-recording": false, accessibility: true };
  own.becameActive();
  expect(reads).toBe(4);
  expect(told.map((next) => next.status.accessibility)).toEqual(["on"]);
});

test("the first press asks macOS, and every later one opens System Settings, also after a restart", async () => {
  const { own, macOs, open } = await setUp();
  await own.allow("accessibility");
  expect(macOs.did).toEqual(["ask accessibility"]);
  expect(own.read().asked).toEqual(["accessibility"]);
  await own.allow("accessibility");
  await own.allow("screen-recording");
  expect(macOs.did).toEqual(["ask accessibility", "open accessibility", "ask screen-recording"]);

  const next = open(standIn({ "screen-recording": false, accessibility: false }));
  expect(next.own.read()).toEqual({
    status: { "screen-recording": "off", accessibility: "off" },
    asked: ["screen-recording", "accessibility"],
    reopen: false,
  });
  await next.own.allow("screen-recording");
  expect(next.macOs.did).toEqual(["open screen-recording"]);
});

test("a press asks nothing when macOS allowed it meanwhile, and shows that it is on", async () => {
  const { own, macOs, told } = await setUp();
  macOs.answers = { "screen-recording": false, accessibility: true };
  await own.allow("accessibility");
  expect(macOs.did).toEqual([]);
  expect(told.at(-1)?.status.accessibility).toBe("on");
  expect(own.read().asked).toEqual([]);
});

test("a no for Screen Recording is not believed after the person was sent to turn it on", async () => {
  const { own, macOs, told } = await setUp();
  // Somebody only came back from another app.
  own.becameActive();
  expect(own.read()).toMatchObject({ status: { "screen-recording": "off" }, reopen: false });

  await own.allow("screen-recording");
  // They are still answering macOS.
  expect(own.read()).toMatchObject({ status: { "screen-recording": "off" }, reopen: false });
  own.becameActive();
  expect(told.at(-1)).toEqual({
    status: { "screen-recording": "unknown", accessibility: "off" },
    asked: ["screen-recording"],
    reopen: true,
  });

  // Where macOS tells the running app, it is on, and may still need to be opened again.
  macOs.answers = { "screen-recording": true, accessibility: false };
  own.becameActive();
  expect(own.read()).toMatchObject({ status: { "screen-recording": "on" }, reopen: true });
});

test("reopening is offered for Screen Recording only, and not when it was on from the start", async () => {
  const both = { "screen-recording": true, accessibility: true };
  const started = await setUp({ ...both, accessibility: false });
  await started.own.allow("accessibility");
  started.own.becameActive();
  expect(started.own.read()).toMatchObject({ status: { accessibility: "off" }, reopen: false });
  started.macOs.answers = both;
  started.own.becameActive();
  expect(started.own.read()).toMatchObject({ status: { accessibility: "on" }, reopen: false });

  // Turned on in System Settings without the button.
  const alone = await setUp();
  alone.macOs.answers = both;
  alone.own.becameActive();
  expect(alone.own.read()).toMatchObject({ status: { "screen-recording": "on" }, reopen: true });
});

test("a memory that cannot be read or written costs one press, never the way on", async () => {
  const { askedFile, open } = await setUp();
  for (const broken of ["{", "null", '{"asked":true}', '["camera"]']) {
    await writeFile(askedFile, broken);
    expect(open(standIn()).own.read().asked, broken).toEqual([]);
  }
  const macOs = standIn({ "screen-recording": false });
  const own = createOwnPermissions({
    macOs,
    askedFile: join(askedFile, "not-a-folder", "asked.json"),
    onChange: () => {},
  });
  await own.allow("screen-recording");
  await own.allow("screen-recording");
  expect(macOs.did).toEqual(["ask screen-recording", "open screen-recording"]);
});

test("when macOS or System Settings refuses, the next press opens System Settings", async () => {
  const { own, macOs, askedFile } = await setUp();
  macOs.ask = () => Promise.reject(new Error("no"));
  await expect(own.allow("accessibility")).rejects.toThrow("no");
  expect(existsSync(askedFile)).toBe(true);
  expect(own.read().asked).toEqual(["accessibility"]);
  await own.allow("accessibility");
  expect(macOs.did).toEqual(["open accessibility"]);
});
