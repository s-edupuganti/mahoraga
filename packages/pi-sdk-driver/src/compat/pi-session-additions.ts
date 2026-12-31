import { dirname } from "node:path";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { openSession, viewSession } from "../session-history.js";

/**
 * Opens a session to go on with it, also when nothing can be added to its file right now. Pi first
 * ends a last line that was cut off, and fails when there is no room for that one character.
 */
export async function openForAdding(file: string): Promise<SessionManager> {
  try {
    return await openSession(file);
  } catch (error) {
    const { cause } = error as { readonly cause?: { readonly code?: unknown } };
    if (cause?.code === undefined) throw error;
    // Pi 1.4 has no public way to go on in a file that it did not open itself.
    return Object.assign(await viewSession(file), {
      persist: true,
      sessionFile: file,
      sessionDir: dirname(file),
      flushed: true,
    });
  }
}
