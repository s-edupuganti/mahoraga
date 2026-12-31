// Temporary folders for tests, which go again once the tests that made them have passed.
// A failed test keeps its folders, because people look into them. A run that is killed leaves
// its folders too. PI_APP_TEST_KEEP_FOLDERS=1 keeps all of them.
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync } from "node:fs";
import { readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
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

/** Why this path may not be the folder that was made here, or nothing when it surely is. */
export function notOurs(path) {
  const handle = made.get(path);
  if (handle === undefined) return "it was not made here";
  try {
    const now = lstatSync(path, { bigint: true });
    if (!now.isDirectory()) return "it is not a folder";
    // The numbers alone prove it while the handle is open. The times are there in case they do not.
    const own = fstatSync(handle, { bigint: true });
    const same = ["dev", "ino", "birthtimeNs", "ctimeNs"].every((key) => now[key] === own[key]);
    return same ? undefined : "it is another folder";
  } catch (error) {
    return error.message;
  }
}

/** Whether something is mounted in the folder. On a Mac and on Windows, a mount shows in the number
 * of its disk. Elsewhere it can have the same number, so the system's list decides, and a system
 * without that list keeps the folder. */
function hasMount(path) {
  if (process.platform === "darwin" || process.platform === "win32") return false;
  const real = realpathSync(path);
  return readFileSync("/proc/self/mountinfo", "utf8")
    .split("\n")
    .map((line) => line.split(" ")[4] ?? "")
    .map((at) => at.replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8))))
    .some((at) => at === real || at.startsWith(`${real}/`));
}

/**
 * What is in the folder now, or why it may not be removed. Never follows a link.
 * @returns {{ readonly state: string } | { readonly refusal: string }}
 */
export function inspectFolder({ path, prefix }) {
  try {
    const refusal = notOurs(path);
    if (refusal) return { refusal };
    const name = basename(path);
    if (!name.startsWith(prefix) || name.length !== prefix.length + RANDOM)
      return { refusal: "it has another name" };
    if (realpathSync(dirname(path)) !== realpathSync(tmpdir()))
      return { refusal: "it is not in the temporary folder" };
    const { dev } = lstatSync(path, { bigint: true });
    const entries = [];
    const list = (directory) => {
      for (const entry of readdirSync(directory)) {
        const at = join(directory, entry);
        const stats = lstatSync(at, { bigint: true });
        if (stats.dev !== dev) throw new Error("another disk is mounted in it");
        entries.push([at, stats.ino, stats.size, stats.mtimeNs].join());
        if (stats.isDirectory()) list(at);
      }
    };
    list(path);
    if (hasMount(path)) return { refusal: "something is mounted in it" };
    return { state: entries.sort().join("\n") };
  } catch (error) {
    return { refusal: error.message };
  }
}

/** Removes the folder if it is still as `before` says, and otherwise says why not. */
export function removeFolder(folder, before) {
  const now = inspectFolder(folder);
  const refusal = before.refusal ?? now.refusal;
  if (refusal) return refusal;
  if (now.state !== before.state) return "something still writes to it";
  try {
    // Once more, because looking through a large folder takes a while.
    const other = notOurs(folder.path);
    if (other) return other;
    // Windows does not surely remove a folder that is open.
    releaseFolder(folder);
    rmSync(folder.path, { recursive: true });
  } catch (error) {
    return error.message;
  }
}

/** For the end of a process, where nothing can be awaited. */
export function removeQuietFolders(folders) {
  if (!folders.length) return;
  const before = folders.map(inspectFolder);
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
