import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { PiDesktopApi } from "../../../contracts/ipc";
import { workspaceFileLists, type WorkspaceFileList } from "./workspace-file-lists";

const NOTHING: WorkspaceFileList = { files: null, failed: false };

/**
 * The files of a folder. It is read when somebody begins to look at them, and again for each new
 * `revision` while they look.
 */
export function useWorkspaceFiles({
  api,
  workspaceId,
  isLooking,
  revision = 0,
}: {
  readonly api: PiDesktopApi | undefined;
  readonly workspaceId: string | undefined;
  readonly isLooking: boolean;
  readonly revision?: number;
}): WorkspaceFileList {
  const subscribe = useCallback(
    (listener: () => void) =>
      api && workspaceId
        ? workspaceFileLists(api).subscribe(workspaceId, listener)
        : () => undefined,
    [api, workspaceId],
  );
  const list = useSyncExternalStore(subscribe, () =>
    api && workspaceId ? workspaceFileLists(api).get(workspaceId) : NOTHING,
  );
  useEffect(() => {
    if (!api || !workspaceId) return;
    if (isLooking) workspaceFileLists(api).refresh(workspaceId);
    else workspaceFileLists(api).prepare(workspaceId);
  }, [api, workspaceId, isLooking, revision]);
  return list;
}

/** How many turns of the agent were over since this began to look. */
export function useTurnsOver(isRunning: boolean): number {
  const [seen, setSeen] = useState({ isRunning, over: 0 });
  if (seen.isRunning !== isRunning) setSeen({ isRunning, over: seen.over + (isRunning ? 0 : 1) });
  return seen.over;
}
