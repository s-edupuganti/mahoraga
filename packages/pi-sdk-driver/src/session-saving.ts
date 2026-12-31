import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readSync,
  statSync,
} from "node:fs";
import type { FileEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { markPiSessionFileExists, piSessionFileExists } from "./compat/pi-session-entries.js";

/**
 * Pi keeps an entry that it could not save and never tries again, so later ones point to a parent
 * that is not in the file. Here it is saved again, in its place, with the next entry, when the
 * thread is closed and when the app ends.
 */

const NO_ROOM: ReadonlySet<unknown> = new Set(["ENOSPC", "EDQUOT"]);
const NOT_ALLOWED: ReadonlySet<unknown> = new Set(["EACCES", "EPERM", "EROFS"]);

function plainError(error: unknown, noRoom: string, notAllowed: string): unknown {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  const words = NO_ROOM.has(code) ? noRoom : NOT_ALLOWED.has(code) ? notAllowed : undefined;
  return words === undefined ? error : new Error(words, { cause: error });
}

/** Says in plain words why a thread cannot be opened for writing. */
export function cannotGoOn(error: unknown): unknown {
  return plainError(
    error,
    "There is no room left on the disk, so this chat cannot go on. Make some room and try again. Nothing in it was lost.",
    "This chat cannot go on, because its file may not be changed. Nothing in it was lost.",
  );
}

function cannotSave(error: unknown): unknown {
  return plainError(
    error,
    "There is no room left on the disk, so the end of this chat is not saved yet. Make some room: it is saved with your next message.",
    "The end of this chat is not saved yet, because its file may not be changed.",
  );
}

const unsaved = new Map<SessionManager, () => void>();
const kept = new WeakSet<SessionManager>();
process.once("exit", () => {
  for (const manager of [...unsaved.keys()]) closeSaving(manager);
});

/** Makes this open thread save again what it could not save. */
export function keepUnsavedEntries(manager: SessionManager): void {
  if (kept.has(manager)) return;
  kept.add(manager);
  const persist = manager._persist.bind(manager);
  let waiting: FileEntry[] = [];
  let waitingFile: string | undefined;
  const saveWaiting = (file: string) => {
    const from = sizeOf(file);
    const lines = waiting.map((entry) => `${JSON.stringify(entry)}\n`).join("");
    try {
      appendFileSync(file, endsLine(file) ? lines : `\n${lines}`);
    } catch (error) {
      waiting = notIn(readFrom(file, from), waiting);
      throw cannotSave(error);
    }
    waiting = [];
    unsaved.delete(manager);
  };

  manager._persist = (entry) => {
    const file = manager.getSessionFile();
    if (!file) return persist(entry);
    if (unsaved.has(manager)) {
      if (file === waitingFile) {
        waiting.push(entry);
        return saveWaiting(file);
      }
      closeSaving(manager);
    }
    const appends = piSessionFileExists(manager);
    const from = sizeOf(file);
    try {
      persist(entry);
    } catch (error) {
      const words = cannotSave(error);
      if (words === error) throw error;
      const header = manager.getHeader();
      const all = appends || !header ? [entry] : [header, ...manager.getEntries()];
      // Without a file yet, Pi writes the whole thread the next time.
      if (existsSync(file)) {
        markPiSessionFileExists(manager);
        waiting = notIn(readFrom(file, from), all);
        waitingFile = file;
        unsaved.set(manager, () => saveWaiting(file));
      }
      throw words;
    }
  };
}

/** Saves what waits, if anything does. Throws in plain words while that still fails. */
export function saveUnsavedEntries(manager: SessionManager): void {
  unsaved.get(manager)?.();
}

/** The last try for a thread that is closed. What still cannot be saved is lost. */
export function closeSaving(manager: SessionManager): void {
  const save = unsaved.get(manager);
  unsaved.delete(manager);
  try {
    save?.();
  } catch (error) {
    console.warn("[pi-sdk-driver] the end of a session was not saved:", error);
  }
}

/** The entries that are not whole in what was written of them. */
function notIn(written: string, entries: readonly FileEntry[]): FileEntry[] {
  let at = 0;
  const first = entries.findIndex((entry) => {
    const line = JSON.stringify(entry);
    if (written.startsWith("\n", at)) at += 1;
    if (!written.startsWith(line, at)) return true;
    at += line.length;
    return false;
  });
  return first === -1 ? [] : entries.slice(first);
}

function sizeOf(file: string): number {
  return existsSync(file) ? statSync(file).size : 0;
}

function readFrom(file: string, from: number): string {
  const handle = openSync(file, "r");
  try {
    const bytes = Buffer.alloc(Math.max(0, fstatSync(handle).size - from));
    readSync(handle, bytes, 0, bytes.length, from);
    return bytes.toString("utf8");
  } finally {
    closeSync(handle);
  }
}

function endsLine(file: string): boolean {
  const size = sizeOf(file);
  return size === 0 || readFrom(file, size - 1) === "\n";
}
