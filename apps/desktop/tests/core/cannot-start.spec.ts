import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, readlink, symlink, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { launchDesktop, makeUserDataDir, spawnDesktopProcess } from "../helpers/electron-app";
import { smallDisk } from "../helpers/small-disk";

const NO_ROOM = {
  title: "Mahoraga cannot start because there is no room on the disk",
  content: "Nothing was lost. Make some room on the disk, then open Mahoraga again.",
};

/** Starts a copy that is expected to end by itself, and gives the messages it wanted to show. */
async function startAndEnd(userDataDir: string): Promise<unknown[]> {
  const own = await mkdtemp(join(tmpdir(), "cannot-start-"));
  const said = join(own, "said.jsonl");
  const preload = join(own, "preload.cjs");
  await writeFile(said, "");
  // No real message may open in front of the person.
  await writeFile(
    preload,
    `require("electron").dialog.showErrorBox = (title, content) =>
      require("node:fs").appendFileSync(${JSON.stringify(said)}, JSON.stringify({ title, content }) + "\\n");`,
  );
  const child = await spawnDesktopProcess(userDataDir, {
    agentDir: join(own, "agent"),
    testMode: "background",
    preload,
  });
  const ended = once(child, "exit");
  const limit = setTimeout(() => child.kill("SIGKILL"), 20_000);
  expect(await ended, "It ends by itself").toEqual([0, null]);
  clearTimeout(limit);
  return (await readFile(said, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as unknown);
}

test("a start on a full disk says that there is no room, and ends", async () => {
  test.skip(process.platform !== "darwin", "Uses a small disk image");
  const disk = await smallDisk();
  try {
    const userDataDir = join(disk.at, "app");
    await mkdir(userDataDir);
    disk.fill();
    expect(await startAndEnd(userDataDir)).toEqual([NO_ROOM]);
    // The first start of all has no folder yet.
    expect(await startAndEnd(join(disk.at, "first"))).toEqual([NO_ROOM]);
  } finally {
    disk.close();
  }
});

test("a start in a folder that cannot be changed names the folder, and ends", async () => {
  const userDataDir = await makeUserDataDir();
  await chmod(userDataDir, 0o555);
  try {
    expect(await startAndEnd(userDataDir)).toEqual([
      {
        title: "Mahoraga cannot start because it cannot change its own folder",
        content: `Nothing was lost. Allow changes to this folder, then open Mahoraga again:\n\n${userDataDir}`,
      },
    ]);
  } finally {
    await chmod(userDataDir, 0o755);
  }
});

test("a second start tells the copy that runs, without a message", async () => {
  const userDataDir = await makeUserDataDir();
  const first = await launchDesktop(userDataDir, { testMode: "background" });
  try {
    await first.firstWindow();
    await first.electronApp.evaluate(({ app }) => {
      app.once("second-instance", () => app.setName("Was told"));
    });
    // Nothing could be written here either, so only the copy that runs keeps the message away.
    await chmod(userDataDir, 0o555);
    expect(await startAndEnd(userDataDir)).toEqual([]);
    await expect.poll(() => first.electronApp.evaluate(({ app }) => app.name)).toBe("Was told");
  } finally {
    await chmod(userDataDir, 0o755);
    await first.close();
  }
});

test("the lock that a crash left behind does not stop a start", async () => {
  const userDataDir = await makeUserDataDir();
  const lock = join(userDataDir, "SingletonLock");
  await symlink(`${hostname()}-${spawnSync(process.execPath, ["-e", ""]).pid}`, lock);
  const app = await launchDesktop(userDataDir, { testMode: "background" });
  try {
    await app.firstWindow();
    expect(await readlink(lock)).toMatch(
      new RegExp(`-${await app.electronApp.evaluate(() => process.pid)}$`),
    );
  } finally {
    await app.close();
  }
});
