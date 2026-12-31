import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import {
  FREEFALL_RELEASE,
  createFreefallInstaller,
  freefallInstallerFor,
} from "../../electron/freefall/install";
import { freefallPython } from "../../electron/freefall/host";
import { detachImages, makeFreefall, packFreefall } from "../helpers/freefall";
import { temporaryFolder } from "../helpers/temporary-folder";

test.skip(process.platform !== "darwin", "Freefall is installed only on a Mac");

const systemFolder = process.env.TMPDIR;
let homes: string[] = [];

test.afterEach(async () => {
  if (systemFolder === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = systemFolder;
  for (const home of homes) await detachImages(home);
  homes = [];
});

async function setUp() {
  const home = temporaryFolder("ffi-");
  homes.push(home);
  // The installer works in the temporary folder. This keeps the image it mounts in the test's own.
  process.env.TMPDIR = home;
  const freefall = await makeFreefall(home);
  await freefall.quit();
  const { bytes, release } = await packFreefall(home, freefall.appPath);
  const applications = join(home, "Applications");
  await mkdir(applications);
  const destination = join(applications, "Freefall.app");
  let asked = 0;
  const installer = (
    answer: () => Response | Promise<Response> = () => new Response(new Uint8Array(bytes)),
    {
      exec,
      darwin = 24,
      ...change
    }: {
      darwin?: number;
      sha256?: string;
      bytes?: number;
      exec?: (file: string, args: readonly string[]) => Promise<unknown>;
    } = {},
  ) =>
    createFreefallInstaller({
      release: { url: "https://example.test/Freefall.dmg", ...release, ...change },
      destination,
      darwin,
      ...(exec ? { exec } : {}),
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

test("a failed copy is what the person reads, even when the image does not unmount either", async () => {
  const mac = await setUp();
  const logged: unknown[][] = [];
  const { error } = console;
  console.error = (...words: unknown[]) => logged.push(words);
  try {
    // Nothing is really mounted here.
    const failing = (...broken: string[]) =>
      mac.installer(undefined, {
        exec: (file, args) => {
          const step = file.endsWith("ditto") ? "copy" : (args[0] ?? "");
          return broken.includes(step)
            ? Promise.reject(new Error(`${step} failed`))
            : Promise.resolve();
        },
      });
    await expect(failing("copy", "detach").install()).rejects.toThrow("copy failed");
    expect(logged).toEqual([[expect.any(String), new Error("detach failed")]]);
    await expect(failing("copy").install()).rejects.toThrow("copy failed");
    await expect(failing("detach").install()).rejects.toThrow("detach failed");
    expect(logged).toHaveLength(1);
  } finally {
    console.error = error;
  }
  expect(await readdir(mac.applications)).toEqual([]);
});

test("only the images in a test's own folder are detached at its end", async () => {
  const exec = promisify(execFile);
  const mount = async (home: string) => {
    const freefall = await makeFreefall(home);
    await freefall.quit();
    await packFreefall(home, freefall.appPath);
    const at = join(home, "mount");
    await mkdir(at);
    const image = join(home, "Freefall-macOS.dmg");
    await exec("/usr/bin/hdiutil", [
      ...["attach", "-quiet", "-nobrowse", "-readonly", "-noautoopen", "-mountpoint", at, image],
    ]);
    return at;
  };
  homes.push(temporaryFolder("ffi-"), temporaryFolder("ffi-"));
  const [mine, other] = [await mount(homes[0]!), await mount(homes[1]!)];
  await detachImages(homes[0]!);
  expect(await readdir(mine)).toEqual([]);
  expect(await readdir(other)).toContain("Freefall.app");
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
