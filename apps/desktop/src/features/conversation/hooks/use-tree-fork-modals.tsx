import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from "react";
import type { SessionTreeSnapshot } from "@pi-gui/session-driver/types";
import {
  type AppView,
  type DesktopAppState,
  type ForkThreadInput,
  type NewThreadEnvironment,
  type SessionExtensionNoticeRecord,
  type SessionRecord,
  type WorkspaceRecord,
} from "../../../../contracts/desktop-state";
import { applySnapshotIfNewer } from "../../../app/desktop-app-state";
import type { PiDesktopApi } from "../../../../contracts/ipc";
import { resolveRepoWorkspaceId } from "../../../../contracts/workspace-roots";
import { useTranslation } from "../../../i18n";

/** As long as the notices of extensions, which it stands among. */
const NOTICE_MS = 6_000;

interface TreeModalState {
  readonly open: boolean;
  readonly loading: boolean;
  readonly submitting: boolean;
  /** Whether it was closed too late to take the switch back. */
  readonly hasBegun?: boolean;
  readonly tree?: SessionTreeSnapshot;
  readonly error?: string;
}

interface ForkModalState {
  readonly open: boolean;
  readonly submitting: boolean;
  /** Whether it was closed too late to take the fork back. */
  readonly hasBegun?: boolean;
  readonly sourceMessageIndex: number;
  readonly messagePreview?: string;
  readonly error?: string;
}

interface UseTreeForkModalsParams {
  readonly api: PiDesktopApi | undefined;
  readonly snapshot: DesktopAppState | null;
  readonly setSnapshot: Dispatch<SetStateAction<DesktopAppState | null>>;
  readonly selectedWorkspace: WorkspaceRecord | undefined;
  readonly selectedSession: SessionRecord | undefined;
  readonly selectedSessionKey: string;
  readonly rootWorkspace: WorkspaceRecord | undefined;
  readonly activeView: AppView | undefined;
  readonly setComposerDraft: Dispatch<SetStateAction<string>>;
  readonly focusComposer: () => void;
}

export function useTreeForkModals(params: UseTreeForkModalsParams) {
  const {
    api,
    snapshot,
    setSnapshot,
    selectedWorkspace,
    selectedSession,
    selectedSessionKey,
    rootWorkspace,
    activeView,
    setComposerDraft,
    focusComposer,
  } = params;

  const [treeModalState, setTreeModalState] = useState<TreeModalState>({
    open: false,
    loading: false,
    submitting: false,
  });
  const [forkModalState, setForkModalState] = useState<ForkModalState>({
    open: false,
    submitting: false,
    sourceMessageIndex: -1,
  });

  const { t } = useTranslation();
  /** Says of a window that was closed while it waited that nothing was done. */
  const [notDone, setNotDone] = useState<SessionExtensionNoticeRecord>();
  useEffect(() => {
    if (!notDone) return undefined;
    // Now that the window is off the page. Before, it would keep the keyboard.
    focusComposer();
    const timer = window.setTimeout(() => setNotDone(undefined), NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [notDone]);
  const sayNotDone = useCallback((message: string) => {
    const createdAt = new Date().toISOString();
    setNotDone({ id: `not-done:${createdAt}`, level: "info", message, createdAt });
  }, []);

  /** What the window waits for ends with null if it can still be taken back. Otherwise it goes on. */
  const takeBack = useCallback(
    (onBegun: () => void) => {
      api?.takeBackRequest().then(
        (isTakenBack) => {
          if (!isTakenBack) onBegun();
        },
        (error: unknown) => {
          console.error("[renderer] takeBackRequest failed", error);
        },
      );
    },
    [api],
  );

  const closeTreeModal = useCallback(() => {
    if (treeModalState.submitting) {
      takeBack(() => setTreeModalState((current) => ({ ...current, hasBegun: true })));
      return;
    }
    setTreeModalState({ open: false, loading: false, submitting: false });
    focusComposer();
  }, [focusComposer, takeBack, treeModalState.submitting]);

  const openTreeModal = useCallback(() => {
    if (!api || !selectedWorkspace || !selectedSession) {
      return;
    }

    setNotDone(undefined);
    setTreeModalState({
      open: true,
      loading: true,
      submitting: false,
    });
    setComposerDraft("");

    void api
      .getSessionTree({
        workspaceId: selectedWorkspace.id,
        sessionId: selectedSession.id,
      })
      .then((tree) => {
        setTreeModalState({
          open: true,
          loading: false,
          submitting: false,
          tree,
        });
      })
      .catch((error) => {
        setTreeModalState({
          open: true,
          loading: false,
          submitting: false,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }, [api, selectedSession, selectedWorkspace, setComposerDraft]);

  const navigateTreeSelection = useCallback(
    (
      targetId: string,
      options?: { readonly summarize?: boolean; readonly customInstructions?: string },
    ) => {
      if (!api || !selectedWorkspace || !selectedSession) {
        return;
      }

      setTreeModalState((current) => ({
        ...current,
        submitting: true,
        hasBegun: false,
        error: undefined,
      }));
      void api
        .navigateSessionTree(
          {
            workspaceId: selectedWorkspace.id,
            sessionId: selectedSession.id,
          },
          targetId,
          options,
        )
        .then((done) => {
          setTreeModalState({
            open: false,
            loading: false,
            submitting: false,
          });
          if (!done) {
            sayNotDone(t("historyWindow.notDone"));
            return;
          }
          const { state, result } = done;
          applySnapshotIfNewer(setSnapshot, state);
          setComposerDraft((current) =>
            !current.trim() && result.editorText ? result.editorText : state.composerDraft,
          );
          focusComposer();
        })
        .catch((error) => {
          setTreeModalState((current) => ({
            ...current,
            submitting: false,
            error: error instanceof Error ? error.message : String(error),
          }));
        });
    },
    [
      api,
      selectedSession,
      selectedWorkspace,
      setSnapshot,
      setComposerDraft,
      focusComposer,
      sayNotDone,
      t,
    ],
  );

  const closeForkModal = useCallback(() => {
    if (forkModalState.submitting) {
      takeBack(() => setForkModalState((current) => ({ ...current, hasBegun: true })));
      return;
    }
    setForkModalState({ open: false, submitting: false, sourceMessageIndex: -1 });
  }, [forkModalState.submitting, takeBack]);

  const openForkModal = useCallback(
    (sourceMessageIndex: number, preview?: string) => {
      if (!api || !selectedWorkspace || !selectedSession) {
        return;
      }
      setNotDone(undefined);
      const trimmed = preview?.trim();
      setForkModalState({
        open: true,
        submitting: false,
        sourceMessageIndex,
        messagePreview: trimmed ? trimmed.slice(0, 280) : undefined,
      });
    },
    [api, selectedSession, selectedWorkspace],
  );

  const handleForkSubmit = useCallback(
    (environment: NewThreadEnvironment) => {
      if (!api || !selectedWorkspace || !selectedSession) {
        return;
      }
      const rootWorkspaceId =
        (snapshot
          ? resolveRepoWorkspaceId(snapshot.workspaces, selectedWorkspace.id)
          : undefined) ?? selectedWorkspace.id;
      const input: ForkThreadInput = {
        sourceWorkspaceId: selectedWorkspace.id,
        sourceSessionId: selectedSession.id,
        rootWorkspaceId,
        environment,
        sourceMessageIndex: forkModalState.sourceMessageIndex,
        position: "after",
      };
      setForkModalState((current) => ({
        ...current,
        submitting: true,
        hasBegun: false,
        error: undefined,
      }));
      void api
        .forkThread(input)
        .then((state) => {
          if (state) applySnapshotIfNewer(setSnapshot, state);
          else sayNotDone(t("forkWindow.notDone"));
          setForkModalState({
            open: false,
            submitting: false,
            sourceMessageIndex: -1,
          });
          focusComposer();
        })
        .catch((error) => {
          setForkModalState((current) => ({
            ...current,
            submitting: false,
            error: error instanceof Error ? error.message : String(error),
          }));
        });
    },
    [
      api,
      forkModalState.sourceMessageIndex,
      selectedSession,
      selectedWorkspace,
      snapshot,
      setSnapshot,
      focusComposer,
      sayNotDone,
      t,
    ],
  );

  useEffect(() => {
    setTreeModalState((current) =>
      current.open
        ? {
            open: false,
            loading: false,
            submitting: false,
          }
        : current,
    );
  }, [selectedSessionKey, activeView]);

  return {
    treeModalState,
    forkModalState,
    /** The notices of the thread, and after them that a window was closed and nothing done. */
    withNotDone: (notices: readonly SessionExtensionNoticeRecord[] | undefined) =>
      notDone ? [...(notices ?? []), notDone] : notices,
    closeTreeModal,
    openTreeModal,
    navigateTreeSelection,
    closeForkModal,
    openForkModal,
    handleForkSubmit,
    canUseWorktree: Boolean(rootWorkspace),
  };
}
