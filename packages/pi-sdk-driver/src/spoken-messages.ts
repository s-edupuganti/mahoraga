import type { SessionTranscriptMessage } from "@pi-gui/session-driver";
import { viewSession } from "./session-history.js";
import { transcriptFromSession } from "./session-supervisor-utils.js";

/**
 * What the person and the agent said in the thread of this file, oldest first, exactly as the thread
 * shows it: on its current branch, and not what a summary took the place of. Only reads the file.
 */
export function spokenMessages(file: string): SessionTranscriptMessage[] {
  return transcriptFromSession(viewSession(file)).filter(
    (item): item is SessionTranscriptMessage =>
      item.kind === "message" && (item.role === "user" || item.role === "assistant"),
  );
}
