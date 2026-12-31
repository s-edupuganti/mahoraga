import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";

let folder: string;
test.beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "build-screen-helper-"));
});
test.afterEach(() => rmSync(folder, { recursive: true, force: true }));

test("a kept driver archive counts only with the right checksum", async () => {
  const { isDriverArchive } = await import("../../scripts/build-screen-helper.mjs");
  const archive = join(folder, "driver.tar.gz");
  expect(await isDriverArchive(archive)).toBe(false);
  writeFileSync(archive, "the driver");
  const checksum = createHash("sha256").update("the driver").digest("hex");
  expect(await isDriverArchive(archive, checksum)).toBe(true);
  expect(await isDriverArchive(archive)).toBe(false);
  writeFileSync(archive, "the driver, changed");
  expect(await isDriverArchive(archive, checksum)).toBe(false);
});

test("a helper app without either of its programs stops the build and names the missing one", async () => {
  const { requireScreenHelper } = await import("../../scripts/build-screen-helper.mjs");
  const programs = join(folder, "Contents", "MacOS");
  mkdirSync(programs, { recursive: true });
  const missing = (name: string) => `The screen helper is missing ${join(programs, name)}.`;
  expect(() => requireScreenHelper(folder)).toThrow(missing("mahoraga-screen"));
  writeFileSync(join(programs, "mahoraga-screen"), "");
  expect(() => requireScreenHelper(folder)).toThrow(missing("cua-driver"));
  writeFileSync(join(programs, "cua-driver"), "");
  expect(() => requireScreenHelper(folder)).not.toThrow();
});
