import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  builtInScreenHelperPath,
  createBuiltInScreenDriver,
} from "../../electron/screen-driver/host";

function withHelper(run: (helperPath: string) => void): void {
  const folder = mkdtempSync(join(tmpdir(), "screen-helper-"));
  const helperPath = join(folder, "mahoraga-screen");
  writeFileSync(helperPath, "");
  try {
    run(helperPath);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

test("without a path, or with no file there, the driver is not installed", () => {
  for (const helperPath of [undefined, "", join(tmpdir(), "nowhere", "mahoraga-screen")]) {
    const driver = createBuiltInScreenDriver({ helperPath });
    expect(driver.state()).toEqual({ status: "stopped" });
    driver.start();
    expect(driver.state()).toEqual({ status: "not-installed" });
  }
});

test("a helper on disk is ready to be started with mcp and nothing else", () => {
  withHelper((helperPath) => {
    const driver = createBuiltInScreenDriver({ helperPath });
    driver.start();
    expect(driver.state()).toEqual({
      status: "ready",
      generation: 1,
      mcp: { command: helperPath, args: ["mcp"] },
    });
  });
});

test("each start is a new generation, and listeners hear every change until they leave", () => {
  withHelper((helperPath) => {
    const driver = createBuiltInScreenDriver({ helperPath });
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
