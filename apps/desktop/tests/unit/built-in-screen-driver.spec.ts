import { expect, test } from "@playwright/test";
import { NOTHING_KNOWN, type BuiltInPermissionsSource } from "../../contracts/built-in-permissions";
import {
  builtInPermissionsFor,
  chooseScreenDriver,
  isAutomatedRun,
  notConnected,
  type StandInPermissions,
} from "../../electron/application/built-in-screen-driver";

/** A Mac of today, started as a person starts the app. */
const MAC = { asked: undefined, system: "darwin-arm64", macOS: "27.3", helperNeeds: "15.4" };

/** Fails the test when anything of the helper is touched, even looked up. */
const forbidden = new Proxy({} as BuiltInPermissionsSource, {
  get: (_target, part) => {
    throw new Error(`The helper was reached through ${String(part)}`);
  },
});

test("the driver inside Mahoraga is the default on every macOS that its helper is for", () => {
  const byDefault = { driver: "built-in", because: "default" };
  for (const macOS of ["15.4", "15.4.1", "15.10", "26.0", "27.3"]) {
    expect(chooseScreenDriver({ ...MAC, macOS }), macOS).toEqual(byDefault);
  }
  // Nothing is known against it. If the helper is missing too, the driver itself says so.
  expect(chooseScreenDriver({ ...MAC, helperNeeds: undefined })).toEqual(byDefault);
});

test("where the helper cannot run, it is Freefall as before, each for its own reason", () => {
  for (const macOS of ["14.7.2", "15.3", "15.3.9", "9.9"]) {
    expect(chooseScreenDriver({ ...MAC, macOS }), macOS).toEqual({
      driver: "freefall",
      because: "older-macos",
    });
  }
  for (const system of ["win32-x64", "win32-arm64", "linux-x64", "linux-arm64", "darwin-x64"]) {
    expect(chooseScreenDriver({ ...MAC, system }), system).toEqual({
      driver: "freefall",
      because: "other-system",
    });
  }
});

test("a person who asks for one of them gets that one, wherever they are", () => {
  for (const system of ["darwin-arm64", "linux-x64", "win32-x64"]) {
    for (const macOS of ["14.0", "27.3"]) {
      const here = { ...MAC, system, macOS };
      expect(chooseScreenDriver({ ...here, asked: "freefall" })).toEqual({
        driver: "freefall",
        because: "asked-for",
      });
      // On an older macOS the driver says itself that it needs a newer one.
      expect(chooseScreenDriver({ ...here, asked: "builtin" })).toEqual({
        driver: "built-in",
        because: "asked-for",
      });
    }
  }
});

test("any other word asks for nothing", () => {
  for (const asked of [
    "",
    "Freefall",
    " freefall",
    "free-fall",
    "Builtin",
    "built-in",
    "1",
    "off",
  ]) {
    expect(chooseScreenDriver({ ...MAC, asked }), asked).toEqual(chooseScreenDriver(MAC));
    const older = { ...MAC, macOS: "15.3" };
    expect(chooseScreenDriver({ ...older, asked }), asked).toEqual(chooseScreenDriver(older));
  }
});

test("an automated run never reaches the helper, whatever it reads, asks or opens", async () => {
  for (const [env, debugged] of [
    [{ PI_APP_TEST_MODE: "background" }, false],
    [{ PI_APP_TEST_MODE: "foreground" }, false],
    // A mode the app does not know is still a test.
    [{ PI_APP_TEST_MODE: "" }, false],
    [{ PI_APP_TEST_LANE: "core" }, false],
    // The conversation proof drives the app with Playwright and leaves the test mode out.
    [{}, true],
  ] as const) {
    const source = builtInPermissionsFor({
      driver: "built-in",
      automated: isAutomatedRun(env, debugged),
      helper: forbidden,
    }) as StandInPermissions;
    expect(await source.readScreenPermissions()).toEqual(NOTHING_KNOWN);
    await source.askFor("appControl");
    await source.openSettingsFor("screenRecording");
    expect(source.did).toEqual(["ask appControl", "open screenRecording"]);
  }
});

test("a person's run gets the helper, and only when the driver inside Mahoraga is chosen", () => {
  const helper = { ...notConnected };
  expect(isAutomatedRun({}, false)).toBe(false);
  expect(builtInPermissionsFor({ driver: "built-in", automated: false, helper })).toBe(helper);
  for (const automated of [false, true]) {
    expect(builtInPermissionsFor({ driver: "freefall", automated, helper: forbidden })).toBe(
      notConnected,
    );
  }
});

test("while the helper is not connected nothing is known, and a press says why", async () => {
  expect(await notConnected.readScreenPermissions()).toEqual({
    appControl: "unknown",
    screenRecording: "unknown",
  });
  await expect(notConnected.askFor("appControl")).rejects.toThrow("not connected");
  await expect(notConnected.openSettingsFor("appControl")).rejects.toThrow("not connected");
});
