import { expect, test } from "@playwright/test";
import { NOTHING_KNOWN, type BuiltInPermissionsSource } from "../../contracts/built-in-permissions";
import {
  builtInPermissionsFor,
  notConnected,
  usesBuiltInScreenDriver,
  type StandInPermissions,
} from "../../electron/application/built-in-screen-driver";

const BUILT_IN = { MAHORAGA_SCREEN_DRIVER: "builtin" };

/** Fails the test when anything of the helper is touched, even looked up. */
const forbidden = new Proxy({} as BuiltInPermissionsSource, {
  get: (_target, part) => {
    throw new Error(`The helper was reached through ${String(part)}`);
  },
});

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
  expect(usesBuiltInScreenDriver(BUILT_IN)).toBe(true);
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
      env: { ...BUILT_IN, ...env },
      debugged,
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
  expect(builtInPermissionsFor({ env: BUILT_IN, debugged: false, helper })).toBe(helper);
  expect(builtInPermissionsFor({ env: {}, debugged: false, helper: forbidden })).toBe(notConnected);
});

test("while the helper is not connected nothing is known, and a press says why", async () => {
  expect(await notConnected.readScreenPermissions()).toEqual({
    appControl: "unknown",
    screenRecording: "unknown",
  });
  await expect(notConnected.askFor("appControl")).rejects.toThrow("not connected");
  await expect(notConnected.openSettingsFor("appControl")).rejects.toThrow("not connected");
});
