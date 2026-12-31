import type { FileEntry, SessionManager } from "@earendil-works/pi-coding-agent";

/**
 * Private Pi 1.4 hooks for a session's entries in memory. Pi has no public way to give an open
 * session the entries it could not read, or to say that its file exists after a first write that
 * failed. Neither writes anything.
 */
interface PiSessionInMemory {
  fileEntries?: readonly FileEntry[];
  _buildIndex?: () => void;
  flushed?: boolean;
}

export function setPiSessionEntries(
  sessionManager: SessionManager,
  entries: readonly FileEntry[],
): void {
  const compatibleManager = sessionManager as unknown as PiSessionInMemory;
  const { _buildIndex: buildIndex } = compatibleManager;
  if (!compatibleManager.fileEntries || !buildIndex) {
    throw new Error("The bundled Pi runtime does not support opening a damaged session.");
  }
  compatibleManager.fileEntries = entries;
  buildIndex.call(sessionManager);
}

/** Whether Pi appends to the session's file, instead of creating it with the next entry. */
export function piSessionFileExists(sessionManager: SessionManager): boolean {
  return (sessionManager as unknown as PiSessionInMemory).flushed === true;
}

export function markPiSessionFileExists(sessionManager: SessionManager): void {
  (sessionManager as unknown as PiSessionInMemory).flushed = true;
}
