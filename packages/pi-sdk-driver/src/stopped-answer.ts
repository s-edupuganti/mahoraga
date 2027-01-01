import type { SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { STOPPED_ANSWER, type SessionTranscriptCustomMessage } from "@pi-gui/session-driver";

/** What Node says of a request that was stopped before it was sent. */
const NEVER_SENT = "This operation was aborted";

interface Reply {
  readonly stopReason?: unknown;
  readonly errorMessage?: unknown;
}

/**
 * Whether Pi ended a reply because of a Stop. It calls the reply "aborted" if the model was already
 * asked for it. During a step the Stop comes before that, and the request that follows fails.
 */
export function wasStopped({ stopReason, errorMessage }: Reply): boolean {
  return stopReason === "aborted" || (stopReason === "error" && errorMessage === NEVER_SENT);
}

/**
 * Whether a reply that was stopped needs a line that says so. A step that the Stop ended tells it in
 * its own row, so `stepFailed` is about the steps right before the reply. One that failed by itself
 * did so before the model was asked again, and then the reply is "aborted".
 */
export const needsLine = (reply: Reply, stepFailed: boolean) =>
  wasStopped(reply) && (reply.stopReason === "aborted" || !stepFailed);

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
 * While Pi waits to ask again after an error, a Stop leaves nothing in the thread: it ends with the
 * failed reply, as it would if the app were just gone. So this notes it there, and gives the note's ID.
 */
export function noteStop(manager: SessionManager): string | undefined {
  const newest = manager
    .getBranch()
    .flatMap((entry) => (entry.type === "message" ? [entry.message] : []))
    .reverse()
    .find(({ role }) => role === "user" || role === "assistant" || role === "toolResult");
  const hasNoEnd =
    newest?.role === "user" ||
    (newest?.role === "assistant" && newest.stopReason === "error" && !wasStopped(newest));
  return hasNoEnd ? manager.appendCustomEntry(STOPPED_ANSWER) : undefined;
}
