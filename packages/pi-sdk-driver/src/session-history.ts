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
  type SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
import { appendPiSessionTo, setPiSessionEntries } from "./compat/pi-session-entries.js";
import { cannotGoOn } from "./disk-errors.js";
import { readSessionFileSchemaVersion, RUNTIME_SCHEMA_VERSION } from "./session-schema.js";

/**
 * Opens threads whose file lost something, for example while the disk was full.
 *
 * Pi keeps an entry that it could not save in memory, so the next one names a parent that is not in
 * the file. Pi reads from the last entry to its parent and so on, stops there, and everything before
 * is gone from view. It also skips a line it cannot read, though a whole entry can follow a half one
 * on the same line. Here such a thread gets a note in place of each lost entry, under the lost one's
 * own id. No other id is made up. The file is not changed: a note exists in memory only, until a new
 * entry follows it. Then it is added to the end of the file, right before that one.
 */

const NOT_SAVED = "Not saved";
const STEP_RESULT = "Step result";
const LOST = "Something here could not be saved, so a message or a step may be missing.";
const DAMAGED_START =
  "This chat cannot go on, because the start of its file is damaged. The file was left as it is.";
const LOST_UNSURE = `${LOST} It is not certain that what follows belongs right after what comes before.`;

/** What a damaged line still says about an entry that is lost. */
interface Lost {
  readonly id: string;
  readonly parentId: string | null;
}
type Piece =
  | {
      readonly entry: FileEntry;
      /** Behind a half entry, where Pi does not find it. */ readonly hidden?: true;
    }
  | { readonly lost: Lost };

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
  return inMemory(readHistory(file));
}

/**
 * The thread in this file for going on with it. New entries are added at the end of the file.
 * Opening can write to it too, so `check` is called right before that. It throws to prevent it.
 */
export async function openSession(file: string, check?: () => void): Promise<SessionManager> {
  await upgradeOlderFile(file, check);
  check?.();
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

/**
 * The same, also when nothing can be added to the file right now. Pi first ends a last line that was
 * cut off, and fails when there is no room for that one character. Only for a thread whose new
 * entries are kept until they can be saved.
 */
export async function openForAdding(file: string, check: () => void): Promise<SessionManager> {
  try {
    return await openSession(file, check);
  } catch (error) {
    const { cause } = error as { readonly cause?: { readonly code?: unknown } };
    if (cause?.code === undefined) throw error;
    const history = readHistory(file);
    const manager = inMemory(history);
    appendPiSessionTo(manager, file);
    filled.set(manager, file);
    unreadableIn.set(manager, history.unreadable);
    return manager;
  }
}

function inMemory({ entries }: History): SessionManager {
  const header = entries.find((entry) => entry.type === "session");
  return SessionManager.inMemory(header?.cwd, undefined, entries);
}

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
  const { entries, unreadable } = readHistory(source);
  setPiSessionEntries(manager, [header, ...entries.filter((entry) => entry.type !== "session")]);
  // A copy for another folder is written from memory, so its own file has everything.
  if (source === manager.getSessionFile()) unreadableIn.set(manager, unreadable);
}

/** The entries of an open thread that Pi would not find in its file. */
const unreadableIn = new WeakMap<SessionManager, Map<string, SessionEntry>>();

/** Those a new entry refers to, each once, to be saved before it. So no saved entry lacks another. */
export function takeUnreadable(manager: SessionManager, entry: SessionEntry): SessionEntry[] {
  const unreadable = unreadableIn.get(manager);
  if (!unreadable?.size) return [];
  const taken: SessionEntry[] = [];
  for (const id of [
    entry.parentId,
    "targetId" in entry ? entry.targetId : null,
    entry.type === "compaction" ? entry.firstKeptEntryId : null,
  ]) {
    const line: SessionEntry[] = [];
    let next = id ? unreadable.get(id) : undefined;
    while (next) {
      line.unshift(next);
      unreadable.delete(next.id);
      next = next.parentId ? unreadable.get(next.parentId) : undefined;
    }
    taken.push(...line);
  }
  return taken;
}

/** Whether Pi read every line, and every entry comes once and after its parent, none for a lost one. */
function isWhole(manager: SessionManager, file: string): boolean {
  const entries = manager.getEntries();
  const seen = new Set<string>();
  for (const entry of entries) {
    const { id, parentId } = entry;
    if (isNote(entry) || seen.has(id) || (parentId && !seen.has(parentId))) return false;
    seen.add(id);
  }
  return countLines(file) === entries.length + 1;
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

interface History {
  /** Each entry in the file once and after its parent, with a note in place of each lost one. */
  readonly entries: FileEntry[];
  readonly unreadable: Map<string, SessionEntry>;
}

function readHistory(file: string): History {
  const pieces = piecesOf(readFileSync(file));
  const savedAt = new Map<string, number>();
  const lostAt = new Map<string, { readonly at: number; readonly parentId: string | null }>();
  const unreadable = new Map<string, SessionEntry>();
  for (const [index, piece] of pieces.entries()) {
    if ("lost" in piece) {
      const { id, parentId } = piece.lost;
      // Half of its note can be there too, and that knows less than the entry's own line.
      if (!lostAt.has(id)) lostAt.set(id, { at: index, parentId });
    } else if (piece.entry.type !== "session" && !savedAt.has(piece.entry.id)) {
      savedAt.set(piece.entry.id, index);
      if (piece.hidden) unreadable.set(piece.entry.id, piece.entry);
    }
  }

  const placeInFile = ({ id }: SessionEntry) => savedAt.get(id) ?? -1;
  const savedEntry = (id: string): SessionEntry | undefined => {
    const piece = pieces[savedAt.get(id) ?? -1];
    return piece && "entry" in piece && piece.entry.type !== "session" ? piece.entry : undefined;
  };

  const entries: FileEntry[] = [];
  const placed = new Set<string>();
  let damaged = false;
  const add = (entry: SessionEntry) => {
    entries.push(entry);
    placed.add(entry.id);
    damaged ||= isNote(entry);
  };

  /** What was saved last before this. A note was added later, so its place tells nothing. */
  const lastBefore = (index: number): string | null => {
    for (let at = index - 1; at >= 0; at -= 1) {
      const piece = pieces[at];
      if (!piece) continue;
      if ("lost" in piece) return piece.lost.id;
      const { entry } = piece;
      if (entry.type === "session") return null;
      if (savedAt.get(entry.id) === at && !isNote(entry)) return entry.id;
    }
    return null;
  };
  /** What a lost entry followed. Only its own line knows; else it is what was saved before it. That
   * can be lost too, so this goes on, always further up in the file. */
  const placeOf = (lost: string | null, before: number) => {
    let id = lost;
    let index = before;
    let sure = true;
    while (id !== null && !placed.has(id)) {
      const line = lostAt.get(id);
      if (line && line.at < index) {
        index = line.at;
        id = line.parentId;
      } else {
        sure = false;
        id = lastBefore(index);
      }
    }
    return { parentId: id, sure };
  };

  for (const [index, piece] of pieces.entries()) {
    if ("lost" in piece) continue;
    if (piece.entry.type === "session") {
      entries.push(piece.entry);
      continue;
    }
    // Only a note or a second copy is saved behind the entries that follow it.
    const waiting: SessionEntry[] = [piece.entry];
    for (let entry = waiting.at(-1); entry; entry = waiting.at(-1)) {
      const { id, parentId } = entry;
      const parent = parentId && !placed.has(parentId) ? savedEntry(parentId) : undefined;
      damaged ||= parent !== undefined;
      if (id !== undefined && placed.has(id)) {
        waiting.pop();
      } else if (parent && !waiting.includes(parent)) {
        waiting.push(parent);
      } else if (parent) {
        // They follow each other in a circle, and Pi would never come to an end. The first of them
        // in the file cannot really follow a later one.
        const circle = waiting.splice(waiting.indexOf(parent));
        const first = circle.reduce((one, other) =>
          placeInFile(one) < placeInFile(other) ? one : other,
        );
        add({ ...first, parentId: placeOf(lastBefore(index), index).parentId });
      } else {
        if (parentId && !placed.has(parentId)) {
          const place = placeOf(parentId, index);
          const note = noteFor(parentId, place.parentId, place.sure, entry.timestamp);
          unreadable.set(parentId, note);
          add(note);
        }
        add(entry);
        waiting.pop();
      }
      if (waiting.length === 0 && !placed.has(piece.entry.id)) waiting.push(piece.entry);
    }
  }
  if (damaged) tellResults(entries);
  for (const [index, entry] of entries.entries()) {
    if (
      entry.type === "compaction" &&
      entry.firstKeptEntryId &&
      !placed.has(entry.firstKeptEntryId)
    )
      entries[index] = { ...entry, firstKeptEntryId: startOf(entry, entries) };
  }
  return { entries, unreadable };
}

const isNote = (entry: SessionEntry) =>
  entry.type === "custom_message" && entry.customType === NOT_SAVED;

const noteFor = (
  id: string,
  parentId: string | null,
  sure: boolean,
  timestamp: string,
): CustomMessageEntry => ({
  type: "custom_message",
  id,
  parentId,
  timestamp,
  customType: NOT_SAVED,
  content: sure ? LOST : LOST_UNSURE,
  display: true,
});

/** The first entry on the way to this one, for a summary that no longer says what it kept. */
function startOf(entry: SessionEntry, entries: readonly FileEntry[]): string {
  const parents = new Map(entries.map((each) => [each.id, "parentId" in each && each.parentId]));
  let first = entry.id;
  for (let id = entry.parentId; id; id = parents.get(id) || null) first = id;
  return first;
}

/**
 * A service refuses a tool's result unless its call is in the message right before it. In a damaged
 * thread the call can be lost, or a note stands between them. Then the model gets the result as plain
 * text. Entries in between that the model never sees, such as a title, change nothing.
 */
function tellResults(entries: FileEntry[]): void {
  /** The calls that a result below this entry can still answer. */
  const openCalls = new Map<string | null, readonly string[]>();
  for (const [index, entry] of entries.entries()) {
    if (entry.type === "session") continue;
    let open = openCalls.get(entry.parentId) ?? [];
    if (entry.type === "custom_message" || entry.type === "branch_summary") open = [];
    if (entry.type === "message") {
      const { message } = entry;
      if (message.role === "assistant") {
        const content = Array.isArray(message.content) ? message.content : [];
        open = content.flatMap((part) => (part.type === "toolCall" ? [part.id] : []));
      } else if (message.role !== "toolResult") {
        if (message.role !== "system") open = [];
      } else if (open.includes(message.toolCallId)) {
        open = open.filter((id) => id !== message.toolCallId);
      } else {
        // As text it stands between a call and its other results too.
        entries[index] = resultAsText(entry, message);
        open = [];
      }
    }
    if (open.length > 0) openCalls.set(entry.id, open);
  }
}

type ToolResult = Extract<SessionMessageEntry["message"], { role: "toolResult" }>;

const resultAsText = (
  { id, parentId, timestamp }: SessionEntry,
  result: ToolResult,
): CustomMessageEntry => ({
  type: "custom_message",
  id,
  parentId,
  timestamp,
  customType: STEP_RESULT,
  content: [{ type: "text", text: `Result of the tool ${result.toolName}:\n` }, ...result.content],
  display: true,
  details: { result },
});

/** The tool's result that the model gets as plain text, for the step's own row. */
export function resultInText(entry: SessionEntry): object | undefined {
  if (entry.type !== "custom_message" || entry.customType !== STEP_RESULT) return undefined;
  const { result } = (entry.details ?? {}) as { readonly result?: unknown };
  return typeof result === "object" && result !== null ? result : undefined;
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
    if (rest) return [...pieces, { entry: rest, hidden: true }];
    const part = line.slice(start, starts[number + 1]);
    const entry = entryIn(withoutZeros(part));
    const place = entry ? undefined : ENTRY_PLACE.exec(part);
    if (entry) pieces.push({ entry, hidden: true });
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
async function upgradeOlderFile(file: string, check?: () => void): Promise<void> {
  const version = await readSessionFileSchemaVersion(file);
  if (version === undefined || version >= RUNTIME_SCHEMA_VERSION) return;
  check?.();
  const { entries } = readHistory(file);
  // Another opening can have done it during the wait. From here on, nothing waits.
  if (entries[0]?.type !== "session" || (entries[0].version ?? 1) !== version) return;
  const upgraded = SessionManager.inMemory(undefined, undefined, entries);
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
