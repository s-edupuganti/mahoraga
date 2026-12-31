import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

function driver(bytes: string) {
  return {
    version: "test",
    archive: "driver.tar.gz",
    url: "https://example.invalid/driver.tar.gz",
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

function answer(bytes: string, status = 200) {
  return () => Promise.resolve(new Response(bytes, { status }));
}

test("a downloaded driver is kept only when it matches the pinned checksum", async () => {
  const { driverArchive } = await import("../../scripts/build-screen-helper.mjs");
  const cached = join(folder, "cache", "driver.tar.gz");
  const pinned = driver("the driver");
  await expect(
    driverArchive({ cached, driver: pinned, download: answer("another file") }),
  ).rejects.toThrow("does not match its pinned checksum");
  expect(existsSync(cached)).toBe(false);
  expect(await driverArchive({ cached, driver: pinned, download: answer("the driver") })).toBe(
    cached,
  );
  expect(readFileSync(cached, "utf8")).toBe("the driver");
  const offline = () => Promise.reject(new TypeError("fetch failed"));
  expect(await driverArchive({ cached, driver: pinned, download: offline })).toBe(cached);
});

test("without the driver and without a network the build says what is missing and where", async () => {
  const { driverArchive } = await import("../../scripts/build-screen-helper.mjs");
  const cached = join(folder, "cache", "driver.tar.gz");
  const pinned = driver("the driver");
  const offline = () => Promise.reject(new TypeError("fetch failed"));
  const words = `The screen driver driver.tar.gz is not in ${join(folder, "cache")}`;
  await expect(driverArchive({ cached, driver: pinned, download: offline })).rejects.toThrow(
    `${words}, and it could not be downloaded from ${pinned.url}: fetch failed.`,
  );
  await expect(
    driverArchive({ cached, driver: pinned, download: answer("", 404) }),
  ).rejects.toThrow(`${words}, and ${pinned.url} answered 404.`);
});

test("the helper that is there stays when the driver cannot be had", async () => {
  const { buildScreenHelper } = await import("../../scripts/build-screen-helper.mjs");
  const program = join(folder, "Contents", "MacOS", "mahoraga-screen");
  mkdirSync(join(folder, "Contents", "MacOS"), { recursive: true });
  writeFileSync(program, "the helper from the build before");
  await expect(
    buildScreenHelper({ app: folder, findDriver: () => Promise.reject(new Error("no driver")) }),
  ).rejects.toThrow("no driver");
  expect(readFileSync(program, "utf8")).toBe("the helper from the build before");
});
