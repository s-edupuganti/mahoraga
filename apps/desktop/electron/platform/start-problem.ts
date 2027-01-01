/** Says why the app cannot start, when it was not given the lock that only one copy can hold. */
import { mkdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/** More than the little room that comes and goes on a disk that is full. */
const TRIAL_BYTES = 1024 * 1024;

export interface StartProblem {
  readonly title: string;
  readonly content: string;
}

/** Nothing when another copy runs, which has come to the front by now, or when nothing is wrong. */
export function findStartProblem(folder: string): StartProblem | undefined {
  // On Windows the lock is not in the folder, so a copy that runs could not be told.
  if (process.platform === "win32" || anotherCopyRuns(folder)) return undefined;
  const code = writeErrorIn(folder);
  if (code === undefined) return undefined;
  if (code === "ENOSPC" || code === "EDQUOT") {
    return {
      title: "Mahoraga cannot start because there is no room on the disk",
      content: "Nothing was lost. Make some room on the disk, then open Mahoraga again.",
    };
  }
  return {
    title: "Mahoraga cannot start because it cannot change its own folder",
    content: `Nothing was lost. Allow changes to this folder, then open Mahoraga again:\n\n${folder}`,
  };
}

/** Chromium's lock is a link to "<name of the computer>-<process>". A crash leaves it behind. */
function anotherCopyRuns(folder: string): boolean {
  try {
    const pid = Number(/-(\d+)$/.exec(readlinkSync(path.join(folder, "SingletonLock")))?.[1]);
    if (!pid || pid === process.pid) return false;
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // It runs, and belongs to someone else.
    return codeOf(error) === "EPERM";
  }
}

function writeErrorIn(folder: string): string | undefined {
  const trial = path.join(folder, "start-check.tmp");
  try {
    mkdirSync(folder, { recursive: true });
    writeFileSync(trial, Buffer.alloc(TRIAL_BYTES));
    return undefined;
  } catch (error) {
    return codeOf(error) ?? "unknown";
  } finally {
    try {
      rmSync(trial, { force: true });
    } catch {
      // The next start uses the same name.
    }
  }
}

function codeOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}
