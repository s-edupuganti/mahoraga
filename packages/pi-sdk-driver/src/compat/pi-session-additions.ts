import {
  appendFileSync,
  closeSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  truncateSync,
} from "node:fs";
import { dirname } from "node:path";
import {
  parseSessionEntries,
  SessionManager,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";

/** The session as it is in its file, for reading only: nothing is written, not even a line end. */
export function sessionInMemory(file: string): SessionManager {
  const entries = parseSessionEntries(readFileSync(file, "utf8"));
  const [header] = entries;
  if (header?.type !== "session") return SessionManager.open(file);
  return SessionManager.inMemory(header.cwd, undefined, entries);
}

/**
 * Opens a session to go on with it, also when nothing can be added to its file right now. Pi first
 * ends a last line that was cut off, and fails when there is no room for that one character.
 */
export function openForAdding(file: string): SessionManager {
  try {
    return SessionManager.open(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === undefined) throw error;
    // Pi 1.4 has no public way to go on in a file that it did not open itself.
    return Object.assign(sessionInMemory(file), {
      persist: true,
      sessionFile: file,
      sessionDir: dirname(file),
      flushed: true,
    });
  }
}

/**
 * Whatever `add` appends to the session reaches its file in one write, all of it or nothing. When
 * it does not fit, the open session keeps it, and it is saved in its place, before the next entry.
 * Pi itself would forget it, and the next entry would then follow one that is not in the file.
 * Returns whether something is still not saved.
 */
export function addTogether(session: SessionManager, add: () => void): () => boolean {
  const file = session.getSessionFile()!;
  const persist = session._persist.bind(session);
  let waiting: SessionEntry[] = [];
  let adding = true;
  const save = () => {
    const { size } = statSync(file);
    const lines = waiting.map((entry) => `${JSON.stringify(entry)}\n`).join("");
    try {
      appendFileSync(file, endsLine(file, size) ? lines : `\n${lines}`);
    } catch (error) {
      // Only our own half line goes. If even that fails, the next try ends it with a line end.
      try {
        truncateSync(file, size);
      } catch {}
      throw error;
    }
    waiting = [];
  };
  session._persist = (entry) => {
    // After a move to another file, that one was written from memory and has everything.
    if ((!adding && waiting.length === 0) || session.getSessionFile() !== file) {
      return persist(entry);
    }
    waiting.push(entry);
    if (!adding) save();
  };
  add();
  adding = false;
  try {
    if (waiting.length > 0) save();
  } catch (error) {
    console.warn(`[pi-sdk-driver] ${file} is not up to date yet:`, error);
  }
  return () => waiting.length > 0 && session.getSessionFile() === file;
}

function endsLine(file: string, size: number): boolean {
  const last = Buffer.alloc(1);
  const handle = openSync(file, "r");
  try {
    readSync(handle, last, 0, 1, size - 1);
  } finally {
    closeSync(handle);
  }
  return last.toString() === "\n";
}
