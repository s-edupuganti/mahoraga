import { statSync } from "node:fs";
import type { WorkspaceSessionTarget } from "../../contracts/desktop-state";
import { searchPattern, type ThreadSearchAnswer, type ThreadSearchHit } from "../../contracts/ipc";

export interface ThreadFile extends WorkspaceSessionTarget {
  readonly file: string;
}

export interface SpokenMessage {
  readonly id: string;
  readonly createdAt: string;
  readonly text: string;
}

interface ReadThread {
  readonly version: string;
  /** Missing when the file could not be read. */
  readonly messages?: readonly SpokenMessage[];
}

const MOST_HITS = 100;

/**
 * Searches what was said in threads. Their files are read once and then kept in memory as plain
 * text, until they change or go. Nothing is written anywhere.
 */
export function createThreadTexts(
  read: (file: string) => readonly SpokenMessage[],
  now: () => number = () => performance.now(),
) {
  const threadsRead = new Map<string, ReadThread>();

  /** Undefined when it would have to be read first and may not. */
  const threadIn = (file: string, mayRead: () => boolean): ReadThread | undefined => {
    let version: string;
    try {
      const { ctimeMs, size } = statSync(file);
      version = `${ctimeMs} ${size}`;
    } catch (error) {
      threadsRead.delete(file);
      // One that is gone has nothing to find, and neither has a new one that is not saved yet.
      return (error as NodeJS.ErrnoException).code === "ENOENT"
        ? { version: "", messages: [] }
        : { version: "" };
    }
    const known = threadsRead.get(file);
    if (known?.version === version) return known;
    if (!mayRead()) return undefined;
    let messages: readonly SpokenMessage[] | undefined;
    try {
      messages = read(file).map(({ id, createdAt, text }) => ({
        id,
        createdAt,
        text: plain(text),
      }));
    } catch {
      // It counts as unreadable.
    }
    const thread: ReadThread = { version, ...(messages ? { messages } : {}) };
    threadsRead.set(file, thread);
    return thread;
  };

  return {
    /** Files are read for about this long, and always one. What was read before is all searched. */
    search(threads: readonly ThreadFile[], words: string, readForMs: number): ThreadSearchAnswer {
      const listed = new Set(threads.map(({ file }) => file));
      for (const file of threadsRead.keys()) if (!listed.has(file)) threadsRead.delete(file);

      const pattern = searchPattern(plain(words));
      const hits: ThreadSearchHit[] = [];
      let done = true;
      let unreadable = 0;
      if (!pattern) return { hits, done, unreadable };
      const until = now() + readForMs;
      let hasRead = false;
      const mayRead = () => {
        const may = !hasRead || now() < until;
        hasRead = true;
        return may;
      };
      for (const { workspaceId, sessionId, file } of threads) {
        if (hits.length === MOST_HITS) break;
        const thread = threadIn(file, mayRead);
        if (!thread) done = false;
        else if (!thread.messages) unreadable += 1;
        const found = thread?.messages && newestWith(thread.messages, pattern);
        if (found) hits.push({ workspaceId, sessionId, ...found });
      }
      return { hits, done, unreadable };
    },
  };
}

function newestWith(messages: readonly SpokenMessage[], pattern: RegExp) {
  for (let at = messages.length - 1; at >= 0; at -= 1) {
    const { id, createdAt, text } = messages[at]!;
    pattern.lastIndex = 0;
    const match = pattern.exec(text);
    if (match) return { messageId: id, createdAt, excerpt: sentenceAround(text, match) };
  }
  return undefined;
}

const EMPHASIS = /(?<![\w*])(\*\*?)(?=[^\s*])([^*\n]*[^\s*])\1(?![\w*])/g;

/** Without the signs for bold, slanted and code, which the thread draws instead of showing. */
const plain = (text: string) => text.replace(EMPHASIS, "$2").replace(/`([^`\n]+)`/g, "$1");

const SENTENCE_END = /[.!?](?=\s)|[。！？\n]/g;
/** The sign of a heading, a list or a quote at the start of a line. */
const LINE_START = /^\s*(?:(?:#{1,6}|[-+*>]|\d+[.)])\s+)*/;
const MOST_BEFORE = 60;
const MOST_AFTER = 160;

function sentenceAround(text: string, match: RegExpExecArray): ThreadSearchHit["excerpt"] {
  const start = match.index;
  const end = start + match[0].length;
  const first = Math.max(0, start - MOST_BEFORE);
  let before = text.slice(first, start);
  const lastEnd = [...before.matchAll(SENTENCE_END)].at(-1);
  if (lastEnd) before = before.slice(lastEnd.index + 1);
  else if (first > 0) before = `…${before.replace(/^\S*\s/, "")}`;
  let after = text.slice(end, end + MOST_AFTER);
  const [nextEnd] = after.matchAll(SENTENCE_END);
  if (nextEnd) after = after.slice(0, nextEnd.index + 1);
  else if (end + MOST_AFTER < text.length) after = `${after.replace(/\s\S*$/, "")}…`;
  return [oneLine(before.replace(LINE_START, "")), oneLine(match[0]), oneLine(after).trimEnd()];
}

const oneLine = (text: string) =>
  text.replace(/\s+/g, " ").replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, "");
