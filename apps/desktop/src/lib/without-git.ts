import type { DesktopAppState } from "../../contracts/desktop-state";

/**
 * Whether an open folder is surely in no Git repository. Main lists the worktrees, be it none, of
 * every other one; what it cannot tell counts as a folder with Git.
 */
export function isWithoutGit(state: DesktopAppState | null, workspaceId: string): boolean {
  return (
    state !== null &&
    state.worktreesByWorkspace[workspaceId] === undefined &&
    state.workspaces.some(({ id }) => id === workspaceId)
  );
}
