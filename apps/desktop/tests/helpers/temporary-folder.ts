import { test, type TestInfo } from "@playwright/test";
import {
  inspectFolder,
  keepsFolders,
  makeFolder,
  releaseFolder,
  removeFolder,
  removeQuietFolders,
  type FolderState,
  type TemporaryFolder,
} from "../../../../scripts/temporary-folder.mjs";

interface Made {
  readonly folder: TemporaryFolder;
  /** The tests that use it. */
  readonly users: TestInfo[];
  /** What was in it once its file was done, and since when. */
  seen?: { readonly state: FolderState; readonly at: number };
}

let made: Made[] | undefined;
const passed = ({ users }: Made) => users.every((info) => info.status === info.expectedStatus);

/** Playwright gives out a test's details until its hooks and fixtures are done, and throws after. */
function isTestRunning(): boolean {
  try {
    return Boolean(test.info());
  } catch {
    return false;
  }
}

/**
 * Makes a temporary folder for the running test. It goes again once the test has passed and its
 * whole file is done, so a test can use it across restarts and hooks. A failed test keeps its
 * folder, and so does a run that is killed. `PI_APP_TEST_KEEP_FOLDERS=1` keeps all.
 *
 * A folder made in `beforeAll` counts as the first test's alone. Say with `sharesFolder` in a
 * `beforeEach` that the other tests use it too, or a later one that fails can lose it.
 */
export function temporaryFolder(prefix: string): string {
  const info = test.info();
  if (!made) {
    made = [];
    process.once("exit", () => {
      // A test or hook that was cut off here counts as passed until then, so all stay.
      if (keepsFolders() || isTestRunning()) return;
      removeQuietFolders(made!.filter(passed).map(({ folder }) => folder));
    });
  }
  made = made.filter((one) => {
    if (one.users[0]!.file === info.file || staysFor(one)) return true;
    // Nobody comes back to it. If it was not removed, it stays for people to look into.
    releaseFolder(one.folder);
    return false;
  });
  const folder = makeFolder(prefix);
  made.push({ folder, users: [info] });
  return folder.path;
}

/** The running test uses this folder too, which `temporaryFolder` made in `beforeAll`: it stays
 * unless this test passes as well. */
export function sharesFolder(path: string): void {
  made?.find(({ folder }) => folder.path === path)?.users.push(test.info());
}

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

/** For a folder of a file that is done: a worker runs one file after the other. Looks at it first,
 * and removes it at a later call if nothing has changed. Returns whether to come back to it. */
function staysFor(one: Made): boolean {
  if (keepsFolders() || !passed(one)) return false;
  if (!one.seen) {
    one.seen = { state: inspectFolder(one.folder), at: performance.now() };
    return true;
  }
  if (performance.now() - one.seen.at < 100) return true;
  removeFolder(one.folder, one.seen.state);
  return false;
}
