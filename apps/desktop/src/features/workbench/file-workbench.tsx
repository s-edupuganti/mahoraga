import { useState, type Dispatch, type SetStateAction } from "react";
import type { WorkspaceRecord, WorktreeRecord } from "../../../contracts/desktop-state";
import type { PiDesktopApi } from "../../../contracts/ipc";
import { FileEditorPane } from "./file-editor-pane";
import { FileExplorer } from "./file-explorer";
import { activateFile, closeFile, openFile, type FileWorkbenchTabs } from "./file-workbench-state";
import { useTurnsOver, useWorkspaceFiles } from "./use-workspace-files";

interface FileWorkbenchProps {
  readonly api: PiDesktopApi;
  /** Undefined when the folder is no longer open. */
  readonly workspace: WorkspaceRecord | undefined;
  readonly worktree: WorktreeRecord | undefined;
  readonly sessionStatus: string | undefined;
  readonly tabs: FileWorkbenchTabs;
  readonly onTabsChange: Dispatch<SetStateAction<FileWorkbenchTabs>>;
}

export function FileWorkbench({
  api,
  workspace,
  worktree,
  sessionStatus,
  tabs,
  onTabsChange,
}: FileWorkbenchProps) {
  const turnsOver = useTurnsOver(sessionStatus === "running");
  const [refreshes, setRefreshes] = useState(0);
  const revision = turnsOver + refreshes;
  const { files, failed } = useWorkspaceFiles({
    api,
    workspaceId: workspace?.id,
    isLooking: true,
    revision,
  });
  if (!workspace) {
    return (
      <p className="workbench__unavailable" role="status">
        This file checkout is unavailable.
      </p>
    );
  }

  return (
    <section
      className="side-panel file-workbench file-workbench--split"
      data-testid="file-workbench"
    >
      <FileEditorPane
        api={api}
        tabs={tabs}
        worktree={worktree}
        workspace={workspace}
        revision={revision}
        onActivate={(path) => onTabsChange((current) => activateFile(current, path))}
        onClose={(path) => onTabsChange((current) => closeFile(current, path))}
      />
      <FileExplorer
        key={workspace.id}
        workspaceId={workspace.id}
        failed={failed}
        files={files}
        selectedPath={tabs.active}
        onRefresh={() => setRefreshes((count) => count + 1)}
        onSelect={(path) => onTabsChange((current) => openFile(current, path))}
      />
    </section>
  );
}
