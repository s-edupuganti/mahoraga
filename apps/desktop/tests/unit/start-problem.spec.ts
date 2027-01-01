import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readdir, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { findStartProblem } from "../../electron/platform/start-problem";

test.skip(process.platform === "win32", "On Windows the lock is not in the folder");

const makeFolder = () => mkdtemp(join(tmpdir(), "start-problem-"));
const lockFor = (folder: string, pid: number | undefined) =>
  symlink(`a-mac.local-${pid}`, join(folder, "SingletonLock"));
/** A process that has ended, as after a crash. */
const gone = () => spawnSync(process.execPath, ["-e", ""]).pid;

for (const [whose, pid, told] of [
  ["a copy that runs", () => process.ppid, false],
  ["a copy of someone else that runs", () => 1, false],
  ["a copy that crashed", gone, true],
  ["this copy, which could not finish it", () => process.pid, true],
  ["nobody", undefined, true],
] as const) {
  test(`a folder that cannot be changed, with the lock of ${whose}, is ${told ? "told" : "not told"}`, async () => {
    const folder = await makeFolder();
    if (pid) await lockFor(folder, pid());
    await chmod(folder, 0o555);
    try {
      const problem = findStartProblem(folder);
      if (told) {
        expect(problem).toEqual({
          title: "Mahoraga cannot start because it cannot change its own folder",
          content: expect.stringContaining(folder),
        });
      } else {
        expect(problem).toBeUndefined();
      }
    } finally {
      await chmod(folder, 0o755);
    }
  });
}

test("a folder that can be changed has no problem, and nothing is left in it", async () => {
  const folder = await makeFolder();
  expect(findStartProblem(folder)).toBeUndefined();
  expect(await readdir(folder)).toEqual([]);
});
