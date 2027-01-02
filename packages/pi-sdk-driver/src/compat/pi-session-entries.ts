import type { FileEntry, SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";

/**
 * Private Pi 1.12 hooks for a session's entries in memory. Pi has no public way to give an open
 * session the entries it could not read, to say that its file exists after a first write that failed,
 * or to branch a new file off a session that is only in memory. None of these writes anything.
 */
interface PiSessionInMemory {
  persist?: boolean;
  sessionFile?: string;
  sessionDir?: string;
  fileEntries?: readonly FileEntry[];
  _buildIndex?: () => void;
  _appendEntry?: (entry: SessionEntry) => void;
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

/**
 * Pi 1.12 forgets an entry that it could not save, and with it what a person or the model said. Here
 * it stays and the session goes on from it, as before, so it can still be saved or taken back.
 */
export function keepPiEntriesThatFail(sessionManager: SessionManager): void {
  const compatibleManager = sessionManager as unknown as PiSessionInMemory;
  const append = compatibleManager._appendEntry?.bind(sessionManager);
  if (!append) {
    throw new Error("The bundled Pi runtime does not support saving a session later.");
  }
  compatibleManager._appendEntry = (entry) => {
    try {
      append(entry);
    } catch (error) {
      setPiSessionEntries(sessionManager, [...(compatibleManager.fileEntries ?? []), entry]);
      throw error;
    }
  };
}

/** Whether Pi appends to the session's file, instead of creating it with the next entry. */
export function piSessionFileExists(sessionManager: SessionManager): boolean {
  return (sessionManager as unknown as PiSessionInMemory).flushed === true;
}

export function markPiSessionFileExists(sessionManager: SessionManager): void {
  (sessionManager as unknown as PiSessionInMemory).flushed = true;
}

/** From now on this session in memory counts as that file, and a branch of it is saved in `folder`. */
export function branchPiSessionFrom(
  sessionManager: SessionManager,
  file: string,
  folder: string,
): void {
  const compatibleManager = sessionManager as unknown as PiSessionInMemory;
  Object.assign(compatibleManager, { persist: true, sessionFile: file, sessionDir: folder });
}
