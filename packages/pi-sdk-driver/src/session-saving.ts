import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readSync,
  statSync,
} from "node:fs";
import type { FileEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { markPiSessionFileExists, piSessionFileExists } from "./compat/pi-session-entries.js";
import { cannotSave, CHANGED_MEANWHILE } from "./disk-errors.js";
import { takeUnreadable } from "./session-history.js";
import { sessionIdIn } from "./session-schema.js";

/**
 * Pi keeps an entry that it could not save and never tries again, so later ones point to a parent
 * that is not in the file. Here it is saved again, in its place, with the next entry, when the
 * thread is closed and when the app ends.
 */

const unsaved = new Map<SessionManager, () => void>();
const kept = new WeakSet<SessionManager>();
process.once("exit", () => {
  for (const manager of [...unsaved.keys()]) closeSaving(manager);
});

/** Whether this process holds a thread right now. */
export type SessionHolder = (sessionFile: string) => "us" | "nobody" | "other";

/**
 * Makes this open thread save again what it could not save. That can be much later, so it happens
 * only in the same file, with the same session, and while this process still holds it. A new thread
 * can have no lease, because there was no room for that either. Then nothing at all may have changed.
 */
export function keepUnsavedEntries(manager: SessionManager, holder?: SessionHolder): void {
  if (kept.has(manager)) return;
  kept.add(manager);
  const persist = manager._persist.bind(manager);
  let waiting: FileEntry[] = [];
  let waitingFile: string | undefined;
  /** The file as it was left. Undefined when there was none. */
  let left: FileState | undefined;
  let leftTo: ReturnType<SessionHolder> | undefined;
  const saveWaiting = (file: string) => {
    const heldBy = holder?.(file);
    if (heldBy === "other" || (heldBy === "nobody" && leftTo !== "nobody")) {
      throw new Error(CHANGED_MEANWHILE);
    }
    const handle = openAsLeft(file, left);
    try {
      const from = fstatSync(handle).size;
      if (heldBy === "nobody" && from !== (left?.size ?? 0)) throw new Error(CHANGED_MEANWHILE);
      // Before the first entry is there, the header waits too.
      if (waiting[0]?.type !== "session" && sessionIdIn(handle) !== manager.getSessionId()) {
        throw new Error(CHANGED_MEANWHILE);
      }
      const lines = waiting.map((entry) => `${JSON.stringify(entry)}\n`).join("");
      try {
        appendFileSync(handle, endsLine(handle) ? lines : `\n${lines}`);
      } catch (error) {
        // Half an entry stays: someone else can have written behind it. The next one begins anew.
        waiting = notIn(readFrom(handle, from), waiting);
        left = stateOf(handle);
        throw cannotSave(error);
      }
      if (!isSameFile(file, fstatSync(handle))) throw new Error(CHANGED_MEANWHILE);
    } finally {
      closeSync(handle);
    }
    waiting = [];
    unsaved.delete(manager);
  };

  const waitFor = (file: string, entries: FileEntry[]) => {
    if (!unsaved.has(manager)) {
      left = stateAt(file);
      leftTo = holder?.(file);
    }
    waiting = entries;
    waitingFile = file;
    unsaved.set(manager, () => saveWaiting(file));
  };

  manager._persist = (entry) => {
    const file = manager.getSessionFile();
    if (!file) return persist(entry);
    if (unsaved.has(manager) && file !== waitingFile) closeSaving(manager);
    const before = takeUnreadable(manager, entry);
    if (unsaved.has(manager) || before.length > 0) {
      waitFor(file, [...waiting, ...before, entry]);
      return saveWaiting(file);
    }
    const appends = piSessionFileExists(manager);
    const from = stateAt(file)?.size ?? 0;
    try {
      persist(entry);
    } catch (error) {
      const words = cannotSave(error);
      if (words === error) throw error;
      const header = manager.getHeader();
      const all = appends || !header ? [entry] : [header, ...manager.getEntries()];
      markPiSessionFileExists(manager);
      waitFor(file, notIn(readAt(file, from), all));
      throw words;
    }
  };
}

/** Whether something in this open thread is not saved yet. */
export function hasUnsavedEntries(manager: SessionManager): boolean {
  return unsaved.has(manager);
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

/** The entries that are not whole in what was written since. Another program can have added some. */
function notIn(written: string, entries: readonly FileEntry[]): FileEntry[] {
  const lines = new Set(written.split("\n"));
  const first = entries.findIndex((entry) => !lines.has(JSON.stringify(entry)));
  return first === -1 ? [] : entries.slice(first);
}

interface FileState {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  /** Its last bytes, by which a file that was written anew is noticed. */
  readonly end: Buffer;
}
const KNOWN_END = 4096;

function stateOf(handle: number): FileState {
  const { dev, ino, size } = fstatSync(handle);
  const from = Math.max(0, size - KNOWN_END);
  return { dev, ino, size, end: bytesOf(handle, from, size - from) };
}

function stateAt(file: string): FileState | undefined {
  return existsSync(file) ? withFile(file, stateOf) : undefined;
}

function isSameFile(file: string, { dev, ino }: Pick<FileState, "dev" | "ino">): boolean {
  const now = statSync(file, { throwIfNoEntry: false });
  return now?.dev === dev && now.ino === ino;
}

/** Opens a file for adding to it, if it still begins with all that it had when it was left. */
function openAsLeft(file: string, left: FileState | undefined): number {
  let handle: number;
  try {
    const create = constants.O_CREAT | constants.O_EXCL;
    handle = openSync(file, constants.O_RDWR | constants.O_APPEND | (left ? 0 : create), 0o666);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    // It is gone, or there is one now.
    throw code === "ENOENT" || code === "EEXIST"
      ? new Error(CHANGED_MEANWHILE, { cause: error })
      : cannotSave(error);
  }
  if (!left) return handle;
  const { size, end } = left;
  const now = fstatSync(handle);
  if (
    now.dev === left.dev &&
    now.ino === left.ino &&
    now.size >= size &&
    bytesOf(handle, size - end.length, end.length).equals(end)
  )
    return handle;
  closeSync(handle);
  throw new Error(CHANGED_MEANWHILE);
}

function withFile<T>(file: string, read: (handle: number) => T): T {
  const handle = openSync(file, "r");
  try {
    return read(handle);
  } finally {
    closeSync(handle);
  }
}

function bytesOf(handle: number, position: number, length: number): Buffer {
  const bytes = Buffer.alloc(length);
  return bytes.subarray(0, length === 0 ? 0 : readSync(handle, bytes, 0, length, position));
}

function readFrom(handle: number, from: number): string {
  return bytesOf(handle, from, Math.max(0, fstatSync(handle).size - from)).toString("utf8");
}

function readAt(file: string, from: number): string {
  return existsSync(file) ? withFile(file, (handle) => readFrom(handle, from)) : "";
}

function endsLine(handle: number): boolean {
  const { size } = fstatSync(handle);
  return size === 0 || readFrom(handle, size - 1) === "\n";
}
