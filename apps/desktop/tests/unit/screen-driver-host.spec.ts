import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  NOTHING_KNOWN,
  type BuiltInPermissions,
  type BuiltInPermissionsSource,
} from "../../contracts/built-in-permissions";
import {
  builtInScreenHelperPath,
  createBuiltInScreenDriver,
  permissionsForSetup,
} from "../../electron/screen-driver/host";

const ALLOWED: BuiltInPermissions = { appControl: "all_apps", screenRecording: "on" };

/** A driver on a Mac whose permissions the test decides. Each read is counted. */
function driverOf(helperPath: string | undefined, macOS = "26.0") {
  const mac = { says: (): Promise<BuiltInPermissions> => Promise.resolve(ALLOWED), reads: 0 };
  const source: BuiltInPermissionsSource = {
    readScreenPermissions: () => {
      mac.reads += 1;
      return mac.says();
    },
    askFor: () => Promise.reject(new Error("not in this test")),
    openSettingsFor: () => Promise.reject(new Error("not in this test")),
  };
  const driver = createBuiltInScreenDriver({ helperPath, macOS, permissions: source });
  return { driver, mac, setup: permissionsForSetup(driver, source) };
}

async function withHelper(run: (helperPath: string) => void | Promise<void>): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), "screen-helper-"));
  const helperPath = join(folder, "mahoraga-screen");
  writeFileSync(helperPath, "");
  try {
    await run(helperPath);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

test("without a path, or with no file there, the driver is not installed, and setup says so", async () => {
  for (const helperPath of [undefined, "", join(tmpdir(), "nowhere", "mahoraga-screen")]) {
    const { driver, mac, setup } = driverOf(helperPath);
    expect(driver.state()).toEqual({ status: "stopped" });
    driver.start();
    expect(driver.state()).toEqual({ status: "not-installed" });
    expect(await setup.readScreenPermissions()).toEqual({ ...NOTHING_KNOWN, problem: "missing" });
    expect(mac.reads).toBe(0);
  }
});

test("on a macOS older than the one in the helper's Info.plist it says so, and starts nothing", async () => {
  const folder = mkdtempSync(join(tmpdir(), "screen-helper-"));
  const helperPath = join(folder, "MacOS", "mahoraga-screen");
  mkdirSync(join(folder, "MacOS"));
  writeFileSync(helperPath, "");
  writeFileSync(
    join(folder, "Info.plist"),
    "<dict>\n  <key>LSMinimumSystemVersion</key>\n  <string>15.4</string>\n</dict>\n",
  );
  try {
    for (const old of ["14.7.1", "15.3.2"]) {
      const { driver, mac, setup } = driverOf(helperPath, old);
      driver.start();
      expect(driver.state(), old).toEqual({ status: "macos-too-old", needs: "15.4" });
      expect(await setup.readScreenPermissions()).toEqual({
        ...NOTHING_KNOWN,
        problem: "macos-too-old",
        needs: "15.4",
      });
      // The helper would refuse there, for a reason that leads nowhere.
      expect(mac.reads).toBe(0);
    }
    for (const enough of ["15.4", "15.4.1", "15.10", "26.0"]) {
      const { driver, setup } = driverOf(helperPath, enough);
      driver.start();
      expect(driver.state().status, enough).toBe("ready");
      expect(await setup.readScreenPermissions()).toEqual(ALLOWED);
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a check decides the state, and no answer takes nothing away", async () => {
  await withHelper(async (helperPath) => {
    const { driver, mac, setup } = driverOf(helperPath);
    const after = async (says: BuiltInPermissions) => {
      mac.says = () => Promise.resolve(says);
      // What Setup reads is the same check.
      expect(await setup.readScreenPermissions()).toEqual(says);
      return driver.state();
    };
    expect(await driver.check()).toEqual(NOTHING_KNOWN);
    expect(mac.reads).toBe(0);
    driver.start();
    const first = { status: "ready", generation: 1 };
    expect(await after(NOTHING_KNOWN)).toMatchObject(first);
    expect(await after(ALLOWED)).toMatchObject(first);
    expect(await after(NOTHING_KNOWN)).toMatchObject(first);
    expect(await after(ALLOWED)).toMatchObject(first);
    expect(await after({ ...NOTHING_KNOWN, problem: "refused" })).toEqual({ status: "refused" });
    expect(await after(ALLOWED)).toMatchObject({ status: "ready", generation: 2 });
    expect(await after({ appControl: "none", screenRecording: "off" })).toEqual({
      status: "needs-permission",
      missing: ["screenRecording", "appControl"],
    });
    expect(await after({ appControl: "per_app", screenRecording: "on" })).toMatchObject({
      status: "ready",
      generation: 3,
    });
    expect(await after(ALLOWED)).toMatchObject({ status: "ready", generation: 4 });
    mac.says = () => Promise.reject(new Error("The helper is gone."));
    expect(await driver.check()).toEqual(NOTHING_KNOWN);
    expect(driver.state()).toMatchObject({ status: "ready", generation: 4 });
  });
});

test("no answer leaves what is missing and a refusal as they are, and an answer about one permission says nothing of the other", async () => {
  await withHelper(async (helperPath) => {
    const { driver, mac } = driverOf(helperPath);
    const after = async (says: BuiltInPermissions) => {
      mac.says = () => Promise.resolve(says);
      await driver.check();
      return driver.state();
    };
    const lacks = (...missing: readonly string[]) => ({ status: "needs-permission", missing });
    driver.start();
    await after(ALLOWED);
    const off = { ...ALLOWED, screenRecording: "off" } as const;
    expect(await after(off)).toEqual(lacks("screenRecording"));
    expect(await after(NOTHING_KNOWN)).toEqual(lacks("screenRecording"));
    expect(await after({ ...NOTHING_KNOWN, appControl: "all_apps" })).toEqual(
      lacks("screenRecording"),
    );
    expect(await after({ ...NOTHING_KNOWN, appControl: "none" })).toEqual(
      lacks("screenRecording", "appControl"),
    );
    expect(await after({ ...NOTHING_KNOWN, screenRecording: "on" })).toEqual(lacks("appControl"));
    expect(await after(ALLOWED)).toMatchObject({ status: "ready", generation: 2 });

    expect(await after({ ...NOTHING_KNOWN, problem: "refused" })).toEqual({ status: "refused" });
    expect(await after(NOTHING_KNOWN)).toEqual({ status: "refused" });
    expect(await after(ALLOWED)).toMatchObject({ status: "ready", generation: 3 });
    // Only a refusal is one: any other problem is no news about a helper that is there.
    for (const problem of ["missing", "not-built", "macos-too-old"] as const) {
      expect(await after({ ...NOTHING_KNOWN, problem })).toMatchObject({ status: "ready" });
    }

    // That it is missing was never the helper's answer, so it ends without one.
    rmSync(helperPath);
    expect(await after(NOTHING_KNOWN)).toEqual({ status: "not-installed" });
    writeFileSync(helperPath, "");
    expect(await after(NOTHING_KNOWN)).toMatchObject({ status: "ready", generation: 4 });
  });
});

test("an answer that a newer one overtook, or that comes after the end, changes nothing", async () => {
  await withHelper(async (helperPath) => {
    const { driver, mac } = driverOf(helperPath);
    const answers: ((says: BuiltInPermissions) => void)[] = [];
    mac.says = () => new Promise((resolve) => answers.push(resolve));
    driver.start();
    const [older, newer] = [driver.check(), driver.check()];
    answers[1]!(ALLOWED);
    await newer;
    answers[0]!({ appControl: "none", screenRecording: "off" });
    await older;
    expect(driver.state()).toMatchObject({ status: "ready", generation: 1 });

    // A thread goes on with its own answer, also while setup waits for a later one.
    const [own, setups] = [driver.check(), driver.check()];
    answers[2]!({ appControl: "none", screenRecording: "off" });
    await own;
    expect(driver.state().status).toBe("needs-permission");
    answers[3]!(ALLOWED);
    await setups;
    expect(driver.state()).toMatchObject({ status: "ready", generation: 2 });

    const last = driver.check();
    driver.stop();
    answers[4]!(ALLOWED);
    await last;
    expect(driver.state()).toEqual({ status: "stopped" });
  });
});

test("a late helper reply cannot replace a newer finding that the helper is missing", async () => {
  await withHelper(async (helperPath) => {
    const { driver, mac, setup } = driverOf(helperPath);
    const answers: ((says: BuiltInPermissions) => void)[] = [];
    mac.says = () => new Promise((resolve) => answers.push(resolve));
    driver.start();
    const [first, second, third] = [driver.check(), driver.check(), driver.check()];
    rmSync(helperPath);
    expect(await setup.readScreenPermissions()).toEqual({ ...NOTHING_KNOWN, problem: "missing" });

    answers[0]!({ ...NOTHING_KNOWN, problem: "refused" });
    await first;
    expect(driver.state()).toEqual({ status: "not-installed" });

    // The file is back, but only a fresh check can say that the helper works.
    writeFileSync(helperPath, "");
    answers[1]!({ ...ALLOWED, appControl: "none" });
    await second;
    expect(driver.state()).toEqual({ status: "not-installed" });

    mac.says = () => Promise.resolve(ALLOWED);
    await driver.check();
    expect(driver.state()).toMatchObject({ status: "ready", generation: 2 });
    answers[2]!({ ...NOTHING_KNOWN, problem: "refused" });
    await third;
    expect(driver.state()).toMatchObject({ status: "ready", generation: 2 });
  });
});

test("a helper on disk is ready to be started with mcp and nothing else", async () => {
  await withHelper((helperPath) => {
    const { driver } = driverOf(helperPath);
    driver.start();
    expect(driver.state()).toEqual({
      status: "ready",
      generation: 1,
      mcp: { command: helperPath, args: ["mcp"] },
    });
  });
});

test("each start is a new generation, and listeners hear every change until they leave", async () => {
  await withHelper((helperPath) => {
    const { driver } = driverOf(helperPath);
    const seen: string[] = [];
    const leave = driver.subscribe((state) => seen.push(state.status));
    driver.start();
    driver.stop();
    expect(driver.state()).toEqual({ status: "stopped" });
    driver.start();
    expect(driver.state()).toMatchObject({ status: "ready", generation: 2 });
    leave();
    driver.stop();
    expect(seen).toEqual(["ready", "stopped", "ready"]);
  });
});

test("one thread failing to register the driver cannot hide its return from the others", async () => {
  await withHelper(async (helperPath) => {
    const { driver } = driverOf(helperPath);
    driver.start();
    driver.subscribe((state) => {
      if (state.status === "ready") throw new Error("Server name taken by a private extension");
    });
    const seen: string[] = [];
    driver.subscribe((state) => seen.push(state.status));
    const logged: unknown[][] = [];
    const report = console.error;
    console.error = (...words: unknown[]) => logged.push(words);
    try {
      rmSync(helperPath);
      await driver.check();
      writeFileSync(helperPath, "");
      expect(await driver.check()).toEqual(ALLOWED);
      expect(driver.state()).toMatchObject({ status: "ready", generation: 2 });
      await driver.check();
      driver.stop();
      driver.start();
      expect(seen).toEqual(["not-installed", "ready", "stopped", "ready"]);
      expect(logged).toHaveLength(2);
      expect(logged.flat().map(String).join(" ")).not.toContain("private extension");
    } finally {
      console.error = report;
    }
  });
});

test("a packaged app uses only the helper inside itself, whatever the variable says", () => {
  const resourcesPath = join("/Applications", "Mahoraga.app", "Contents", "Resources");
  const inside = join(
    "/Applications",
    "Mahoraga.app",
    "Contents",
    "Helpers",
    "Mahoraga Screen.app",
    "Contents",
    "MacOS",
    "mahoraga-screen",
  );
  for (const env of [{}, { MAHORAGA_SCREEN_HELPER_PATH: "/elsewhere/mahoraga-screen" }]) {
    expect(builtInScreenHelperPath({ packaged: true, automated: false, resourcesPath, env })).toBe(
      inside,
    );
  }
});

test("a run that a test starts or drives gets no helper unless it names the app's own", () => {
  const resourcesPath = join("/Applications", "Mahoraga.app", "Contents", "Resources");
  const inside = join(resourcesPath, "..", "Helpers", "Mahoraga Screen.app", "Contents", "MacOS");
  const at = (packaged: boolean, value: string | undefined) =>
    builtInScreenHelperPath({
      packaged,
      automated: true,
      resourcesPath,
      env: { MAHORAGA_SCREEN_HELPER_PATH: value },
    });
  for (const other of [undefined, "", "/elsewhere/mahoraga-screen", join(inside, "cua-driver")]) {
    expect(at(true, other)).toBeUndefined();
  }
  expect(at(true, ` ${join(inside, "mahoraga-screen")} `)).toBe(join(inside, "mahoraga-screen"));
  expect(at(false, undefined)).toBeUndefined();
  expect(at(false, "/built/mahoraga-screen")).toBe("/built/mahoraga-screen");
});

test("an unpackaged app uses the variable without the spaces around it, or no helper", () => {
  const at = (value: string | undefined) =>
    builtInScreenHelperPath({
      packaged: false,
      automated: false,
      resourcesPath: "/unused",
      env: { MAHORAGA_SCREEN_HELPER_PATH: value },
    });
  expect(at(" /built/mahoraga-screen\n")).toBe("/built/mahoraga-screen");
  for (const nothing of [undefined, "", "  "]) expect(at(nothing)).toBeUndefined();
});
