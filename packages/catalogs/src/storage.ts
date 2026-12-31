import type {
  SessionCatalogEntry,
  SessionCatalogSnapshot,
  SessionRef,
  WorkspaceCatalogEntry,
  WorkspaceCatalogSnapshot,
  WorkspaceId,
  WorktreeCatalogEntry,
  WorktreeCatalogSnapshot,
  WorktreeId,
} from "./types.js";

export interface CatalogStorage {
  workspaces: {
    listWorkspaces(): Promise<WorkspaceCatalogSnapshot>;
    getWorkspace(workspaceId: WorkspaceId): Promise<WorkspaceCatalogEntry | undefined>;
    upsertWorkspace(entry: WorkspaceCatalogEntry): Promise<void>;
    deleteWorkspace(workspaceId: WorkspaceId): Promise<void>;
  };
  sessions: {
    listSessions(workspaceId?: WorkspaceId): Promise<SessionCatalogSnapshot>;
    getSession(
      sessionRef: SessionRef,
      options?: { fresh: true },
    ): Promise<SessionCatalogEntry | undefined>;
    /**
     * Recheck the file and merge archivedAt into the latest entry in one
     * serialized mutation. Only a runtime opened via the legacy index may
     * promote that matching path into the row. A live writer may include its
     * metadata in this same commit. Return undefined on mismatch.
     */
    setArchivedAtForFile?(
      sessionRef: SessionRef,
      sessionFile: string | undefined,
      archivedAt: string | undefined,
      options?: {
        readonly allowIndex?: boolean;
        readonly snapshot?: SessionCatalogEntry;
        /** A cold write never promotes an index. Null requires it to stay absent. */
        readonly expectedIndex?: string | null;
      },
    ): Promise<SessionCatalogEntry | undefined>;
    /** Update the same existing file and its index together, keeping archive and Stop marks. */
    updateSessionKeepingArchive?(
      entry: SessionCatalogEntry,
      options?: { readonly allowIndex?: boolean },
    ): Promise<boolean>;
    /** Writes the entry; its stoppedReplyId is ignored, the stored one is kept. */
    upsertSession(entry: SessionCatalogEntry): Promise<void>;
    /**
     * The only writer of stoppedReplyId: sets it, or clears it with undefined. It is kept
     * apart from the entry, so it holds before the entry exists and through any entry
     * rewrite; only deleting the session removes it.
     */
    setStoppedReplyId(sessionRef: SessionRef, replyId: string | undefined): Promise<void>;
    /**
     * Sets archivedAt in one serialized step with reading the session's stopped-run mark, and
     * refuses (resolves false, writing nothing) when the mark is on `newestReplyId`, the
     * reply the caller is about to count as completed, or when the session has no entry
     * in its workspace. If supplied, the file (including its absence) must still
     * match. Only a runtime opened via the legacy index may adopt that index
     * into a row with no file. Optional metadata is written in this same commit.
     * Omission is reserved for legacy callers.
     */
    archiveSessionUnlessStopped(
      sessionRef: SessionRef,
      archivedAt: string,
      newestReplyId: string | undefined,
      expected?: {
        readonly file: string | undefined;
        readonly allowIndex?: boolean;
        readonly snapshot?: SessionCatalogEntry;
      },
    ): Promise<boolean>;
    deleteSession(sessionRef: SessionRef): Promise<void>;
  };
  worktrees: {
    listWorktrees(workspaceId?: WorkspaceId): Promise<WorktreeCatalogSnapshot>;
    getWorktree(worktreeId: WorktreeId): Promise<WorktreeCatalogEntry | undefined>;
    upsertWorktree(entry: WorktreeCatalogEntry): Promise<void>;
    deleteWorktree(worktreeId: WorktreeId): Promise<void>;
    replaceWorkspaceWorktrees(
      workspaceId: WorkspaceId,
      entries: readonly WorktreeCatalogEntry[],
    ): Promise<void>;
  };
}

export interface SessionFileCatalogStorage extends CatalogStorage {
  getSessionFile(sessionRef: SessionRef): Promise<string | undefined>;
  setSessionFile(sessionRef: SessionRef, sessionFile: string): Promise<void>;
  deleteSessionFile(sessionRef: SessionRef): Promise<void>;
  /** Reconcile the workspace, keeping Stop marks and each same file's committed archive state. */
  replaceWorkspaceSessions(
    workspaceId: WorkspaceId,
    entries: readonly SessionCatalogEntry[],
    sessionFiles: Readonly<Record<string, string>>,
  ): Promise<void>;
}
