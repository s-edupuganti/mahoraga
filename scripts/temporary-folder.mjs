// Temporary folders for tests. They are emptied at the end of the process that made them, once their
// tests have passed. A failed test keeps what is in its folders, because people look into them. So
// does a process that is cut off. PI_APP_TEST_KEEP_FOLDERS=1 keeps everything.
import { lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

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

/** Makes a folder like mkdtemp does, and notes which one it is. Where that is not known, it is
 * never emptied. */
export function makeFolder(prefix) {
  if (!/^[\w.-]*\w-$/.test(prefix)) throw new Error(`Not a name for a temporary folder: ${prefix}`);
  const path = mkdtempSync(join(tmpdir(), prefix));
  failure(() => made.set(path, identify(path)));
  return path;
}

/** Does it, and returns why it failed if it did. */
function failure(action) {
  try {
    action();
  } catch (error) {
    return error.message;
  }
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

/** Refuses the current folder when something is mounted in it, and reads nothing below a mount. On a
 * Mac, a mount shows in the number of its disk. Elsewhere it can have the same number, so the
 * system's list decides, and on a system without that list nothing is removed. */
function refuseMounts() {
  if (process.platform === "darwin") {
    const { dev } = lstatSync(".", { bigint: true });
    const look = (directory) => {
      for (const entry of readdirSync(directory)) {
        const at = join(directory, entry);
        const stats = lstatSync(at, { bigint: true });
        if (stats.dev !== dev) throw new Error("something is mounted in it");
        if (stats.isDirectory()) look(at);
      }
    };
    return look(".");
  }
  const here = process.cwd();
  const mounted = readFileSync("/proc/self/mountinfo", "utf8")
    .split("\n")
    .map((line) => line.split(" ")[4] ?? "")
    .map((at) => at.replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8))))
    .some((at) => at === here || at.startsWith(`${here}/`));
  if (mounted) throw new Error("something is mounted in it");
}

/**
 * Removes all that is in a folder that was made here, and otherwise says why not. The empty folder
 * stays, because it could only be removed by its path, and that can lead to another one by then.
 *
 * Something else can take the place of the folder after any look at it. So this goes into the folder
 * first, and looks at where it is. From there on, names without a path lead into that folder alone,
 * whatever is in its old place by then.
 *
 * On Windows nothing is removed, because none of this was ever run there.
 */
export function emptyFolder(path) {
  if (process.platform === "win32") return "nothing is removed on Windows";
  return (
    notOurs(path) ??
    failure(() => {
      const before = process.cwd();
      process.chdir(path);
      try {
        const refusal = notOurs(path, ".");
        if (refusal) throw new Error(refusal);
        if (dirname(process.cwd()) !== realpathSync(tmpdir()))
          throw new Error("it is not in the temporary folder");
        refuseMounts();
        for (const name of readdirSync(".")) rmSync(name, { recursive: true });
      } finally {
        process.chdir(before);
      }
    })
  );
}

export const keepsFolders = () => process.env.PI_APP_TEST_KEEP_FOLDERS === "1";

let folders;
/** For tests that `node --test` runs, each file in a process of its own. When one of its tests
 * fails, all folders of the file stay as they are. In Playwright, use
 * `tests/helpers/temporary-folder.ts`. */
export function temporaryFolder(prefix) {
  if (!folders) {
    folders = [];
    // A process that ends by itself says so first. One that a test cut off with process.exit(0) does
    // not, though its code is 0 as well.
    let done = false;
    process.once("beforeExit", () => (done = true));
    process.once("exit", (code) => {
      if (done && code === 0 && !keepsFolders()) for (const path of folders) emptyFolder(path);
    });
  }
  const path = makeFolder(prefix);
  folders.push(path);
  return path;
}
