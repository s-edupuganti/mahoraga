import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { uptime } from "node:os";
import { basename, dirname, join } from "node:path";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { SessionAttachment, SessionQueuedMessage } from "@pi-gui/session-driver";
import { isDamaged, viewSession } from "./session-history.js";

/**
 * Keeps the messages of a thread that its model does not have yet in `<session file>.queue`, so that
 * they are still there after the app has closed. Only the holder of the thread's lease uses it. Pi
 * lists only names that end in `.jsonl`.
 *
 * Pi saves a message in the thread right before it asks the model, and saves its name along with it.
 * So the thread itself tells what was sent, in whatever moment the app ended. The file may be behind,
 * and names one that was sent since: that one never comes back.
 */
export interface KeptMessages {
  /** On their way to the model. The thread did not have them yet. */
  readonly leaving: readonly SessionQueuedMessage[];
  readonly waiting: readonly SessionQueuedMessage[];
}

const VERSION = 1;
const NAME = "piGuiMessageId";

/** To be called right before Pi saves this message of its own, which stands for one of ours. */
export function nameInThread(message: object, id: string): void {
  Object.assign(message, { [NAME]: id });
}

/** For one that Pi could not save and does not have any more. It can still be saved later, unsent. */
export function takeNameBack(message: object): void {
  Object.assign(message, { [NAME]: undefined });
}

/** The names of our messages that the thread has, on whatever branch. */
export function namesInThread(thread: SessionManager): ReadonlySet<unknown> {
  return new Set(
    thread
      .getEntries()
      .flatMap((entry) =>
        entry.type === "message" ? [(entry.message as { readonly [NAME]?: unknown })[NAME]] : [],
      ),
  );
}

const QUEUE = ".queue";
const queuePath = (sessionFile: string) => `${sessionFile}${QUEUE}`;

/** Replaces what is kept, all of it or nothing. Throws when that fails, as on a full disk. */
export function saveQueue(sessionFile: string, { leaving, waiting }: KeptMessages): void {
  const file = queuePath(sessionFile);
  const next = `${file}.new`;
  if (leaving.length === 0 && waiting.length === 0) {
    rmSync(next, { force: true });
    rmSync(file, { force: true });
    return;
  }
  try {
    // It can have been deleted together with the thread, which comes back with its next message.
    mkdirSync(dirname(file), { recursive: true });
    // Only for this person: the messages can hold anything, and pictures too.
    const handle = openSync(next, "w", 0o600);
    try {
      writeFileSync(handle, JSON.stringify({ version: VERSION, leaving, waiting }));
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
    renameSync(next, file);
  } catch (error) {
    rmSync(next, { force: true });
    throw error;
  }
}

/**
 * The messages of a thread that was just opened and that were not sent, in order. `problem` is for
 * the person: what cannot be read is kept under another name.
 */
export function restoreQueue(
  sessionFile: string,
  thread: SessionManager,
): { readonly waiting: readonly SessionQueuedMessage[]; readonly problem?: string } {
  const file = queuePath(sessionFile);
  let kept: KeptMessages;
  let isFromBefore: boolean;
  try {
    kept = keptIn(readFileSync(file, "utf8"));
    // The Mac itself went down since, and what was written last can be missing from the thread.
    isFromBefore = statSync(file).mtimeMs < Date.now() - uptime() * 1000;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { waiting: [] };
    console.warn(`[pi-sdk-driver] the waiting messages in ${file} cannot be read:`, error);
    let aside = `${file}.unreadable-${Date.now()}`;
    try {
      renameSync(file, aside);
    } catch {
      aside = file;
    }
    return {
      waiting: [],
      problem: `The messages that waited in this chat cannot be read. They are kept beside it, in the file “${basename(aside)}”.`,
    };
  }
  const sent = namesInThread(thread);
  const isUnsure = isFromBefore || isDamaged(thread);
  const comesBack = (leftOver: "notSent" | "unsure") => (message: SessionQueuedMessage) => {
    const { held: _held, ...rest } = message;
    // No turn goes on that it could steer.
    return { ...rest, mode: "followUp" as const, leftOver: message.leftOver ?? leftOver };
  };
  const waiting = [
    ...kept.leaving.map(comesBack(isUnsure ? "unsure" : "notSent")),
    ...kept.waiting.map(comesBack("notSent")),
  ].filter(({ id }) => !sent.has(id));
  if (kept.leaving.length > 0 || waiting.length < kept.waiting.length) {
    // At once, because it is known only now whether that is certain.
    try {
      saveQueue(sessionFile, { leaving: [], waiting });
    } catch (error) {
      console.warn("[pi-sdk-driver] the waiting messages were not saved again:", error);
    }
  }
  return { waiting };
}

/** Those of these threads that have something kept beside them. One look for each folder. */
export async function withQueue(sessionFiles: readonly string[]): Promise<ReadonlySet<string>> {
  const folders = [...new Set(sessionFiles.map((file) => dirname(file)))];
  const found = await Promise.all(
    folders.map(async (folder) => {
      // Of a folder that is gone or cannot be read nothing is known.
      const names = await readdir(folder).catch(() => []);
      return names
        .filter((name) => name.endsWith(QUEUE))
        .map((name) => join(folder, name.slice(0, -QUEUE.length)));
    }),
  );
  return new Set(found.flat());
}

/** What was found the last time. To find it again, a long thread is read from its start. */
const looks = new Map<string, { readonly of: string; readonly keeps: boolean }>();

/**
 * Whether a thread that is not open keeps messages that were not sent, as restoreQueue would bring
 * them back. Changes nothing. One that cannot be read counts, because only opening the thread tells
 * the person of it.
 */
export async function keepsUnsent(sessionFile: string): Promise<boolean> {
  try {
    const files = await Promise.all([stat(queuePath(sessionFile)), stat(sessionFile)]);
    const of = files.map(({ mtimeMs, size }) => `${mtimeMs} ${size}`).join();
    const last = looks.get(sessionFile);
    if (last?.of === of) return last.keeps;
    const { leaving, waiting } = keptIn(await readFile(queuePath(sessionFile), "utf8"));
    const sent = namesInThread(viewSession(sessionFile));
    const keeps = [...leaving, ...waiting].some(({ id }) => !sent.has(id));
    looks.set(sessionFile, { of, keeps });
    return keeps;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

function keptIn(text: string): KeptMessages {
  const saved = JSON.parse(text) as Partial<KeptMessages & { readonly version: number }> | null;
  const { version, leaving, waiting } = saved ?? {};
  if (version !== VERSION || !areMessages(leaving) || !areMessages(waiting)) {
    throw new Error("It is not in the form that this version of the app writes.");
  }
  return { leaving, waiting };
}

function areMessages(value: unknown): value is readonly SessionQueuedMessage[] {
  return (
    Array.isArray(value) &&
    value.every((each: Partial<SessionQueuedMessage> | null) => {
      const { id, text, attachments = [] } = each ?? {};
      return typeof id === "string" && typeof text === "string" && attachments.every(isAttachment);
    })
  );
}

function isAttachment(value: Partial<SessionAttachment> | null): boolean {
  return value?.kind === "image"
    ? typeof value.data === "string" && typeof value.mimeType === "string"
    : value?.kind === "file" && typeof value.fsPath === "string";
}
