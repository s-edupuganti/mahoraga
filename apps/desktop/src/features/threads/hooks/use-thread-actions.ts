import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { DesktopAppState, WorkspaceSessionTarget } from "../../../../contracts/desktop-state";
import type { PiDesktopApi } from "../../../../contracts/ipc";
import {
  nonCompletedBindingForSession,
  type ScheduledTaskRecord,
} from "../../../../contracts/scheduled-tasks";
import type { ScheduledEditorState } from "../../scheduled-tasks/scheduled-task-editor";
import {
  buildThreadActions,
  type ThreadAction,
  type ThreadActionHandlers,
  type ThreadActionSubject,
} from "../thread-actions";

interface UseThreadActionsParams {
  readonly api: PiDesktopApi | undefined;
  readonly setSnapshot: Dispatch<SetStateAction<DesktopAppState | null>>;
  readonly updateSnapshot: (
    setSnapshot: Dispatch<SetStateAction<DesktopAppState | null>>,
    action: () => Promise<DesktopAppState>,
  ) => Promise<DesktopAppState>;
  readonly scheduledTasks: readonly ScheduledTaskRecord[];
  readonly sidebarCollapsed: boolean;
  readonly openScheduledEditor: (editor: ScheduledEditorState) => void;
  /** Sends the open thread's debounced draft now, before an action can deselect that thread. */
  readonly flushComposerDraft: () => void;
}

/** Where a thread menu is open: a sidebar row's right-click menu, or the thread header. */
type OpenThreadMenu =
  | { readonly surface: "sidebar"; readonly sessionId: string }
  | { readonly surface: "header"; readonly sessionId: string };

export interface ThreadMenuState {
  readonly platform: NodeJS.Platform;
  readonly openMenu: OpenThreadMenu | null;
  readonly renameSessionId: string | null;
  readonly renameDraft: string;
  readonly setRenameDraft: Dispatch<SetStateAction<string>>;
  readonly menuWrapRef: RefObject<HTMLDivElement | null>;
  readonly renamePanelRef: RefObject<HTMLFormElement | null>;
  readonly openSidebarMenu: (sessionId: string) => void;
  readonly toggleHeaderMenu: (sessionId: string) => void;
  readonly closeHeaderMenu: (keepSessionId?: string) => void;
  readonly consumeRenameInitialSelect: () => boolean;
  readonly submitRename: (subject: ThreadActionSubject) => void;
  readonly cancelRename: () => void;
  /**
   * The shared action list every thread menu, shortcut and the command palette
   * use. Running an action closes any open thread menu first.
   */
  readonly actionsFor: (subject: ThreadActionSubject) => readonly ThreadAction[];
  readonly archive: (target: WorkspaceSessionTarget) => void;
  readonly restore: (target: WorkspaceSessionTarget) => void;
  readonly setPinned: (target: WorkspaceSessionTarget, pinned: boolean) => void;
}

export function useThreadActions({
  api,
  setSnapshot,
  updateSnapshot,
  scheduledTasks,
  sidebarCollapsed,
  openScheduledEditor,
  flushComposerDraft,
}: UseThreadActionsParams): ThreadMenuState {
  const [openMenu, setOpenMenu] = useState<OpenThreadMenu | null>(null);
  const [renameSessionId, setRenameSessionId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const renameNeedsSelectRef = useRef(false);
  const menuWrapRef = useRef<HTMLDivElement | null>(null);
  const renamePanelRef = useRef<HTMLFormElement | null>(null);

  useEffect(() => {
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (!menuWrapRef.current?.contains(target) && !renamePanelRef.current?.contains(target)) {
        setOpenMenu(null);
        setRenameSessionId(null);
        setRenameDraft("");
        renameNeedsSelectRef.current = false;
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) {
        setOpenMenu(null);
        setRenameSessionId(null);
        setRenameDraft("");
        renameNeedsSelectRef.current = false;
      }
    };
    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  const targetFor = (subject: ThreadActionSubject): WorkspaceSessionTarget => ({
    workspaceId: subject.workspaceId,
    sessionId: subject.session.id,
  });
  const mutate = (action: (desktopApi: PiDesktopApi) => Promise<DesktopAppState>) => {
    if (!api) return;
    void updateSnapshot(setSnapshot, () => action(api)).catch((error: unknown) => {
      console.error("[renderer] updateSnapshot failed", error);
    });
  };
  // Archiving the open thread selects another one, which drops a draft still in its debounce.
  const archive = (target: WorkspaceSessionTarget) => {
    flushComposerDraft();
    mutate((desktopApi) => desktopApi.archiveSession(target));
  };
  const restore = (target: WorkspaceSessionTarget) =>
    mutate((desktopApi) => desktopApi.unarchiveSession(target));
  const setPinned = (target: WorkspaceSessionTarget, pinned: boolean) =>
    mutate((desktopApi) => desktopApi.setSessionPinned(target, pinned));

  const platform = api?.platform ?? "linux";
  const handlers: ThreadActionHandlers = {
    platform,
    hasScheduledTask: (subject) =>
      Boolean(nonCompletedBindingForSession(scheduledTasks, subject.session.id)),
    startRename: (subject) => {
      // The rename field lives in the sidebar row, so show the sidebar first.
      if (sidebarCollapsed) mutate((desktopApi) => desktopApi.setSidebarCollapsed(false));
      renameNeedsSelectRef.current = true;
      setRenameSessionId(subject.session.id);
      setRenameDraft(subject.session.title);
    },
    setPinned: (subject, pinned) => setPinned(targetFor(subject), pinned),
    archive: (subject) => archive(targetFor(subject)),
    restore: (subject) => restore(targetFor(subject)),
    markRead: (subject) => mutate((desktopApi) => desktopApi.markSessionRead(targetFor(subject))),
    openScheduledTask: (subject) => {
      const binding = nonCompletedBindingForSession(scheduledTasks, subject.session.id);
      openScheduledEditor(
        binding
          ? { mode: "edit", taskId: binding.id }
          : {
              mode: "create",
              prefill: {
                target: {
                  kind: "existing-thread",
                  workspaceId: subject.workspaceId,
                  sessionId: subject.session.id,
                },
              },
            },
      );
    },
    copySessionId: (subject) => {
      void navigator.clipboard.writeText(subject.session.id).catch((error: unknown) => {
        console.error("[renderer] navigator.clipboard.writeText failed", error);
      });
    },
  };

  return {
    platform,
    openMenu,
    renameSessionId,
    renameDraft,
    setRenameDraft,
    menuWrapRef,
    renamePanelRef,
    openSidebarMenu: (sessionId) => {
      setRenameSessionId(null);
      setRenameDraft("");
      renameNeedsSelectRef.current = false;
      setOpenMenu({ surface: "sidebar", sessionId });
    },
    toggleHeaderMenu: (sessionId) => {
      setRenameSessionId(null);
      setRenameDraft("");
      renameNeedsSelectRef.current = false;
      setOpenMenu((current) =>
        current?.surface === "header" && current.sessionId === sessionId
          ? null
          : { surface: "header", sessionId },
      );
    },
    closeHeaderMenu: (keepSessionId) => {
      setOpenMenu((current) =>
        current?.surface === "header" &&
        (keepSessionId === undefined || current.sessionId !== keepSessionId)
          ? null
          : current,
      );
    },
    consumeRenameInitialSelect: () => {
      const shouldSelect = renameNeedsSelectRef.current;
      renameNeedsSelectRef.current = false;
      return shouldSelect;
    },
    submitRename: (subject) => {
      const nextTitle = renameDraft.trim();
      setRenameSessionId(null);
      setRenameDraft("");
      renameNeedsSelectRef.current = false;
      if (!nextTitle || nextTitle === subject.session.title) return;
      mutate((desktopApi) => desktopApi.renameSession(targetFor(subject), nextTitle));
    },
    cancelRename: () => {
      setRenameSessionId(null);
      setRenameDraft("");
      renameNeedsSelectRef.current = false;
    },
    actionsFor: (subject) =>
      buildThreadActions(subject, handlers).map((action) => ({
        ...action,
        run: () => {
          setOpenMenu(null);
          action.run();
        },
      })),
    archive,
    restore,
    setPinned,
  };
}
