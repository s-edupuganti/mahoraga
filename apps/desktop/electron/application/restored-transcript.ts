import type { TranscriptMessage } from "../../contracts/desktop-state";

interface Position {
  readonly transcript: readonly TranscriptMessage[] | undefined;
  readonly runningSince?: string;
}

/**
 * The driver has just reopened an idle runtime. Its earlier UI events can
 * still be draining. Preserve notices and summaries appended meanwhile, but
 * never overwrite a new turn, optimistic message or replaced transcript.
 */
export function restoredTimeline(
  before: Position,
  current: Position,
  history: readonly TranscriptMessage[],
): readonly TranscriptMessage[] | undefined {
  if (current.runningSince && current.runningSince !== before.runningSince) return undefined;
  if (before.transcript === current.transcript) return history;
  const previous = before.transcript ?? [];
  const now = current.transcript;
  if (!now || now.length <= previous.length || !previous.every((row, i) => row === now[i]))
    return undefined;
  const appended = now.slice(previous.length);
  if (!appended.every((row) => row.kind === "activity" || row.kind === "summary")) return undefined;
  return [...history, ...appended];
}
