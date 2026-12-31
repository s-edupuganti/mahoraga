// Temporary folders for tests, which go again once the tests that made them have passed.
// A failed test keeps its folders, because people look into them. A run that is killed leaves
// its folders too. PI_APP_TEST_KEEP_FOLDERS=1 keeps all of them.
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync } from "node:fs";
import { openSync, readdirSync, readFileSync, realpathSync, renameSync } from "node:fs";
import { rmdirSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

/** The folders this process made itself, by path, each with an open handle on it. While that is open,
 * the system cannot give the number of the folder to another one, even once the folder is gone. */
const made = new Map();
/** mkdtemp adds this many characters of its own. */
const RANDOM = 6;
/** Something that still writes to a folder shows in this time. */
const QUIET_MS = 100;

/** Makes a folder like mkdtemp does, and holds on to it. Where that cannot be done, it stays. */
export function makeFolder(prefix) {
  if (!/^[\w.-]*\w-$/.test(prefix)) throw new Error(`Not a name for a temporary folder: ${prefix}`);
  const path = mkdtempSync(join(tmpdir(), prefix));
  try {
    const { O_RDONLY, O_DIRECTORY = 0, O_NOFOLLOW = 0 } = constants;
    made.set(path, openSync(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW));
  } catch {
    // Without a handle there is no proof, so it is never removed.
  }
  return { path, prefix };
}

/** Lets go of a folder that stays. Without the handle it is never removed any more. */
export function releaseFolder({ path }) {
  const handle = made.get(path);
  if (handle === undefined) return;
  made.delete(path);
  closeSync(handle);
}

/** Why what is at `at` may not be the folder that was made here as `path`, or nothing when it surely
 * is. */
export function notOurs(path, at = path) {
  const handle = made.get(path);
  if (handle === undefined) return "it was not made here";
  try {
    const now = lstatSync(at, { bigint: true });
    if (!now.isDirectory()) return "it is not a folder";
    // The numbers alone prove it while the handle is open. The times are there in case they do not.
    const own = fstatSync(handle, { bigint: true });
    const same = ["dev", "ino", "birthtimeNs", "ctimeNs"].every((key) => now[key] === own[key]);
    return same ? undefined : "it is another folder";
  } catch (error) {
    return error.message;
  }
}

/** Refuses a folder with something mounted on it or in it. On a Mac and on Windows, a mount shows in
 * the number of its disk. Elsewhere it can have the same number, so the system's list decides, and a
 * system without that list keeps the folder. */
function refuseMounts(path) {
  if (process.platform === "darwin" || process.platform === "win32") return;
  const real = realpathSync(path);
  const mounted = readFileSync("/proc/self/mountinfo", "utf8")
    .split("\n")
    .map((line) => line.split(" ")[4] ?? "")
    .map((at) => at.replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8))))
    .some((at) => at === real || at.startsWith(`${real}/`));
  if (mounted) throw new Error("something is mounted in it");
}

/**
 * What is in the folder now, or why it may not be removed. Never follows a link, and reads nothing
 * below a mount. `at` is where the folder is, when it was moved.
 * @returns {{ readonly state: string } | { readonly refusal: string }}
 */
export function inspectFolder({ path, prefix }, at = path) {
  try {
    const refusal = notOurs(path, at);
    if (refusal) return { refusal };
    const name = basename(path);
    if (!name.startsWith(prefix) || name.length !== prefix.length + RANDOM)
      return { refusal: "it has another name" };
    if (realpathSync(dirname(path)) !== realpathSync(tmpdir()))
      return { refusal: "it is not in the temporary folder" };
    refuseMounts(at);
    const { dev, mtimeNs } = lstatSync(at, { bigint: true });
    // Its own time tells of a file that came and went.
    const entries = [String(mtimeNs)];
    const list = (directory) => {
      for (const entry of readdirSync(join(at, directory))) {
        const inner = join(directory, entry);
        const stats = lstatSync(join(at, inner), { bigint: true });
        if (stats.dev !== dev) throw new Error("another disk is mounted in it");
        entries.push([inner, stats.ino, stats.size, stats.mtimeNs].join());
        if (stats.isDirectory()) list(inner);
      }
    };
    list("");
    refuseMounts(at);
    return { state: entries.sort().join("\n") };
  } catch (error) {
    return { refusal: error.message };
  }
}

/**
 * Removes the folder if it is still as `before` says, and otherwise says why not.
 *
 * The system removes by path, and something else can take the place of the folder after any look at
 * it. So the folder first goes into a new one, which only this user can open and whose name nobody
 * was told. What arrived there is looked at again, and only that is removed.
 */
export function removeFolder(folder, before) {
  const { path } = folder;
  const changed = (now) =>
    before.refusal ??
    now.refusal ??
    (now.state === before.state ? undefined : "something still writes to it");
  const refusal = changed(inspectFolder(folder));
  if (refusal) return refusal;
  let apart;
  let moved;
  let reason = failure(() => {
    apart = mkdtempSync(`${path}-`);
    moved = join(apart, basename(path));
    renameSync(path, moved);
  });
  if (!reason) {
    reason =
      changed(inspectFolder(folder, moved)) ??
      failure(() => {
        // Windows does not surely remove a folder that is open.
        releaseFolder(folder);
        rmSync(moved, { recursive: true });
      });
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

/** For the end of a process, where nothing can be awaited. */
export function removeQuietFolders(folders) {
  if (!folders.length) return;
  const before = folders.map((folder) => inspectFolder(folder));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, QUIET_MS);
  folders.forEach((folder, index) => removeFolder(folder, before[index]));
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
      if (done && code === 0 && !keepsFolders()) removeQuietFolders(folders);
    });
  }
  const folder = makeFolder(prefix);
  if (keepsFolders()) releaseFolder(folder);
  else folders.push(folder);
  return folder.path;
}
