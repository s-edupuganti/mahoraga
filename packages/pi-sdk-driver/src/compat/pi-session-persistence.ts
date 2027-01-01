import { existsSync, rmSync } from "node:fs";

/**
 * Compatibility boundary for Pi 0.99 session persistence.
 *
 * Pi defers its first session-file write. The desktop needs an early write after
 * metadata changes, but Pi does not currently expose that operation publicly.
 * Keep the private shape and its `flushed` bookkeeping isolated here so an
 * upstream API change has one explicit failure point.
 */
interface PersistablePiSessionManager {
  _rewriteFile?: () => void;
  flushed?: boolean;
  sessionFile?: string;
}

export function forcePersistPiSession(sessionManager: object): void {
  const compatibleManager = sessionManager as PersistablePiSessionManager;
  // Once the file exists, Pi appends each entry itself. Rewriting it from
  // memory would drop turns another Pi process appended to the same file.
  if (compatibleManager.flushed) {
    return;
  }
  const rewriteFile = compatibleManager._rewriteFile;
  if (!rewriteFile) {
    return;
  }

  const { sessionFile } = compatibleManager;
  const isNew = sessionFile !== undefined && !existsSync(sessionFile);
  try {
    rewriteFile.call(sessionManager);
  } catch (error) {
    // Pi makes the file with the next message, and refuses if half a one is there.
    if (isNew) rmSync(sessionFile, { force: true });
    throw error;
  }
  // Pi switches from create to append after its first write. Keep that
  // private state aligned when pi-gui forces the write early.
  compatibleManager.flushed = true;
}
