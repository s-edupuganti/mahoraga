import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { parse } from "yaml";

const load = () => import("../../scripts/build-kind.mjs");
const repoDir = resolve(__dirname, "../../../..");
const SWITCH = "MAHORAGA_TEST_BUILD";

async function kindFile(kind: string): Promise<string> {
  const file = join(await mkdtemp(join(tmpdir(), "build-kind-")), "build-kind.txt");
  await writeFile(file, kind);
  return file;
}

test("a test build is packed as a folder only, and the normal build as anything", async () => {
  const { beforePack } = await load();
  const pack = async (kind: string, ...names: string[]) =>
    beforePack({ targets: names.map((name) => ({ name })) }, await kindFile(kind));

  await pack("normal\n", "dmg", "zip");
  await pack("normal\n", "dir");
  await pack("test\n", "dir");
  for (const archive of ["dmg", "zip", "AppImage", "deb", "nsis", "portable"]) {
    await expect(pack("test\n", archive)).rejects.toThrow(`made with --dir and not as ${archive}`);
  }
  await expect(pack("test\n", "dir", "zip")).rejects.toThrow("not as zip");
  await expect(pack("", "zip"), "a package that cannot tell its kind").rejects.toThrow('says ""');
});

test("the kind is read beside the program", async () => {
  const { readBuildKind } = await load();
  for (const [platform, program, resources] of [
    ["darwin", "Mahoraga.app/Contents/MacOS/Mahoraga", "Mahoraga.app/Contents/Resources"],
    ["linux", "opt/Mahoraga/pi-gui", "opt/Mahoraga/resources"],
    ["win32", "win-unpacked/pi-gui.exe", "win-unpacked/resources"],
  ] as const) {
    const folder = await mkdtemp(join(tmpdir(), "build-kind-"));
    await mkdir(dirname(join(folder, program)), { recursive: true });
    await mkdir(join(folder, resources), { recursive: true });
    await writeFile(join(folder, program), "");
    await expect(readBuildKind(join(folder, program), platform)).rejects.toThrow("ENOENT");
    await writeFile(join(folder, resources, "build-kind.txt"), "test\n");
    expect(await readBuildKind(join(folder, program), platform)).toBe("test");
  }
});

test("no release and no packaging command asks for a test build", async () => {
  interface Step {
    readonly name?: string;
    readonly run?: string;
    readonly env?: Readonly<Record<string, string>>;
  }
  // Everything that packages or releases. A new place that names the switch has to be added here.
  const named = execFileSync(
    "git",
    [
      "grep",
      "-l",
      "--untracked",
      SWITCH,
      "--",
      ".github",
      "scripts",
      "*package.json",
      "*.mjs",
      "*.sh",
      "*.yml",
    ],
    { cwd: repoDir, encoding: "utf8" },
  );
  expect(named.trim().split("\n")).toEqual([
    ".github/workflows/ci.yml",
    "apps/desktop/electron.vite.config.mjs",
    "apps/desktop/scripts/build-kind.mjs",
  ]);

  const source = await readFile(join(repoDir, ".github/workflows/ci.yml"), "utf8");
  const workflow = parse(source) as {
    readonly jobs: Readonly<Record<string, { readonly steps?: readonly Step[] }>>;
  };
  const steps = Object.values(workflow.jobs).flatMap((job) => job.steps ?? []);
  const setting = steps.filter((step) => JSON.stringify(step).includes(SWITCH));
  expect(source.split(SWITCH)).toHaveLength(2);
  expect(setting.map(({ name }) => name)).toEqual(["Work a test build through its window"]);
  expect(setting[0]!.env).toEqual({ [SWITCH]: "1" });
  // A folder of its own: the release is staged from `release`.
  expect(setting[0]!.run).toContain(
    "run package:linux:dir -c.directories.output=release-test-build\n",
  );
  expect(setting[0]!.run).not.toContain("release-artifacts");
});
