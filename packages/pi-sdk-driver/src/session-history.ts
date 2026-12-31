import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  linkSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {
  type CustomMessageEntry,
  type FileEntry,
  type SessionEntry,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { setPiSessionEntries } from "./compat/pi-session-entries.js";
import { cannotGoOn } from "./session-saving.js";
import { readSessionFileSchemaVersion, RUNTIME_SCHEMA_VERSION } from "./session-schema.js";

/**
 * Opens threads whose file lost something, for example while the disk was full.
 *
 * Pi keeps an entry that it could not save in memory, so the next one names a parent that is not in
 * the file. Pi reads from the last entry to its parent and so on, stops there, and everything before
 * is gone from view. It also skips a line it cannot read, though a whole entry can follow a half one
 * on the same line. Here such a thread gets an entry in place of each lost one, under the lost one's
 * own id, that says so. It exists in memory only: the file is never changed.
 */

const NOT_SAVED = "Not saved";
const LOST = "Something here could not be saved, so a message or a step may be missing.";
const DAMAGED_START =
  "This chat cannot go on, because the start of its file is damaged. The file was left as it is.";
const LOST_UNSURE = `${LOST} It is not certain that what follows belongs right after what comes before.`;

/** What a damaged line still says about an entry that is lost. */
interface Lost {
  readonly id: string;
  readonly parentId: string | null;
}
type Piece = { readonly entry: FileEntry } | { readonly lost: Lost };

/** Pi writes the type first. Inside a string its quotes would be escaped. */
const ENTRY_START =
  /\{"type":"(?:session|message|model_change|thinking_level_change|session_info|usage|label|custom|custom_message|context_edit|compaction|branch_summary)",/g;
const ENTRY_PLACE = /"id":"([^"\\]+)","parentId":(?:"([^"\\]+)"|null)/;
const NEWLINE = 10;

/** The thread in this file for reading only, also when nothing can be written. */
export async function viewSession(file: string): Promise<SessionManager> {
  // An older file gets its entries' ids here, so they stay the same from then on.
  await upgradeOlderFile(file).catch((error: unknown) => {
    console.warn("[pi-sdk-driver] an older session was not brought up to date:", error);
  });
  return sessionInMemory(file);
}

/** The thread in this file for going on with it. New entries are added at the end of the file. */
export async function openSession(file: string): Promise<SessionManager> {
  await upgradeOlderFile(file);
  let manager: SessionManager;
  try {
    manager = SessionManager.open(file);
  } catch (error) {
    if (!(await readSessionFileSchemaVersion(file)) && statSync(file).size > 0) {
      throw new Error(DAMAGED_START, { cause: error });
    }
    throw cannotGoOn(error);
  }
  fillGaps(manager);
  return manager;
}

const sessionInMemory = (file: string) =>
  SessionManager.inMemory(undefined, undefined, readHistory(file));

/** A copy of the whole thread for another folder. */
export function forkSession(file: string, targetCwd: string): SessionManager {
  const manager = SessionManager.forkFrom(file, targetCwd);
  fillGaps(manager, file);
  return manager;
}

const filled = new WeakMap<SessionManager, string>();

/** Puts back what Pi left out of an open thread. `source` is the file its entries came from. */
export function fillGaps(manager: SessionManager, source = manager.getSessionFile()): void {
  if (!source || !manager.isPersisted() || filled.get(manager) === source) return;
  if (!existsSync(source)) return;
  filled.set(manager, source);
  const header = manager.getHeader();
  if (!header || isWhole(manager, source)) return;
  setPiSessionEntries(manager, [
    header,
    ...readHistory(source).filter((entry) => entry.type !== "session"),
  ]);
}

/** Whether Pi read every line, and every entry's parent is there. */
function isWhole(manager: SessionManager, file: string): boolean {
  const entries = manager.getEntries();
  return (
    entries.every(({ parentId }) => !parentId || manager.getEntry(parentId) !== undefined) &&
    countLines(file) === entries.length + 1
  );
}

function countLines(file: string): number {
  const handle = openSync(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let lines = 0;
    let last = NEWLINE;
    for (;;) {
      const bytes = readSync(handle, buffer, 0, buffer.length, null);
      if (bytes === 0) return last === NEWLINE ? lines : lines + 1;
      const chunk = buffer.subarray(0, bytes);
      for (let at = chunk.indexOf(NEWLINE); at !== -1; at = chunk.indexOf(NEWLINE, at + 1)) {
        lines += 1;
      }
      last = chunk[bytes - 1] ?? NEWLINE;
    }
  } finally {
    closeSync(handle);
  }
}

/** Every entry in the file, in its order, with one in place of each lost one that others follow. */
function readHistory(file: string): FileEntry[] {
  const pieces = piecesOf(readFileSync(file));
  const saved = new Set<string>();
  const lostAt = new Map<string, number>();
  for (const [index, piece] of pieces.entries()) {
    if ("lost" in piece) lostAt.set(piece.lost.id, index);
    else if (piece.entry.type !== "session") saved.add(piece.entry.id);
  }

  const history: FileEntry[] = [];
  const notes = new Map<string, CustomMessageEntry>();
  /** The notes that a tool's result hangs on, directly or behind other results. */
  const noteAbove = new Map<string, CustomMessageEntry>();

  /** What a lost entry followed. Only its own line knows; else it is what was saved before it. */
  const placeOf = (id: string, before: number): { parentId: string | null; sure: boolean } => {
    const at = lostAt.get(id);
    const lost = at !== undefined && at < before ? pieces[at] : undefined;
    if (at !== undefined && lost && "lost" in lost) {
      const { parentId } = lost.lost;
      if (parentId === null || saved.has(parentId) || notes.has(parentId)) {
        return { parentId, sure: true };
      }
      return placeOf(parentId, at);
    }
    for (let index = before - 1; index >= 0; index -= 1) {
      const piece = pieces[index];
      if (!piece) continue;
      if ("lost" in piece) return { ...placeOf(piece.lost.id, before), sure: false };
      return { parentId: piece.entry.type === "session" ? null : piece.entry.id, sure: false };
    }
    return { parentId: null, sure: false };
  };

  for (const [index, piece] of pieces.entries()) {
    if ("lost" in piece) continue;
    const { entry } = piece;
    if (entry.type !== "session" && entry.parentId) {
      const { parentId } = entry;
      if (!saved.has(parentId) && !notes.has(parentId)) {
        const place = placeOf(parentId, index);
        const note: CustomMessageEntry = {
          type: "custom_message",
          id: parentId,
          parentId: place.parentId,
          timestamp: entry.timestamp,
          customType: NOT_SAVED,
          content: place.sure ? LOST : LOST_UNSURE,
          display: true,
        };
        notes.set(parentId, note);
        noteAbove.set(parentId, note);
        history.push(note);
      }
      const note = noteAbove.get(parentId);
      if (note && entry.type === "message" && entry.message.role === "toolResult") {
        noteAbove.set(entry.id, note);
        history.push(...tellResult(entry, note));
      }
    }
    history.push(entry);
  }
  return history.map((entry, index) =>
    entry.type === "compaction" && !saved.has(entry.firstKeptEntryId)
      ? { ...entry, firstKeptEntryId: firstKept(entry, history.slice(0, index)) }
      : entry,
  );

  /** A summary's kept part whose first entry is lost starts at its note, or else at the start. */
  function firstKept(
    { firstKeptEntryId, parentId }: Extract<FileEntry, { type: "compaction" }>,
    before: readonly FileEntry[],
  ): string {
    if (notes.has(firstKeptEntryId)) return firstKeptEntryId;
    const byId = new Map(before.map((entry) => [entry.id, entry]));
    let first = firstKeptEntryId;
    for (let id = parentId; id;) {
      const entry = byId.get(id);
      if (!entry || entry.type === "session") break;
      first = id;
      id = entry.parentId;
    }
    return first;
  }
}

/**
 * A service refuses a tool's result without its call. So where the call can be the lost entry, the
 * model gets the result as plain text, above the note. The person still sees the step's own row.
 */
function tellResult(entry: SessionEntry, note: CustomMessageEntry): SessionEntry[] {
  if (entry.type !== "message" || entry.message.role !== "toolResult") return [];
  const { toolName, content } = entry.message;
  const { timestamp } = entry;
  const hidden: SessionEntry = {
    type: "context_edit",
    id: `${entry.id}-hidden`,
    parentId: note.parentId,
    timestamp,
    targetId: entry.id,
    replacement: null,
  };
  const told: SessionEntry = {
    type: "custom_message",
    id: `${entry.id}-told`,
    parentId: hidden.id,
    timestamp,
    customType: NOT_SAVED,
    content: [{ type: "text", text: `Result of a step with the tool ${toolName}:\n` }, ...content],
    display: false,
  };
  note.parentId = told.id;
  return [hidden, told];
}

function piecesOf(bytes: Buffer): Piece[] {
  const pieces: Piece[] = [];
  for (let from = 0; from < bytes.length;) {
    const newline = bytes.indexOf(NEWLINE, from);
    const to = newline === -1 ? bytes.length : newline;
    const line = bytes.toString("utf8", from, to);
    const entry = entryIn(line);
    if (entry) pieces.push({ entry });
    else if (line.trim()) pieces.push(...piecesOfDamagedLine(line));
    from = to + 1;
  }
  return pieces;
}

/** Half entries, and the whole ones that were written right behind them. */
function piecesOfDamagedLine(line: string): Piece[] {
  const starts = [...line.matchAll(ENTRY_START)].map(({ index }) => index);
  const pieces: Piece[] = [];
  for (const [number, start] of starts.entries()) {
    const rest = entryIn(withoutZeros(line.slice(start)));
    if (rest) return [...pieces, { entry: rest }];
    const part = line.slice(start, starts[number + 1]);
    const entry = entryIn(withoutZeros(part));
    const place = entry ? undefined : ENTRY_PLACE.exec(part);
    if (entry) pieces.push({ entry });
    else if (place?.[1]) pieces.push({ lost: { id: place[1], parentId: place[2] ?? null } });
  }
  return pieces;
}

/** A power cut can leave any number of zeros behind an entry. */
function withoutZeros(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) <= 32) end -= 1;
  return text.slice(0, end);
}

function entryIn(text: string): FileEntry | undefined {
  try {
    const value = JSON.parse(text) as Partial<FileEntry> | null;
    return typeof value?.type === "string" ? (value as FileEntry) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Pi brings an older file up to date in place, without the lines it cannot read. A full disk or a
 * kill at that moment would lose the thread. So the new file is written next to it and takes its
 * place only when it is whole, and the original stays under a name that Pi does not list.
 */
async function upgradeOlderFile(file: string): Promise<void> {
  const version = await readSessionFileSchemaVersion(file);
  if (version === undefined || version >= RUNTIME_SCHEMA_VERSION) return;
  const upgraded = sessionInMemory(file);
  const next = `${file}.new`;
  const { mode, mtimeMs } = statSync(file);
  try {
    const handle = openSync(next, "w", mode);
    try {
      for (const entry of [upgraded.getHeader(), ...upgraded.getEntries()]) {
        writeFileSync(handle, `${JSON.stringify(entry)}\n`);
      }
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
    keepOriginal(file, `${file}.v${version}-${Math.floor(mtimeMs)}`);
    renameSync(next, file);
  } catch (error) {
    rmSync(next, { force: true });
    throw cannotGoOn(error);
  }
}

/** A second name for the same bytes needs no room. A disk without such names gets a copy. */
function keepOriginal(file: string, original: string): void {
  if (existsSync(original)) return;
  try {
    linkSync(file, original);
  } catch {
    const copy = `${original}.new`;
    try {
      copyFileSync(file, copy);
      renameSync(copy, original);
    } catch (error) {
      rmSync(copy, { force: true });
      throw error;
    }
  }
}
