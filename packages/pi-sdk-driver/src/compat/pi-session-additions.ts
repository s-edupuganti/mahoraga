import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  openSync,
  readFileSync,
  readSync,
  writeSync,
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
 * Whatever `add` appends to the session is added to its file together. What does not fit is kept
 * in the open session, and it is saved in its place, before the next entry.
 * Pi itself would forget it, and the next entry would then follow one that is not in the file.
 * Returns whether something is still not saved.
 */
export function addTogether(session: SessionManager, add: () => void): () => boolean {
  const file = session.getSessionFile()!;
  const persist = session._persist.bind(session);
  let waiting: SessionEntry[] = [];
  let adding = true;
  const save = () => {
    const lines = waiting.map((entry) => `${JSON.stringify(entry)}\n`);
    appendLines(file, lines, () => {
      waiting = waiting.slice(1);
    });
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

/** Adds lines to the end of a file, and says of each that it is there as a whole. */
function appendLines(file: string, lines: readonly string[], onAdded: () => void): void {
  const handle = openSync(file, constants.O_RDWR | constants.O_APPEND);
  try {
    const { size } = fstatSync(handle);
    const start = size === 0 || bytesAt(handle, size - 1, 1).toString() === "\n" ? "" : "\n";
    let before = size;
    for (const [index, line] of lines.entries()) {
      const bytes = Buffer.from(index === 0 ? start + line : line);
      let written = 0;
      try {
        while (written < bytes.length) written += writeSync(handle, bytes, written);
      } catch (error) {
        takeBack(handle, before, bytes.subarray(0, written));
        throw error;
      }
      before += written;
      onAdded();
    }
  } finally {
    closeSync(handle);
  }
}

/**
 * Takes away the part of a line that did not fit. Another program can add to the file at any time,
 * so this is done only when nothing else came to it: it grew by just these bytes, and ends in them.
 * Otherwise they stay. Pi skips such a line, and the next one here begins with a line end.
 */
function takeBack(handle: number, before: number, written: Buffer): void {
  try {
    const { size } = fstatSync(handle);
    if (written.length === 0 || size !== before + written.length) return;
    if (bytesAt(handle, before, written.length).equals(written)) ftruncateSync(handle, before);
  } catch (error) {
    console.warn("[pi-sdk-driver] half a line stays in a session:", error);
  }
}

function bytesAt(handle: number, position: number, length: number): Buffer {
  const bytes = Buffer.alloc(length);
  return bytes.subarray(0, readSync(handle, bytes, 0, length, position));
}
