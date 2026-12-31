// Temporary folders for tests, which go again at the end of the process that made them, once their
// tests have passed. A failed test keeps its folders, because people look into them. A run that is
// killed leaves its folders too. PI_APP_TEST_KEEP_FOLDERS=1 keeps all of them.
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { renameSync, rmdirSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

/** The folders this process made itself, by path, each with what tells it from any other one. */
const made = new Map();

/** The disk, the number and the time a folder was made. The number alone can go to a new folder once
 * the old one is gone. */
function identify(path) {
  const stats = lstatSync(path, { bigint: true });
  if (!stats.isDirectory()) throw new Error("it is not a folder");
  if (!stats.birthtimeNs) throw new Error("the system does not know when it was made");
  return [stats.dev, stats.ino, stats.birthtimeNs].join();
}

/** Makes a folder like mkdtemp does, and notes which one it is. Where that is not known, it stays. */
export function makeFolder(prefix) {
  if (!/^[\w.-]*\w-$/.test(prefix)) throw new Error(`Not a name for a temporary folder: ${prefix}`);
  const path = mkdtempSync(join(tmpdir(), prefix));
  failure(() => made.set(path, identify(path)));
  return path;
}

/** Why what is at `at` may not be the folder that was made here as `path`, or nothing when it surely
 * is. */
export function notOurs(path, at = path) {
  const own = made.get(path);
  if (!own) return "it was not made here";
  return failure(() => {
    if (identify(at) !== own) throw new Error("it is another folder");
  });
}

/** Refuses a folder with something mounted on it or in it, and reads nothing below a mount. On a Mac
 * and on Windows, a mount shows in the number of its disk. Elsewhere it can have the same number, so
 * the system's list decides, and a system without that list keeps the folder. */
function refuseMounts(path) {
  if (process.platform === "darwin" || process.platform === "win32") {
    const { dev } = lstatSync(path, { bigint: true });
    const look = (directory) => {
      for (const entry of readdirSync(directory)) {
        const at = join(directory, entry);
        const stats = lstatSync(at, { bigint: true });
        if (stats.dev !== dev) throw new Error("something is mounted in it");
        if (stats.isDirectory()) look(at);
      }
    };
    return look(path);
  }
  const real = realpathSync(path);
  const mounted = readFileSync("/proc/self/mountinfo", "utf8")
    .split("\n")
    .map((line) => line.split(" ")[4] ?? "")
    .map((at) => at.replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8))))
    .some((at) => at === real || at.startsWith(`${real}/`));
  if (mounted) throw new Error("something is mounted in it");
}

/** Why the folder may not be removed, or nothing when it may. `at` is where it is once moved. */
const whyItStays = (path, at = path) =>
  notOurs(path, at) ??
  failure(() => {
    if (realpathSync(dirname(path)) !== realpathSync(tmpdir()))
      throw new Error("it is not in the temporary folder");
    refuseMounts(at);
  });

/**
 * Removes a folder that was made here, with all in it, and otherwise says why not.
 *
 * The system removes by path, and something else can take the place of the folder after any look at
 * it. So the folder first goes into a new one, which only this user can open and whose name nobody
 * was told. What arrived there is looked at again, and only that is removed.
 */
export function removeFolder(path) {
  const refusal = whyItStays(path);
  if (refusal) return refusal;
  let apart;
  let moved;
  let reason = failure(() => {
    apart = mkdtempSync(`${path}-`);
    moved = join(apart, basename(path));
    renameSync(path, moved);
  });
  if (!reason) {
    reason = whyItStays(path, moved) ?? failure(() => rmSync(moved, { recursive: true }));
    if (reason) reason = putBack(moved, path, reason);
  }
  // This works only when it is empty, so what could not go back stays in it.
  failure(() => rmdirSync(apart));
  return reason;
}

/** Does it, and returns why it failed if it did. */
function failure(action) {
  try {
    action();
  } catch (error) {
    return error.message;
  }
}

/** Puts back what may not be removed, and never replaces anything. Returns the reason, and where it
 * is if it could not go back. */
function putBack(moved, path, reason) {
  try {
    if (!lstatSync(moved).isDirectory()) throw new Error("Only a folder can go back safely.");
    // This fails if anything is there by now. The empty folder then gives way to the one that goes
    // back. Windows never replaces a folder, not even an empty one.
    if (process.platform !== "win32") mkdirSync(path);
    renameSync(moved, path);
    return reason;
  } catch {
    const where = `${reason}. It is now in ${moved}`;
    failure(() => writeSync(2, `A temporary folder stays: ${where}\n`));
    return where;
  }
}

export const keepsFolders = () => process.env.PI_APP_TEST_KEEP_FOLDERS === "1";

let folders;
/** For tests that `node --test` runs, each file in a process of its own. When one of its tests
 * fails, all folders of the file stay. In Playwright, use `tests/helpers/temporary-folder.ts`. */
export function temporaryFolder(prefix) {
  if (!folders) {
    folders = [];
    // A process that ends by itself says so first. One that a test cut off with process.exit(0) does
    // not, though its code is 0 as well.
    let done = false;
    process.once("beforeExit", () => (done = true));
    process.once("exit", (code) => {
      if (done && code === 0 && !keepsFolders()) for (const path of folders) removeFolder(path);
    });
  }
  const path = makeFolder(prefix);
  folders.push(path);
  return path;
}
