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
import type { FileEntry, SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { markPiSessionFileExists, piSessionFileExists } from "./compat/pi-session-entries.js";
import { cannotSave, CHANGED_MEANWHILE } from "./disk-errors.js";
import { fillGaps, takeUnreadable } from "./session-history.js";
import { sessionIdIn } from "./session-schema.js";

/**
 * Pi keeps an entry that it could not save and never tries again, so later ones point to a parent
 * that is not in the file. Here it is saved again, in its place, with the next entry, when the
 * thread is closed and when the app ends.
 */

interface Waiting {
  readonly file: string;
  /** A late one comes when nobody goes on with this thread any more. */
  readonly save: (late?: boolean) => void;
}
const unsaved = new Map<SessionManager, Waiting>();
const kept = new WeakSet<SessionManager>();
process.once("exit", () => {
  for (const manager of [...unsaved.keys()]) closeSaving(manager);
});

/**
 * Who holds a thread right now. This process gives its leases back when it quits, and saves what
 * waits after that. Then another one can have had the thread in between.
 */
export type SessionHolder = (sessionFile: string) => "us" | "released" | "nobody" | "other";

/** Every thread passes here before anything is added to it, also one that Pi opens itself. */
export function makeReady(manager: SessionManager, holder?: SessionHolder): void {
  closeOthers(manager.getSessionFile(), manager);
  fillGaps(manager);
  keepUnsavedEntries(manager, holder);
}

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
  /** The file as it was left. Undefined when that could not be read. */
  let left: FileState | "none" | undefined;
  let leftTo: ReturnType<SessionHolder> | undefined;
  const saveWaiting = (file: string, late = false) => {
    const heldBy = holder?.(file);
    if (heldBy === "other" || (heldBy === "nobody" && leftTo !== "nobody")) {
      throw new Error(CHANGED_MEANWHILE);
    }
    const handle = openAsLeft(file, left);
    try {
      const from = fstatSync(handle).size;
      // The last entry decides what is shown of a thread. So what comes late must not follow anything
      // that was said since. Only a line end can be there, from opening the file.
      // And as long as not even our header is there, nothing tells that the file became this thread's.
      const headerWaits = waiting[0]?.type === "session";
      if (late || headerWaits || heldBy === "nobody" || heldBy === "released") {
        const since = left === "none" ? 0 : left?.size;
        if (since === undefined || readFrom(handle, since).trim() !== "") {
          throw new Error(CHANGED_MEANWHILE);
        }
      }
      const id = sessionIdIn(handle);
      if (id !== manager.getSessionId() && !(headerWaits && id === undefined)) {
        throw new Error(CHANGED_MEANWHILE);
      }
      const lines = waiting.map((entry) => `${JSON.stringify(entry)}\n`).join("");
      try {
        appendFileSync(handle, endsLine(handle) ? lines : `\n${lines}`);
      } catch (error) {
        // Half an entry stays: someone else can have written behind it. The next one begins anew.
        waiting = missingOf(waiting, () => readFrom(handle, from));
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
    unsaved.set(manager, { file, save: (late) => saveWaiting(file, late) });
  };

  manager._persist = (entry) => {
    try {
      save(entry);
    } catch (error) {
      // Pi ends the run here, and would forget the results of the steps beside this one. So it is
      // only kept, and the model's answer, which comes next, ends the run.
      const isResult = entry.type === "message" && entry.message.role === "toolResult";
      if (!isResult || !unsaved.has(manager)) throw error;
    }
  };

  const save = (entry: SessionEntry) => {
    const file = manager.getSessionFile();
    if (!file) return persist(entry);
    const waitsIn = unsaved.get(manager)?.file;
    if (waitsIn !== undefined && waitsIn !== file) closeSaving(manager);
    const before = takeUnreadable(manager, entry);
    if (unsaved.has(manager) || before.length > 0) {
      const waits = [...(unsaved.has(manager) ? waiting : []), ...before];
      waitFor(file, waits);
      JSON.stringify(entry); // Throws for a mistake in it, which must not keep the others waiting.
      waitFor(file, [...waits, entry]);
      return saveWaiting(file);
    }
    const appends = piSessionFileExists(manager);
    let from: number | undefined;
    try {
      from = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
      persist(entry);
    } catch (error) {
      if (typeof (error as NodeJS.ErrnoException).code !== "string") throw error;
      const header = manager.getHeader();
      const all = appends || !header ? [entry] : [header, ...manager.getEntries()];
      markPiSessionFileExists(manager);
      waitFor(file, from === undefined ? all : missingOf(all, () => readAt(file, from!)));
      throw cannotSave(error);
    }
  };
}

/** Whether this open thread has something that is not in its file, so that the file tells less. */
export function hasUnsavedEntries(manager: SessionManager): boolean {
  return unsaved.has(manager);
}

/** Saves what waits, if anything does. Throws in plain words while that still fails. */
export function saveUnsavedEntries(manager: SessionManager): void {
  unsaved.get(manager)?.save();
}

/** Only one open copy of a thread can have something that waits: the one that is gone on with. */
export function closeOthers(file: string | undefined, but?: SessionManager): void {
  for (const [manager, waiting] of [...unsaved]) {
    if (waiting.file === file && manager !== but) closeSaving(manager);
  }
}

/** The last try for a thread that is closed. What still cannot be saved is lost. */
export function closeSaving(manager: SessionManager): void {
  const waiting = unsaved.get(manager);
  if (!waiting) return;
  unsaved.delete(manager);
  try {
    waiting.save(true);
  } catch (error) {
    console.warn("[pi-sdk-driver] the end of a session was not saved:", error);
  }
}

/**
 * The entries that are not whole in what was written since. Another program can have added some. When
 * that cannot be read, all of them: one that is there twice is read once.
 */
function missingOf(entries: readonly FileEntry[], written: () => string): FileEntry[] {
  let lines: ReadonlySet<string>;
  try {
    lines = new Set(written().split("\n"));
  } catch {
    return [...entries];
  }
  const first = entries.findIndex((entry) => !lines.has(JSON.stringify(entry)));
  return first === -1 ? [] : entries.slice(first);
}

interface FileState {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  /** Its last bytes, by which a file that was written anew is noticed. None if they were not read. */
  readonly end: Buffer;
}
const KNOWN_END = 4096;

function stateOf(handle: number): FileState {
  const { dev, ino, size } = fstatSync(handle);
  const from = Math.max(0, size - KNOWN_END);
  let end: Buffer = Buffer.alloc(0);
  try {
    end = bytesOf(handle, from, size - from);
  } catch {}
  return { dev, ino, size, end };
}

function stateAt(file: string): FileState | "none" | undefined {
  try {
    const stats = statSync(file, { throwIfNoEntry: false });
    if (!stats) return "none";
    // With too many open files, this much is still known.
    const { dev, ino, size } = stats;
    try {
      return withFile(file, stateOf);
    } catch {
      return { dev, ino, size, end: Buffer.alloc(0) };
    }
  } catch {
    return undefined;
  }
}

function isSameFile(file: string, { dev, ino }: Pick<FileState, "dev" | "ino">): boolean {
  const now = statSync(file, { throwIfNoEntry: false });
  return now?.dev === dev && now.ino === ino;
}

/** Opens a file for adding to it, if it still begins with all that it had when it was left. */
function openAsLeft(file: string, left: FileState | "none" | undefined): number {
  let handle: number;
  try {
    const create = constants.O_CREAT | constants.O_EXCL;
    handle = openSync(
      file,
      constants.O_RDWR | constants.O_APPEND | (left === "none" ? create : 0),
      0o666,
    );
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    // It is gone, or there is one now.
    throw code === "ENOENT" || code === "EEXIST"
      ? new Error(CHANGED_MEANWHILE, { cause: error })
      : cannotSave(error);
  }
  if (left === "none" || left === undefined) return handle;
  try {
    const { size, end } = left;
    const now = fstatSync(handle);
    if (
      now.dev === left.dev &&
      now.ino === left.ino &&
      now.size >= size &&
      bytesOf(handle, size - end.length, end.length).equals(end)
    )
      return handle;
    throw new Error(CHANGED_MEANWHILE);
  } catch (error) {
    closeSync(handle);
    throw error;
  }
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
