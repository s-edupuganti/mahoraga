import type { TurnChangeSummary } from "../../../contracts/review";
import type { TimelineToolCall, TimelineTranscriptItem } from "../../../contracts/timeline-types";
import { extractFilename } from "./write-tool";

/** The agent's own tools that write one file each, and say which. */
const WRITES: ReadonlySet<string> = new Set(["write", "edit"]);
/** These change no file. After any other step nobody knows which files are new. */
const READS: ReadonlySet<string> = new Set(["read", "grep", "find", "ls"]);

/**
 * What the agent's own tools wrote in one turn. A folder without Git has no picture of before, so
 * this is all that is known there: which files, but not how many lines.
 */
export interface WrittenFiles extends TurnChangeSummary {
  /** Another step ran too, and can have changed files that are not in this list. */
  readonly mayBeMore: boolean;
}

export function isWrittenFiles(turn: TurnChangeSummary): turn is WrittenFiles {
  return "mayBeMore" in turn;
}

/** One entry for each turn that is over and wrote a file in the folder. */
export function writtenFiles(
  transcript: readonly TimelineTranscriptItem[],
  folder: { readonly id: string; readonly path: string },
  isLastTurnRunning: boolean,
): readonly WrittenFiles[] {
  const turns: TimelineTranscriptItem[][] = [];
  for (const item of transcript) {
    if (item.kind === "message" && item.role === "user") turns.push([item]);
    else turns.at(-1)?.push(item);
  }
  if (isLastTurnRunning) turns.pop();
  return turns.flatMap((items) => {
    const steps = items.filter((item): item is TimelineToolCall => item.kind === "tool");
    const written = steps.filter(
      ({ toolName, status }) => WRITES.has(toolName) && status === "success",
    );
    const paths = written.map(({ input }) => pathInFolder(extractFilename(input), folder.path));
    const files = [...new Set(paths.filter((path) => path !== null))];
    if (files.length === 0) return [];
    const mayBeMore =
      paths.includes(null) ||
      steps.some(({ toolName }) => !WRITES.has(toolName) && !READS.has(toolName));
    return {
      // No checkpoint was made. A row with the same ID is not drawn again, so the ID says it all.
      checkpointId: `written:${items[0]?.id}:${files.length}:${mayBeMore}`,
      checkoutId: folder.id,
      entryIds: items.flatMap((item) =>
        item.kind === "message" ? [item.sourceMessageId ?? item.id] : [],
      ),
      files: files.map((path) => ({ path, lines: null })),
      mayBeMore,
    };
  });
}

/** Where a tool wrote, seen from the folder. Null outside of it, and where that is not certain. */
function pathInFolder(named: string, folder: string): string | null {
  const path = named.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ").replace(/^@/, "");
  if (!path || /^(~|file:|[A-Za-z]:[\\/])/.test(path)) return null;
  const parts: string[] = [];
  for (const part of (path.startsWith("/") ? path : `${folder}/${path}`).split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  const whole = `/${parts.join("/")}`;
  const root = `${folder.replace(/\/+$/, "")}/`;
  return whole.startsWith(root) ? whole.slice(root.length) : null;
}
