import { existsSync } from "node:fs";
import { mkdir, readdir, realpath, rename, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  FREEFALL_RELEASE,
  createFreefallInstaller,
  freefallInstallerFor,
} from "../../electron/freefall/install";
import { freefallPython } from "../../electron/freefall/host";
import { detachImages } from "../helpers/disk-images";
import { makeFreefall, packFreefall } from "../helpers/freefall";
import { temporaryFolder, useTemporaryFolder } from "../helpers/temporary-folder";

test.skip(process.platform !== "darwin", "Freefall is installed only on a Mac");

let home: string | undefined;
let putBack: (() => void) | undefined;

test.afterEach(async () => {
  putBack?.();
  const folder = home;
  // Before anything can fail, so that the next test does not get them.
  home = putBack = undefined;
  if (folder) await detachImages(folder);
});

async function setUp() {
  home = temporaryFolder("ffi-");
  // The installer works in the temporary folder. This keeps the image it mounts in the test's own.
  putBack = useTemporaryFolder(home);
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

test.describe("at the end of a test", () => {
  /** What `hdiutil info` says about images, each with the places it is mounted at. */
  const info = (...images: [file: string, ...mounts: string[]][]) =>
    ["framework       : 683", "driver          : 24.6.0"]
      .concat(
        images.flatMap(([file, ...mounts], index) => [
          "================================================",
          `image-path      : ${file}`,
          "image-type      : read-only disk image",
          `/dev/disk${index + 4}\tApple_partition_scheme\t`,
          ...mounts.map((at, part) => `/dev/disk${index + 4}s${part + 1}\tApple_HFS\t${at}`),
        ]),
      )
      .join("\n");
  /** What it detaches, with an `hdiutil` that only says it did. */
  const detached = async (folder: string, stdout: string) => {
    const asked: string[] = [];
    await detachImages(folder, (_file, [verb, ...args]) => {
      if (verb === "detach") asked.push(args.at(-1)!);
      return Promise.resolve({ stdout: verb === "info" ? stdout : "" });
    });
    return asked;
  };

  test("an image is detached although its file is gone and its path leads through a link", async () => {
    const mine = temporaryFolder("ffi-");
    const mount = join(mine, "work/mount");
    await mkdir(mount, { recursive: true });
    const link = join(temporaryFolder("ffi-"), "link");
    await symlink(dirname(mine), link);
    // Neither the file nor its folder is there any more.
    const file = join(link, basename(mine), "gone/Freefall.dmg");
    expect(await detached(mine, info([file, mount]))).toEqual([await realpath(mount)]);
  });

  test("an image is left alone unless all of it is in the test's own folder", async () => {
    const [mine, other] = [temporaryFolder("ffi-"), temporaryFolder("ffi-")];
    const image = "Freefall.dmg";
    await symlink(other, join(mine, "link"));
    const others = info(
      [join(other, image), join(other, "mount")],
      [join(mine, image), join(other, "mount")],
      [join(other, image), join(mine, "mount")],
      [join(mine, image), join(mine, "mount"), "/Volumes/Theirs"],
      // The name of the folder only begins the same.
      [join(`${mine}-2`, image), join(`${mine}-2`, "mount")],
      [join(mine, "link", image), join(mine, "link/mount")],
      // Not mounted, so nothing ties the disk to this test.
      [join(mine, image)],
    );
    expect(await detached(mine, others)).toEqual([]);
  });

  test("nothing is detached in a folder that is no longer the one the test made", async () => {
    const mine = temporaryFolder("ffi-");
    const mounted = info([join(mine, "Freefall.dmg"), join(mine, "mount")]);
    expect(await detached(mine, mounted)).toHaveLength(1);
    await rename(mine, join(temporaryFolder("ffi-"), "moved"));
    await mkdir(mine);
    expect(await detached(mine, mounted)).toEqual([]);
    expect(await detached(dirname(mine), mounted)).toEqual([]);

    // Also when another one takes its place while the list of images is read.
    const next = temporaryFolder("ffi-");
    const asked: string[] = [];
    await detachImages(next, async (_file, [verb]) => {
      asked.push(verb!);
      await rename(next, join(temporaryFolder("ffi-"), "moved"));
      await mkdir(next);
      return { stdout: info([join(next, "Freefall.dmg"), join(next, "mount")]) };
    });
    expect(asked).toEqual(["info"]);
  });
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
