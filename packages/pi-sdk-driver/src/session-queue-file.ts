import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { SessionQueuedMessage } from "@pi-gui/session-driver";

/**
 * Keeps the messages of a thread that wait to be sent in `<session file>.queue`, so that they are
 * still there after the app has closed. Only the holder of the thread's lease may use it. Pi lists
 * only names that end in `.jsonl`.
 *
 * Pi says that it takes a message, then saves it in the thread, then asks the model, and the app can
 * end in between. So the caller first notes here which message Pi takes, and removes it only once it
 * is in the thread's file. A noted one that is found there was sent, and never comes back.
 */
export interface WaitingMessage {
  readonly message: SessionQueuedMessage;
  /** Pi is taking it, and this was the thread's last entry then. `null` in an empty thread. */
  readonly takenAfter?: string | null;
  /** Pi took it, but the thread does not have it. So nobody can tell whether the model got it. */
  readonly unsure?: true;
}

const queuePath = (sessionFile: string) => `${sessionFile}.queue`;

/** Replaces what is saved, all of it or nothing. Throws when that fails, as on a full disk. */
export function saveQueue(sessionFile: string, waiting: readonly WaitingMessage[]): void {
  const file = queuePath(sessionFile);
  const next = `${file}.new`;
  if (waiting.length === 0) {
    rmSync(next, { force: true });
    rmSync(file, { force: true });
    return;
  }
  try {
    // Only for this person: the messages can hold anything, and pictures too.
    const handle = openSync(next, "w", 0o600);
    try {
      writeFileSync(handle, JSON.stringify(waiting));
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

/** The messages of a thread that was just opened and that were not sent, in order. */
export function restoreQueue(sessionFile: string, thread: SessionManager): WaitingMessage[] {
  const saved = readQueue(queuePath(sessionFile));
  const entries = thread.getEntries();
  let from = 0;
  const waiting = saved.flatMap((each): WaitingMessage[] => {
    const { message, takenAfter } = each;
    if (takenAfter === undefined) return [each];
    const last = entries.findIndex(({ id }) => id === takenAfter);
    // Without that entry in the file, nothing that came after it is there either.
    if (takenAfter !== null && last === -1) return [{ message, unsure: true }];
    // Two taken in a row can have the same last entry, and then each needs a message of its own.
    from = Math.max(from, last + 1);
    const sent = entries.findIndex(
      (entry, index) => index >= from && entry.type === "message" && entry.message.role === "user",
    );
    if (sent === -1) return [{ message, unsure: true }];
    from = sent + 1;
    return [];
  });
  if (saved.some(({ takenAfter }) => takenAfter !== undefined)) {
    // At once: the next message in the thread would look like the one that was noted.
    try {
      saveQueue(sessionFile, waiting);
    } catch (error) {
      console.warn("[pi-sdk-driver] the waiting messages were not saved again:", error);
    }
  }
  return waiting;
}

function readQueue(file: string): WaitingMessage[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  try {
    const saved: unknown = JSON.parse(text);
    if (Array.isArray(saved) && saved.every(isWaiting)) return saved;
  } catch {
    // Kept below, like any other text that is no queue.
  }
  console.warn(`[pi-sdk-driver] the waiting messages in ${file} cannot be read`);
  renameSync(file, `${file}.unreadable`);
  return [];
}

function isWaiting(value: unknown): value is WaitingMessage {
  const { message, takenAfter } = (value ?? {}) as Partial<WaitingMessage>;
  return (
    typeof message?.id === "string" &&
    typeof message.text === "string" &&
    (message.mode === "steer" || message.mode === "followUp") &&
    (message.attachments === undefined || Array.isArray(message.attachments)) &&
    (takenAfter === undefined || takenAfter === null || typeof takenAfter === "string")
  );
}
