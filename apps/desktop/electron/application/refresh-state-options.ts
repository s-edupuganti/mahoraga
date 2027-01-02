import type { AppView, ComposerDraftSyncSource } from "../../contracts/desktop-state";

/** Options accepted by the application state projector. */
export interface RefreshStateOptions {
  readonly selectedWorkspaceId?: string;
  readonly selectedSessionId?: string;
  readonly composerDraft?: string;
  readonly composerDraftSyncSource?: ComposerDraftSyncSource;
  /**
   * Takes away what the app says above the box of the selected thread. Only for what a person does:
   * agents, child threads and scheduled tasks can change any thread while that one is in view.
   */
  readonly clearLastError?: boolean;
  readonly refreshWorktrees?: boolean;
  readonly activeView?: AppView;
  readonly markSelectedSessionViewed?: boolean;
  readonly hydrateSelectedSession?: boolean;
  readonly emitState?: boolean;
  readonly persistState?: boolean;
  readonly publishSelectedTranscript?: boolean;
  /** Its folder is deleted, and what was written in its threads goes too. */
  readonly deletedWorkspaceId?: string | undefined;
}
