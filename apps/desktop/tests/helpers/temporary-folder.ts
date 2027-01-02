import { lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestInfo } from "@playwright/test";

/** The folders this process made itself, by path, each with what tells it from any other one. */
const known = new Map<string, string>();

/** The disk, the number and the time a folder was made. The number alone can go to a new folder once
 * the old one is gone. */
function identify(path: string): string {
  const stats = lstatSync(path, { bigint: true });
  if (!stats.isDirectory()) throw new Error("it is not a folder");
  if (!stats.birthtimeNs) throw new Error("the system does not know when it was made");
  return [stats.dev, stats.ino, stats.birthtimeNs].join();
}

/** Makes a folder like mkdtemp does, and notes which one it is. Where that is not known, it is
 * never emptied. */
export function makeFolder(prefix: string): string {
  if (!/^[\w.-]*\w-$/.test(prefix)) throw new Error(`Not a name for a temporary folder: ${prefix}`);
  const path = mkdtempSync(join(tmpdir(), prefix));
  failure(() => known.set(path, identify(path)));
  return path;
}

/** Does it, and returns why it failed if it did. */
function failure(action: () => void): string | undefined {
  try {
    action();
  } catch (error) {
    return (error as Error).message;
  }
}

/** Why what is at `at` may not be the folder that was made here as `path`, or nothing when it surely
 * is. */
export function notOurs(path: string, at = path): string | undefined {
  const own = known.get(path);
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
    const look = (directory: string) => {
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
    .map((at) =>
      at.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(parseInt(code, 8))),
    )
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
export function emptyFolder(path: string): string | undefined {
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

let made: { readonly path: string; readonly info: TestInfo }[] | undefined;

/** Playwright gives out a test's details until its hooks and fixtures are done, and throws after. */
function isTestRunning(): boolean {
  try {
    return Boolean(test.info());
  } catch {
    return false;
  }
}

/**
 * Makes a temporary folder for the running test. It is emptied at the end of the worker if the test
 * has passed, so a test can use it across restarts and hooks. The empty folder stays. A failed test
 * keeps what is in its folder, also one that was meant to fail, and so does a skipped one. A worker
 * that is interrupted or killed in a test keeps all, and so does one with an error between tests.
 * `PI_APP_TEST_KEEP_FOLDERS=1` keeps everything.
 *
 * Only for Playwright. `node --test` does not tell a process whether a test passed or was skipped.
 *
 * Not for a folder made in `beforeAll`: it would count as the first test's alone, and a later one
 * that fails could lose what is in it. That is what `sharedFolder` is for.
 */
export function temporaryFolder(prefix: string): string {
  const info = test.info();
  if (!made) {
    made = [];
    // After Ctrl+C the worker still ends in the usual way, and also when Playwright itself is killed.
    // But Playwright talks to it between tests, and in the middle of one only to stop it. The signal
    // itself can come too late to be seen.
    let keepsAll = false;
    process.on("message", () => (keepsAll ||= isTestRunning()));
    process.once("disconnect", () => (keepsAll = true));
    // An error between tests fails only the run, and nobody knows which test it came from.
    const onError = () => (keepsAll ||= !isTestRunning());
    process.on("uncaughtException", onError).on("unhandledRejection", onError);
    process.once("exit", () => {
      // A test or hook that was cut off here counts as passed until then, so all stay as they are.
      if (process.env.PI_APP_TEST_KEEP_FOLDERS === "1" || keepsAll || isTestRunning()) return;
      for (const { path, info } of made!)
        if (info.status === "passed" && info.expectedStatus === "passed") emptyFolder(path);
    });
  }
  const path = makeFolder(prefix);
  made.push({ path, info });
  return path;
}

/** Makes a temporary folder that several tests use. Nothing empties it. */
export const sharedFolder = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

const NAMES = ["TMPDIR", "TEMP", "TMP"] as const;
/** Makes `path` the temporary folder of this process and the ones it starts, on each system.
 * Returns how to put back what was there. */
export function useTemporaryFolder(path: string): () => void {
  const before = NAMES.map((name) => [name, process.env[name]] as const);
  for (const name of NAMES) process.env[name] = path;
  return () => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}
