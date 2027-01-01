import type { SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { STOPPED_ANSWER, type SessionTranscriptCustomMessage } from "@pi-gui/session-driver";

/** How Pi 1.4 saved a reply that was stopped before the model was asked. Threads from then have it. */
const NEVER_SENT = "This operation was aborted";

interface Reply {
  readonly stopReason?: unknown;
  readonly errorMessage?: unknown;
}

/** Whether Pi ended a reply because of a Stop. */
export function wasStopped({ stopReason, errorMessage }: Reply): boolean {
  return stopReason === "aborted" || (stopReason === "error" && errorMessage === NEVER_SENT);
}

const AFTER_STOP = "piGuiEndedAfterStop";

/**
 * To be called right before Pi saves the result of a step that ended after a Stop. If it failed, the
 * step tells of the Stop in its own row. What Pi and the providers say is the same for any failure.
 */
export function markEndedAfterStop(result: object): void {
  Object.assign(result, { [AFTER_STOP]: true });
}

export const endedAfterStop = (result: Readonly<Record<string, unknown>>): boolean =>
  result[AFTER_STOP] === true;

/** Of the row below a reply. The reply has one of its own only if anything had been written. */
export const stoppedRowId = (replyId: string) => `${replyId}:stopped`;

/** The words are for agents that read the thread. */
export const stoppedRow = (id: string, createdAt: string): SessionTranscriptCustomMessage => ({
  kind: "custom",
  id,
  createdAt,
  customType: STOPPED_ANSWER,
  text: "The answer was stopped here.",
});

export const isStoppedEntry = (entry: SessionEntry): boolean =>
  entry.type === "custom" && entry.customType === STOPPED_ANSWER;

/** Of the row that an entry of the thread can have because of a Stop. */
export function stoppedRowIdOf(entry: SessionEntry | undefined): string | undefined {
  if (!entry) return undefined;
  if (isStoppedEntry(entry)) return entry.id;
  const isStop =
    entry.type === "message" && entry.message.role === "assistant" && wasStopped(entry.message);
  return isStop ? stoppedRowId(entry.id) : undefined;
}

/**
 * After an error, and while Pi waits to ask again, a Stop leaves nothing in the thread: it ends with
 * the failed reply, as it would if the app were just gone. So this notes it there, with that reply,
 * and gives the note's ID.
 */
export function noteStop(manager: SessionManager): string | undefined {
  const newest = manager
    .getBranch()
    .filter((entry) => entry.type === "message")
    .reverse()
    .find(({ message: { role } }) => ["user", "assistant", "toolResult"].includes(role));
  if (newest?.message.role === "user") return manager.appendCustomEntry(STOPPED_ANSWER);
  const hasFailed =
    newest?.message.role === "assistant" &&
    newest.message.stopReason === "error" &&
    !wasStopped(newest.message);
  return hasFailed ? manager.appendCustomEntry(STOPPED_ANSWER, newest.id) : undefined;
}

/** The failed reply that a note is about. The note is all that a person is told of it. */
export const failedBeforeStop = (entry: SessionEntry): string | undefined =>
  entry.type === "custom" && isStoppedEntry(entry) && typeof entry.data === "string"
    ? entry.data
    : undefined;
