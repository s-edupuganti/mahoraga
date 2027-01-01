import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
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
  type CompactionEntry,
  type CustomMessageEntry,
  type FileEntry,
  migrateSessionEntries,
  type SessionEntry,
  SessionManager,
  type SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
import { branchPiSessionFrom, setPiSessionEntries } from "./compat/pi-session-entries.js";
import { cannotGoOn } from "./disk-errors.js";
import { readSessionFileSchemaVersion, RUNTIME_SCHEMA_VERSION } from "./session-schema.js";

/**
 * Opens threads whose file lost something, for example while the disk was full.
 *
 * Pi keeps an entry that it could not save in memory, so the next one names a parent that is not in
 * the file. Pi reads from the last entry to its parent and so on, stops there, and everything before
 * is gone from view. It also skips a line it cannot read, though a whole entry can follow a half one
 * on the same line. Here such a thread gets a note in place of each lost entry, under the lost one's
 * own id. Only an entry that has no id gets one made up. The file is not changed: a note exists in
 * memory only, until a new entry follows it. Then it is added to the end of the file, right before
 * that one.
 */

/** The note in place of what is lost. A result behind it can belong to a step that is lost too. */
export const NOT_SAVED = "Not saved";
const STEP_RESULT = "Step result";
const LOST = "Something here could not be saved, so a message or a step may be missing.";
const DAMAGED_START =
  "This chat cannot go on, because the start of its file is damaged. The file was left as it is.";
export const ANOTHER_THREAD =
  "This chat cannot go on, because its file belongs to another chat now. The file was left as it is.";
const WRITTEN_MEANWHILE =
  "This chat was not opened, because another program was writing to it. Try again.";
const LOST_UNSURE = `${LOST} It is not certain that what follows belongs right after what comes before.`;

/** In place of an ID that nothing tells. */
const NOBODY = "unknown";

/** What a damaged line still says about an entry that is lost. */
interface Lost {
  readonly id?: string;
  readonly parentId: string | null;
  /** It had a line of its own, so it is exactly one. Else others can be gone with it. */
  readonly isOne?: true;
}
type Piece =
  | {
      readonly entry: FileEntry;
      /** Behind a half entry, where Pi does not find it. */ readonly hidden?: true;
      /** The half entry that this can as well be the last part of. */ readonly within?: Lost;
    }
  | { readonly lost: Lost };

/** Pi writes the type first. Inside a string its quotes would be escaped. */
const ENTRY_START =
  /\{"type":"(?:session|message|model_change|thinking_level_change|session_info|usage|label|custom|custom_message|context_edit|compaction|branch_summary)",/g;
/** Only right behind the type. Further on it can be the place of something that the entry holds. */
const ENTRY_PLACE = /^\{"type":"\w+","id":"([^"\\]+)","parentId":(?:"([^"\\]+)"|null)/;
/** An entry's own fields that hold a plain text, so nothing begins in them. */
const TEXT_FIELD = /"(?:type|id|parentId|timestamp)":$/;
const NEWLINE = 10;

/**
 * The thread in this file for reading only. It is in memory, and the file is never written to. With
 * an ID, it refuses the file of another thread. A damaged start tells no ID, and the rest is shown.
 */
export function viewSession(file: string, sessionId?: string): SessionManager {
  const { manager, savedAs } = sessionInMemory(file);
  if (sessionId !== undefined && savedAs !== undefined && savedAs !== sessionId) {
    throw new Error(ANOTHER_THREAD);
  }
  return manager;
}

/**
 * The thread in this file for going on with it. New entries are added at the end of the file.
 * Opening can write to it too, so `check` is called right before that. It throws unless the caller
 * holds the file.
 */
export async function openSession(file: string, check: () => void): Promise<SessionManager> {
  await upgradeOlderFile(file, check);
  check();
  let manager: SessionManager;
  try {
    // Pi would begin another thread in an empty one.
    if (statSync(file).size === 0) throw new Error(DAMAGED_START);
    manager = SessionManager.open(file);
  } catch (error) {
    const isFromDisk = (error as NodeJS.ErrnoException).code !== undefined;
    if (isFromDisk || (await readSessionFileSchemaVersion(file))) throw cannotGoOn(error);
    throw new Error(DAMAGED_START, { cause: error });
  }
  fillGaps(manager);
  return manager;
}

/** The thread in this file, and the ID that its own start tells. Both are of the same reading. */
function sessionInMemory(file: string, cwd?: string) {
  try {
    const { entries } = historyIn(readFileSync(file));
    return {
      manager: SessionManager.inMemory(cwd, undefined, entries),
      savedAs: entries.find((entry) => entry.type === "session")?.id,
    };
  } catch (error) {
    throw cannotGoOn(error);
  }
}

/**
 * Copies the thread up to this entry into a new file. The thread's own file is only read, whoever
 * holds it. Nothing is copied unless what was read is certainly that thread.
 */
export function copySession(
  file: string,
  sessionId: string,
  upTo: string,
  cwd: string,
  folder: string,
): SessionManager {
  const { manager, savedAs } = sessionInMemory(file, cwd);
  if (savedAs === undefined) throw new Error(DAMAGED_START);
  if (savedAs !== sessionId) throw new Error(ANOTHER_THREAD);
  branchPiSessionFrom(manager, file, folder);
  try {
    manager.createBranchedSession(upTo);
  } catch (error) {
    // Half a copy would be listed as a thread. Pi made up its name just now, so it is this one's own.
    const copy = manager.getSessionFile();
    if (copy && copy !== file) rmSync(copy, { force: true });
    throw cannotGoOn(error);
  }
  return manager;
}

const filled = new WeakMap<SessionManager, string>();

/** Puts back what Pi left out of an open thread. */
export function fillGaps(manager: SessionManager): void {
  const source = manager.getSessionFile();
  if (!source || !manager.isPersisted() || filled.get(manager) === source) return;
  if (!existsSync(source)) return;
  filled.set(manager, source);
  const header = manager.getHeader();
  if (!header || isWhole(manager, source)) return;
  const { entries, unreadable } = historyIn(readFileSync(source));
  setPiSessionEntries(manager, [header, ...entries.filter((entry) => entry.type !== "session")]);
  unreadableIn.set(manager, unreadable);
}

/** The entries of an open thread that Pi would not find in its file. */
const unreadableIn = new WeakMap<SessionManager, Map<string, SessionEntry>>();

/** Whether the file of this thread did not hold all of it when it was opened. */
export function isDamaged(manager: SessionManager): boolean {
  return unreadableIn.has(manager);
}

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

/** All that an open thread has, for a new file in place of one that was deleted. */
export function wholeThread(manager: SessionManager): FileEntry[] {
  unreadableIn.delete(manager);
  const header = manager.getHeader();
  // One with a mistake in it was refused when it came, and must not keep the others waiting now.
  return [...(header ? [header] : []), ...manager.getEntries()].filter((entry) => {
    try {
      return JSON.stringify(entry) !== undefined;
    } catch {
      return false;
    }
  });
}

/**
 * Whether Pi read every line, and every entry has an ID and comes once and after those it names, none
 * for a lost one.
 */
function isWhole(manager: SessionManager, file: string): boolean {
  const entries = manager.getEntries();
  const seen = new Set<string>();
  for (const entry of entries) {
    const { id, parentId } = entry;
    if (typeof id !== "string" || isNote(entry) || seen.has(id)) return false;
    if (parentId && !seen.has(parentId)) return false;
    seen.add(id);
    if (entry.type === "compaction" && !seen.has(entry.firstKeptEntryId)) return false;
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

const historyIn = (bytes: Buffer): History => historyOf(piecesOf(bytes));

function historyOf(found: readonly Piece[]): History {
  const pieces = sortOut(found);
  const start = pieces.findIndex((piece) => "entry" in piece && piece.entry.type === "session");
  const savedAt = new Map<string, number>();
  const lostAt = new Map<string, { readonly at: number; readonly parentId: string | null }>();
  const unreadable = new Map<string, SessionEntry>();

  /** What was saved last before this. A note was added later, so its place tells nothing. */
  const lastBefore = (index: number): string | null => {
    for (let at = index - 1; at >= 0; at -= 1) {
      const piece = pieces[at];
      if (!piece) continue;
      if ("lost" in piece) {
        if (piece.lost.id) return piece.lost.id;
        continue;
      }
      const { entry } = piece;
      if (entry.type === "session") return null;
      if (savedAt.get(entry.id) === at && !isNote(entry)) return entry.id;
    }
    return null;
  };

  let isCounted = true;
  for (const [index, piece] of pieces.entries()) {
    const own = "entry" in piece ? piece.entry : piece.lost;
    isCounted &&= "lost" in piece ? piece.lost.isOne === true : !piece.hidden;
    if ("type" in own && own.type === "session") continue;
    const isNamed = typeof own.id === "string";
    // What is lost before the first line, or in its place, is no entry.
    if (!isNamed && "lost" in piece && index <= Math.max(start, 0)) continue;
    const id =
      own.id ??
      newId(`${index} ${JSON.stringify(own)}`, (each) => savedAt.has(each) || lostAt.has(each));
    // Version 1 has no IDs. There each entry follows the one before it.
    if (!isNamed) Object.assign(own, { id, parentId: own.parentId ?? lastBefore(index) });
    if ("lost" in piece) {
      // Half of its note can be there too, and that knows less than the entry's own line.
      if (!lostAt.has(id)) lostAt.set(id, { at: index, parentId: piece.lost.parentId });
      continue;
    }
    const entry = piece.entry as SessionEntry;
    const isReadable = isNamed && !piece.hidden;
    if (!savedAt.has(id)) {
      savedAt.set(id, index);
      if (!isReadable) unreadable.set(id, entry);
    } else if (isReadable) unreadable.delete(id);
    if ("firstKeptEntryIndex" in entry && entry.type === "compaction") {
      // It counts from the first line, also when that is gone. What is lost has its place as well,
      // but nobody can count what is gone without a trace beside something that is damaged.
      const isGone = start === -1 && !(pieces[0] && "lost" in pieces[0]);
      const at = Number(entry.firstKeptEntryIndex) + (isGone ? -1 : Math.max(start, 0));
      const kept = isCounted && at < index ? pieces[at] : undefined;
      entry.firstKeptEntryId = (kept && ("entry" in kept ? kept.entry : kept.lost).id) ?? NOBODY;
      delete entry.firstKeptEntryIndex;
    }
  }
  renameRoles(pieces);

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
    // It is saved as it is shown.
    if (unreadable.has(entry.id)) unreadable.set(entry.id, entry);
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
      if (placed.has(id)) {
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
        const place = parentId && !placed.has(parentId) ? placeOf(parentId, index) : undefined;
        if (place && isNote(entry)) {
          // One note is enough for several that are lost in a row.
          add({ ...entry, parentId: place.parentId });
        } else {
          if (place && parentId) {
            const note = noteFor(parentId, place.parentId, place.sure, entry.timestamp);
            unreadable.set(parentId, note);
            add(note);
          }
          add(entry);
        }
        waiting.pop();
      }
      if (waiting.length === 0 && !placed.has(piece.entry.id)) waiting.push(piece.entry);
    }
  }
  if (damaged) tellResults(entries);
  let parents: ReadonlyMap<string, string | null> | undefined;
  for (const [index, entry] of entries.entries()) {
    if (entry.type !== "compaction" || !entry.firstKeptEntryId) continue;
    if (!damaged && placed.has(entry.firstKeptEntryId)) continue;
    parents ??= new Map(
      entries.map((each) => [each.id, "parentId" in each ? each.parentId : null]),
    );
    entries[index] = { ...entry, firstKeptEntryId: keptFrom(entry, parents) };
  }
  return { entries, unreadable };
}

/**
 * Decides what stands at the end of a half entry: its last part, or the next entry. It is an entry if
 * another one says so: the half one that it follows, or a later one that follows it. The half one got
 * its ID only when all it holds was there already, so no part of it can name it. If nothing tells, a
 * note takes its place.
 */
function sortOut(pieces: readonly Piece[]): Piece[] {
  const known = new Map<string, SessionEntry>();
  const followedAt = new Map<string, number>();
  for (const [index, piece] of pieces.entries()) {
    if ("lost" in piece || piece.within || piece.entry.type === "session") continue;
    const { entry } = piece;
    known.set(entry.id, entry);
    if (entry.parentId) followedAt.set(entry.parentId, index);
  }
  return pieces.flatMap((piece, index): Piece[] => {
    if ("lost" in piece || !piece.within) return [piece];
    const { entry } = piece;
    if (entry.type === "session" || typeof entry.timestamp !== "string") return [];
    const { id, parentId, timestamp } = entry;
    // In version 1 no entry has an ID, so nobody can name it.
    const isNamed = typeof id === "string" && (typeof parentId === "string" || parentId === null);
    // One with that ID can have a line of its own. Before this, it is what the half one holds a copy
    // of, and of two only the first counts. After this, it was saved again for this one, or is its
    // note. Then this stays what it was at that time.
    const saved = isNamed ? known.get(id) : undefined;
    const isNamedByOthers = parentId === piece.within.id || (followedAt.get(id) ?? -1) > index;
    const isEntry = isNamed && (saved ? !isNote(saved) : isNamedByOthers);
    return [{ entry: isEntry ? entry : noteFor(id, NOBODY, false, timestamp), hidden: true }];
  });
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

/** From where on a summary kept the thread. If that is lost, it is all that is on the way to it. */
function keptFrom(
  { id: own, firstKeptEntryId }: CompactionEntry,
  parents: ReadonlyMap<string, string | null>,
): string {
  let first = own;
  for (
    let id: string | null = own;
    id && first !== firstKeptEntryId;
    id = parents.get(id) ?? null
  ) {
    first = id;
  }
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
        const at = open.indexOf(message.toolCallId);
        open = open.filter((_, index) => index !== at);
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
export function resultInText(entry: SessionEntry): ToolResult | undefined {
  if (entry.type !== "custom_message" || entry.customType !== STEP_RESULT) return undefined;
  const { result } = (entry.details ?? {}) as { readonly result?: unknown };
  return typeof result === "object" && result !== null ? (result as ToolResult) : undefined;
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

/**
 * Half entries, and the whole ones that were written right behind them. What looks like one can also
 * be a part of the half one, for a step can hold anything. It is not, where no part can begin.
 */
function piecesOfDamagedLine(line: string): Piece[] {
  const pieces: Piece[] = [];
  // Zeros can stand in place of a quote, so with them nobody knows what is inside a text.
  const garbled = /[^ -\uffff]/.test(line);
  const starts = [...line.matchAll(ENTRY_START)].map(({ index }) => index);
  let from = 0;
  let parts: number[] = [];
  let open: string[] = [];
  let inText = false;
  let at = 0;
  for (const start of [...starts, line.length]) {
    for (; at < start; at += 1) {
      const sign = line[at] ?? "";
      if (inText && sign === "\\") at += 1;
      else if (sign === '"') inText = !inText;
      else if (inText) continue;
      else if (sign === "{" || sign === "[") open.push(sign);
      else if (sign === "}" || sign === "]") open.pop();
    }
    const before = line[start - 1] ?? "";
    const isTextField = open.length === 1 && TEXT_FIELD.test(line.slice(from, start).slice(-12));
    const isInside = !inText && !isTextField && (before !== "," || open.at(-1) === "[");
    if (/[:,[]/.test(before) && (garbled || isInside) && start < line.length) {
      parts.push(start - from);
      continue;
    }
    if (start > from) pieces.push(...piecesOfOne(withoutZeros(line.slice(from, start)), parts));
    from = at = start;
    parts = [];
    open = [];
    inText = false;
  }
  const [only, more] = pieces;
  if (!only || !("lost" in only) || more || garbled) return pieces;
  return [{ lost: { ...only.lost, isOne: true } }];
}

/** One entry, whole or half. `parts` says where in it something begins that looks like an entry. */
function piecesOfOne(text: string, parts: readonly number[]): Piece[] {
  const whole = entryIn(text);
  if (whole) return [{ entry: whole, hidden: true }];
  const [, id, parentId = null] = ENTRY_PLACE.exec(text) ?? [];
  const lost: Lost = { ...(id ? { id } : {}), parentId };
  // With one that is whole and ends here, the half one was cut either behind it or before it.
  const last = parts.map((part) => entryIn(text.slice(part))).find((entry) => entry);
  return last ? [{ lost }, { entry: last, hidden: true, within: lost }] : [{ lost }];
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

/** Made only of what is in the file up to there, so it is the same every time that is read. */
function newId(line: string, isTaken: (id: string) => boolean): string {
  for (let salt = 0; ; salt += 1) {
    const id = createHash("sha256").update(`${salt} ${line}`).digest("hex").slice(0, 8);
    if (!isTaken(id)) return id;
  }
}

/** What Pi changed since version 2. By now each entry has an ID, and Pi would give them new ones. */
function renameRoles(pieces: readonly Piece[]): void {
  const entries = pieces.flatMap((piece) => ("entry" in piece ? [piece.entry] : []));
  const header = entries.find((entry) => entry.type === "session");
  if ((header?.version ?? 1) >= RUNTIME_SCHEMA_VERSION) return;
  if (header) header.version = 2;
  else entries.unshift({ type: "session", version: 2, id: "", timestamp: "", cwd: "" });
  migrateSessionEntries(entries);
}

/**
 * Pi brings an older file up to date in place, without the lines it cannot read. A full disk or a
 * kill at that moment would lose the thread. So the new file is written next to it and takes its
 * place only when it is whole, and the original stays under a name that Pi does not list. Only the
 * holder of the file does this, and only if nobody else has written to it until then.
 */
export async function upgradeOlderFile(file: string, check: () => void): Promise<void> {
  const version = await readSessionFileSchemaVersion(file);
  if (version !== undefined && version >= RUNTIME_SCHEMA_VERSION) return;
  check();
  // From here on, nothing waits.
  /** What this attempt made. Another one can be under way, and has files of its own. */
  const made: string[] = [];
  try {
    const source = readFileSync(file);
    const pieces = piecesOf(source);
    // As Pi finds it: in the first line that can be read, which need not be the first one.
    const start = pieces.find((piece) => "entry" in piece && !piece.hidden);
    const header = start && "entry" in start ? start.entry : undefined;
    if (header?.type !== "session") return;
    const older = header.version ?? 1;
    if (older >= RUNTIME_SCHEMA_VERSION) return;
    const attempt = randomUUID();
    const next = `${file}.${attempt}.new`;
    const handle = openSync(next, "wx", statSync(file).mode);
    made.push(next);
    try {
      const { entries } = historyOf(pieces);
      for (const entry of [header, ...entries.filter(({ type }) => type !== "session")]) {
        writeFileSync(handle, `${JSON.stringify(entry)}\n`);
      }
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
    const original = `${file}.v${older}-${attempt}`;
    keepOriginal(file, original);
    made.push(original);
    check();
    if (!readFileSync(file).equals(source)) throw new Error(WRITTEN_MEANWHILE);
    renameSync(next, file);
  } catch (error) {
    for (const path of made) rmSync(path, { force: true });
    throw cannotGoOn(error);
  }
}

/** A second name for the same bytes needs no room. A disk without such names gets a copy. */
function keepOriginal(file: string, original: string): void {
  try {
    linkSync(file, original);
  } catch {
    try {
      copyFileSync(file, original, constants.COPYFILE_EXCL);
    } catch (error) {
      // One that is there already is someone else's.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") rmSync(original, { force: true });
      throw error;
    }
  }
}
