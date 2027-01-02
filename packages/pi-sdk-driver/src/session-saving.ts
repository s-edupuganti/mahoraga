import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  statSync,
} from "node:fs";
import { dirname } from "node:path";
import type { FileEntry, SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import {
  keepPiEntriesThatFail,
  markPiSessionFileExists,
  piSessionFileExists,
} from "./compat/pi-session-entries.js";
import { cannotSave, cannotSaveAnew, CHANGED_MEANWHILE } from "./disk-errors.js";
import { fillGaps, takeUnreadable, wholeThread } from "./session-history.js";
import { sessionIdIn } from "./session-schema.js";

/**
 * Pi never tries again to save an entry that it could not save. Here it stays in the open thread and is
 * saved again, in its place, with the next entry, when the thread is closed and when the app ends.
 *
 * When the file was deleted from outside, Pi would begin a new one with the next entry alone, and
 * nobody could open that. So all of the thread is saved in a new file, as this app still has it, once
 * something is said in it again. Until then the file stays deleted, for a person can have meant that.
 */

interface Waiting {
  readonly file: string;
  /** All of the thread waits, because its file was deleted. */
  readonly isAnew: boolean;
  /** A late one comes when nobody goes on with this thread any more. */
  readonly save: (late?: boolean) => void;
}
const unsaved = new Map<SessionManager, Waiting>();
const kept = new WeakSet<SessionManager>();
/** Nobody goes on with these, so a deleted file does not come back for them. */
const closed = new WeakSet<SessionManager>();
process.once("exit", () => {
  for (const manager of [...unsaved.keys()]) closeSaving(manager);
});

/**
 * Who holds a thread right now. This process gives its leases back when it quits, and saves what
 * waits after that. Then another one can have had the thread in between. With `again`, a lease of ours
 * that was deleted together with the thread is put back first.
 */
export type SessionHolder = (
  sessionFile: string,
  again?: boolean,
) => "us" | "released" | "nobody" | "other";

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
  keepPiEntriesThatFail(manager);
  const persist = manager._persist.bind(manager);
  let waiting: FileEntry[] = [];
  /** The file as it was left. Undefined when that could not be read. */
  let left: FileState | "none" | undefined;
  let leftTo: ReturnType<SessionHolder> | undefined;
  let isAnew = false;
  const saveWaiting = (file: string, late = false) => {
    if (!late && left !== "none" && isMissing(file)) waitForNewFile(file);
    const plain = isAnew ? cannotSaveAnew : cannotSave;
    try {
      if (left === "none") mkdirSync(dirname(file), { recursive: true });
    } catch (error) {
      throw plain(error);
    }
    const heldBy = holder?.(file, isAnew && !late);
    if (heldBy === "other" || (heldBy === "nobody" && leftTo !== "nobody")) {
      throw new Error(CHANGED_MEANWHILE);
    }
    const handle = openAsLeft(file, left, plain);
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
        throw plain(error);
      }
      if (!isSameFile(file, fstatSync(handle))) throw new Error(CHANGED_MEANWHILE);
    } finally {
      closeSync(handle);
    }
    waiting = [];
    unsaved.delete(manager);
  };

  const wait = (file: string, entries: FileEntry[]) => {
    waiting = entries;
    unsaved.set(manager, { file, isAnew, save: (late) => saveWaiting(file, late) });
  };

  const waitFor = (file: string, entries: FileEntry[]) => {
    if (!unsaved.has(manager)) {
      left = stateAt(file);
      leftTo = holder?.(file);
      isAnew = false;
    }
    wait(file, entries);
  };

  /** The lease can be gone with the file. As for a new thread, nothing may be there then. */
  const waitForNewFile = (file: string) => {
    left = "none";
    leftTo = "nobody";
    isAnew = true;
    wait(file, wholeThread(manager));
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
    if (waitsIn !== undefined && waitsIn !== file) saveLast(manager);
    const appends = piSessionFileExists(manager);
    if (appends && !unsaved.has(manager) && isMissing(file)) {
      // Nobody says these, such as the note that a cache was kept warm. Pi has them, so they are saved
      // once something is said.
      if (entry.type !== "message") return;
      if (closed.has(manager)) {
        console.warn("[pi-sdk-driver] the end of a closed session was not saved: its file is gone");
        return;
      }
      JSON.stringify(entry); // Throws for a mistake in it.
      waitForNewFile(file);
      return saveWaiting(file);
    }
    const before = takeUnreadable(manager, entry);
    if (unsaved.has(manager) || before.length > 0 || (appends && isReplaced(file, manager))) {
      const waits = [...(unsaved.has(manager) ? waiting : []), ...before];
      waitFor(file, waits);
      JSON.stringify(entry); // Throws for a mistake in it, which must not keep the others waiting.
      waitFor(file, [...waits, entry]);
      return saveWaiting(file);
    }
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

/** Whether the file of this open thread was deleted from outside, and no whole one is there yet. */
export function isFileDeleted(manager: SessionManager): boolean {
  const file = manager.getSessionFile();
  return unsaved.get(manager)?.isAnew || (file !== undefined && isMissing(file));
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

/** From now on a deleted file does not come back for this thread, whatever its last run still says. */
export function markClosed(manager: SessionManager): void {
  closed.add(manager);
}

/** The last try for a thread that is closed. What still cannot be saved is lost. */
export function closeSaving(manager: SessionManager): boolean {
  markClosed(manager);
  return saveLast(manager);
}

/** The same, and nothing of this session is saved any more, whatever still goes on in it. */
export function stopSaving(manager: SessionManager): void {
  closeSaving(manager);
  manager._persist = () => undefined;
}

/** For a thread that somebody else has now: also what waits is not saved any more. */
export function giveUpSaving(manager: SessionManager): void {
  unsaved.delete(manager);
  stopSaving(manager);
}

/**
 * The same while the app quits. What could not be saved still gets its last try when the process
 * ends, for that one notices when anybody else had the thread in between.
 */
export function stopSavingAtQuit(manager: SessionManager): void {
  const waiting = unsaved.get(manager);
  const isSaved = closeSaving(manager);
  stopSaving(manager);
  if (waiting && !isSaved) unsaved.set(manager, waiting);
}

/** Answers whether nothing waits any more. */
function saveLast(manager: SessionManager): boolean {
  const waiting = unsaved.get(manager);
  if (!waiting) return true;
  unsaved.delete(manager);
  try {
    waiting.save(true);
    return true;
  } catch (error) {
    console.warn("[pi-sdk-driver] the end of a session was not saved:", error);
    return false;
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

/** Only when that is certain. A folder that cannot be looked into tells nothing. */
function isMissing(file: string): boolean {
  try {
    return statSync(file, { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
}

/** Whether something else is in place of the thread's file. When that cannot be read, saving tells. */
function isReplaced(file: string, manager: SessionManager): boolean {
  try {
    return withFile(file, sessionIdIn) !== manager.getSessionId();
  } catch {
    return false;
  }
}

function isSameFile(file: string, { dev, ino }: Pick<FileState, "dev" | "ino">): boolean {
  const now = statSync(file, { throwIfNoEntry: false });
  return now?.dev === dev && now.ino === ino;
}

/** Opens a file for adding to it, if it still begins with all that it had when it was left. */
function openAsLeft(
  file: string,
  left: FileState | "none" | undefined,
  plain: (error: unknown) => unknown,
): number {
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
      : plain(error);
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
