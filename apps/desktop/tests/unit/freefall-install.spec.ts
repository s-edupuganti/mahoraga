import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  FREEFALL_RELEASE,
  createFreefallInstaller,
  freefallInstallerFor,
} from "../../electron/freefall/install";
import { freefallPython } from "../../electron/freefall/host";
import { makeFreefall, packFreefall } from "../helpers/freefall";

test.skip(process.platform !== "darwin", "Freefall is installed only on a Mac");

async function setUp() {
  const home = await mkdtemp(join(tmpdir(), "ffi-"));
  const freefall = await makeFreefall(home);
  await freefall.quit();
  const { bytes, release } = await packFreefall(home, freefall.appPath);
  const applications = join(home, "Applications");
  await mkdir(applications);
  const destination = join(applications, "Freefall.app");
  let asked = 0;
  const installer = (
    answer: () => Response | Promise<Response> = () => new Response(new Uint8Array(bytes)),
    change: { darwin?: number; sha256?: string; bytes?: number } = {},
  ) =>
    createFreefallInstaller({
      release: { url: "https://example.test/Freefall.dmg", ...release, ...change },
      destination,
      darwin: change.darwin ?? 24,
      fetch: () => {
        asked += 1;
        return Promise.resolve(answer());
      },
    });
  return { applications, destination, installer, bytes, asked: () => asked };
}

test("the release is put in Applications whole, and nothing else is left there", async () => {
  const mac = await setUp();
  const installer = mac.installer();
  expect(installer.percent()).toBeUndefined();
  const installing = installer.install();
  expect(installer.percent()).toBe(0);
  await Promise.all([installing, installer.install()]);
  expect(mac.asked()).toBe(1);
  expect(existsSync(freefallPython(mac.destination))).toBe(true);
  expect(await readdir(mac.applications)).toEqual(["Freefall.app"]);
  expect(installer.percent()).toBeUndefined();
});

test("a copy that is already there is never replaced", async () => {
  const mac = await setUp();
  await mkdir(mac.destination);
  await writeFile(join(mac.destination, "theirs"), "");
  await expect(mac.installer().install()).rejects.toThrow("already in Applications");
  expect(mac.asked()).toBe(0);
  expect(await readdir(mac.destination)).toEqual(["theirs"]);
});

test("a copy that arrives during the download is not replaced either", async () => {
  const mac = await setUp();
  const installer = mac.installer(async () => {
    await mkdir(mac.destination);
    await writeFile(join(mac.destination, "theirs"), "");
    return new Response(new Uint8Array(mac.bytes));
  });
  await expect(installer.install()).rejects.toThrow("already in Applications");
  expect(await readdir(mac.applications)).toEqual(["Freefall.app"]);
  expect(await readdir(mac.destination)).toEqual(["theirs"]);
});

test("a file that is not the published one is thrown away", async () => {
  const mac = await setUp();
  const other = new Uint8Array(mac.bytes);
  other[0] = (other[0] ?? 0) ^ 1;
  const wrong = [
    mac.installer(() => new Response(other)),
    mac.installer(() => new Response(new Uint8Array(mac.bytes.subarray(1)))),
    mac.installer(() => new Response(new Uint8Array([...mac.bytes, 0]))),
  ];
  for (const installer of wrong) {
    await expect(installer.install()).rejects.toThrow("not the file Freefall's makers published");
  }
  expect(await readdir(mac.applications)).toEqual([]);
});

test("a failed download says so, and can be tried again", async () => {
  const mac = await setUp();
  let broken = true;
  const installer = mac.installer(() =>
    broken ? new Response("gone", { status: 404 }) : new Response(new Uint8Array(mac.bytes)),
  );
  await expect(installer.install()).rejects.toThrow("the server answered 404");
  expect(await readdir(mac.applications)).toEqual([]);
  broken = false;
  await installer.install();
  expect(existsSync(mac.destination)).toBe(true);
});

test("a Mac too old for Freefall downloads nothing", async () => {
  const mac = await setUp();
  await expect(mac.installer(undefined, { darwin: 22 }).install()).rejects.toThrow("macOS 14");
  expect(mac.asked()).toBe(0);
});

test("an automated run never installs the real Freefall", async () => {
  const fetch = () => Promise.reject(new Error("must not download"));
  for (const env of [{}, { MAHORAGA_FREEFALL_APP: "/nowhere/Freefall.app" }]) {
    const installer = freefallInstallerFor({ env, automated: true, fetch });
    await expect(installer.install()).rejects.toThrow("do not install");
  }
  expect(FREEFALL_RELEASE.url).toMatch(
    /^https:\/\/github\.com\/walidboulanouar\/freefall\/releases\/download\/v0\.3\.2\//,
  );
  expect(FREEFALL_RELEASE.sha256).toMatch(/^[0-9a-f]{64}$/);
});
