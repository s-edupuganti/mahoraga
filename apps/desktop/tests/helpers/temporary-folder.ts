import { test, type TestInfo } from "@playwright/test";
import {
  inspectFolder,
  keepsFolders,
  makeFolder,
  removeFolder,
  removeQuietFolders,
  type FolderState,
  type TemporaryFolder,
} from "../../../../scripts/temporary-folder.mjs";

interface Made {
  readonly folder: TemporaryFolder;
  readonly info: TestInfo;
  /** What was in it once its file was done, and since when. */
  seen?: { readonly state: FolderState; readonly at: number };
}

let made: Made[] | undefined;
const passed = ({ info }: Made) => info.status === info.expectedStatus;

/**
 * Makes a temporary folder for the running test. It goes again once the test has passed and its
 * whole file is done, so a test can use it across restarts and hooks. A failed test keeps its
 * folder, and so does a run that is killed. `PI_APP_TEST_KEEP_FOLDERS=1` keeps all.
 *
 * A folder made in `beforeAll` counts as the first test's alone. If a later test uses it too, make
 * and remove it in the spec.
 */
export function temporaryFolder(prefix: string): string {
  const info = test.info();
  if (!made) {
    made = [];
    process.once("exit", () => {
      // The duration is set when a test has ended. One that was cut off has none, and stays.
      const over = made!.filter((one) => passed(one) && one.info.duration > 0);
      if (!keepsFolders()) removeQuietFolders(over.map(({ folder }) => folder));
    });
  }
  if (!keepsFolders()) made = made.filter((one) => one.info.file === info.file || staysFor(one));
  const folder = makeFolder(prefix);
  made.push({ folder, info });
  return folder.path;
}

/** For a folder of a file that is done: a worker runs one file after the other. Looks at it first,
 * and removes it at a later call if nothing has changed. Returns whether to come back to it. */
function staysFor(one: Made): boolean {
  if (!passed(one)) return false;
  if (!one.seen) {
    one.seen = { state: inspectFolder(one.folder), at: performance.now() };
    return true;
  }
  if (performance.now() - one.seen.at < 100) return true;
  removeFolder(one.folder, one.seen.state);
  return false;
}
