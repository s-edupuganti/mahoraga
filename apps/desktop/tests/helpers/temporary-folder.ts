import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestInfo } from "@playwright/test";
import { emptyFolder, keepsFolders, makeFolder } from "../../../../scripts/temporary-folder.mjs";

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
 * that is interrupted or killed in a test keeps all. So does `PI_APP_TEST_KEEP_FOLDERS=1`.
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
    let interrupted = false;
    process.on("message", () => (interrupted ||= isTestRunning()));
    process.once("disconnect", () => (interrupted = true));
    process.once("exit", () => {
      // A test or hook that was cut off here counts as passed until then, so all stay as they are.
      if (keepsFolders() || interrupted || isTestRunning()) return;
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
