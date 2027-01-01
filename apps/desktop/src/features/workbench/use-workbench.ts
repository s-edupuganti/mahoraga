import { useCallback, useEffect, useRef, useState, type SetStateAction } from "react";
import type { SessionRef } from "@pi-gui/session-driver/types";
import type { DesktopAppState } from "../../../contracts/desktop-state";
import type { PiDesktopApi } from "../../../contracts/ipc";
import type { TaskWorkbenchTemplate, ToolRef } from "../../../contracts/workbench";
import { isWithoutGit } from "../../lib/without-git";
import type { FileWorkbenchTabs } from "./file-workbench-state";
import {
  activeWorkbenchTool,
  applyWorkbenchActions,
  initialWorkbenchView,
  restoreWorkbenchView,
  type WorkbenchAction,
  type WorkspaceFileReference,
} from "./workbench-state";

interface WorkbenchEntry {
  /** Null while nothing was saved or chosen here: its first tab then fits the folder as it is now. */
  view: TaskWorkbenchTemplate | null;
  restore: "loading" | "ready" | "failed";
  pendingActions: WorkbenchAction[];
  latestSave: number;
  error: string;
}

interface UseWorkbenchOptions {
  readonly api: PiDesktopApi | undefined;
  readonly target: SessionRef | null;
  /** Tells which folders are without Git. */
  readonly snapshot: DesktopAppState | null;
}

let saveSequence = 0;
const SAVE_ERROR = "Couldn't save tool tabs. They are kept in this window.";

function targetKey(target: SessionRef): string {
  return JSON.stringify([target.workspaceId, target.sessionId]);
}

/** Each window owns this map. Host templates are read once, never subscribed to as live state. */
export function useWorkbench({ api, target, snapshot }: UseWorkbenchOptions) {
  const entries = useRef(new Map<string, WorkbenchEntry>());
  const pendingRestores = useRef(new Set<string>());
  const mounted = useRef(true);
  const [, setRevision] = useState(0);
  const current = useRef({ api, target, snapshot });
  current.current = { api, target, snapshot };

  const publish = useCallback(() => {
    if (mounted.current) setRevision((revision) => revision + 1);
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const ensureEntry = useCallback((ref: SessionRef): WorkbenchEntry => {
    const key = targetKey(ref);
    const existing = entries.current.get(key);
    if (existing) return existing;
    const entry: WorkbenchEntry = {
      view: null,
      restore: "loading",
      pendingActions: [],
      latestSave: 0,
      error: "",
    };
    entries.current.set(key, entry);
    return entry;
  }, []);

  const viewOf = useCallback(
    (ref: SessionRef, entry: WorkbenchEntry | undefined): TaskWorkbenchTemplate =>
      entry?.view ??
      initialWorkbenchView(
        ref.workspaceId,
        isWithoutGit(current.current.snapshot, ref.workspaceId),
      ),
    [],
  );

  const persist = useCallback(
    (ref: SessionRef, entry: WorkbenchEntry) => {
      const desktopApi = current.current.api;
      if (!desktopApi) return;
      const sequence = ++saveSequence;
      const template = viewOf(ref, entry);
      entry.latestSave = sequence;
      // Capture the target and value now. A task switch cannot redirect a delayed save.
      // Main serializes disk writes. Dispatch immediately so a slow write cannot delay this
      // window's next gesture until after a newer gesture made in another window.
      void desktopApi.saveTaskWorkbenchTemplate({ target: ref, template, sequence }).then(
        () => {
          if (entry.latestSave === sequence && entry.error === SAVE_ERROR) {
            entry.error = "";
            publish();
          }
        },
        () => {
          if (entry.latestSave === sequence) {
            entry.error = SAVE_ERROR;
            publish();
          }
        },
      );
    },
    [publish, viewOf],
  );

  const restore = useCallback(
    (ref: SessionRef) => {
      const desktopApi = current.current.api;
      if (!desktopApi) return;
      const key = targetKey(ref);
      const entry = ensureEntry(ref);
      if (entry.restore === "ready" || pendingRestores.current.has(key)) return;
      pendingRestores.current.add(key);
      entry.restore = "loading";
      entry.error = "";
      publish();
      void desktopApi.getTaskWorkbenchTemplate(ref).then(
        (saved) => {
          const hasPendingActions = entry.pendingActions.length > 0;
          const restored = restoreWorkbenchView(
            viewOf(ref, undefined),
            saved,
            entry.pendingActions,
          );
          entry.view = saved || hasPendingActions ? restored.view : null;
          entry.error = restored.error;
          entry.pendingActions = [];
          entry.restore = "ready";
          pendingRestores.current.delete(key);
          // Restoring alone never writes. Only explicit actions waiting for this read may save.
          if (hasPendingActions) persist(ref, entry);
          publish();
        },
        () => {
          entry.restore = "failed";
          entry.error = "Couldn't restore saved tool tabs. Your current tabs are still available.";
          pendingRestores.current.delete(key);
          publish();
        },
      );
    },
    [ensureEntry, persist, publish, viewOf],
  );

  const workspaceId = target?.workspaceId;
  const sessionId = target?.sessionId;
  useEffect(() => {
    if (workspaceId && sessionId) restore({ workspaceId, sessionId });
  }, [api, restore, sessionId, workspaceId]);

  const apply = useCallback(
    (ref: SessionRef, actions: readonly WorkbenchAction[]) => {
      const entry = ensureEntry(ref);
      const before = viewOf(ref, entry);
      const result = applyWorkbenchActions(before, actions);
      const next = result.view;
      if (result.error) {
        entry.error = result.error;
        publish();
      }
      if (next === before && entry.restore === "ready") return;
      entry.view = next;
      if (entry.restore !== "ready") {
        entry.pendingActions.push(...actions);
        publish();
        return;
      }
      entry.error = result.error;
      publish();
      persist(ref, entry);
    },
    [ensureEntry, persist, publish, viewOf],
  );

  const dispatch = useCallback(
    (action: WorkbenchAction) => {
      const ref = current.current.target;
      if (ref) apply(ref, [action]);
    },
    [apply],
  );
  const openTool = useCallback(
    (tool: ToolRef) => dispatch({ type: "open-tool", tool }),
    [dispatch],
  );
  const activateTool = useCallback(
    (toolId: string) => dispatch({ type: "activate-tool", toolId }),
    [dispatch],
  );
  const closeTool = useCallback(
    (toolId: string) => dispatch({ type: "close-tool", toolId }),
    [dispatch],
  );
  const showChooser = useCallback(() => dispatch({ type: "show-chooser" }), [dispatch]);
  const setVisibility = useCallback(
    (visibility: "visible" | "hidden") => dispatch({ type: "set-visibility", visibility }),
    [dispatch],
  );
  const toggleVisibility = useCallback(() => {
    const ref = current.current.target;
    if (!ref) return;
    const { visibility } = viewOf(ref, ensureEntry(ref));
    dispatch({
      type: "set-visibility",
      visibility: visibility === "visible" ? "hidden" : "visible",
    });
  }, [dispatch, ensureEntry, viewOf]);

  const setFiles = useCallback(
    (update: SetStateAction<FileWorkbenchTabs>, checkoutId?: string) => {
      const ref = current.current.target;
      if (!ref) return;
      const { files } = viewOf(ref, ensureEntry(ref));
      const nextTabs = typeof update === "function" ? update(files.tabs) : update;
      const nextWorkspaceId = checkoutId ?? files.workspaceId;
      if (nextTabs === files.tabs && nextWorkspaceId === files.workspaceId) return;
      apply(ref, [{ type: "set-files", files: { workspaceId: nextWorkspaceId, tabs: nextTabs } }]);
    },
    [apply, ensureEntry, viewOf],
  );

  const setChanges = useCallback(
    (update: SetStateAction<TaskWorkbenchTemplate["changes"]>) => {
      const ref = current.current.target;
      if (!ref) return;
      const { changes } = viewOf(ref, ensureEntry(ref));
      const next = typeof update === "function" ? update(changes) : update;
      if (
        next.workspaceId === changes.workspaceId &&
        next.selectedPath === changes.selectedPath &&
        JSON.stringify(next.scope) === JSON.stringify(changes.scope)
      )
        return;
      apply(ref, [{ type: "set-changes", changes: next }]);
    },
    [apply, ensureEntry, viewOf],
  );

  /** Opens a file without a look whether it is there. Its page says so when it is not. */
  const showFile = useCallback(
    (file: WorkspaceFileReference) => dispatch({ type: "open-file", file }),
    [dispatch],
  );

  const openFile = useCallback(
    async (file: WorkspaceFileReference): Promise<void> => {
      const { target: ref, api: desktopApi } = current.current;
      if (!ref || !desktopApi) return;
      // Host validation must succeed before a transcript link changes any tab state.
      await desktopApi.readWorkspaceFile(file.workspaceId, file.path);
      // The link belongs to the task shown when it was opened; a task switch during the read cancels it.
      const latest = current.current.target;
      if (!latest || targetKey(latest) !== targetKey(ref)) return;
      apply(ref, [{ type: "open-file", file }]);
    },
    [apply],
  );

  const retryRestore = useCallback(() => {
    const ref = current.current.target;
    if (ref) restore(ref);
  }, [restore]);

  const entry = target ? entries.current.get(targetKey(target)) : undefined;
  const view = viewOf(target ?? { workspaceId: "", sessionId: "" }, entry);
  return {
    view,
    activeTool: activeWorkbenchTool(view),
    ready: entry?.restore === "ready",
    error: entry?.error ?? "",
    openTool,
    activateTool,
    closeTool,
    showChooser,
    setVisibility,
    toggleVisibility,
    setFiles,
    setChanges,
    openFile,
    showFile,
    retryRestore,
  };
}
