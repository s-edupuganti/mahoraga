import { useEffect } from "react";
import type { RunTarget } from "../../../../contracts/ipc";

/** Tells for which run this page shows a Stop, once it is drawn, and when it is gone. */
export function useShownStop(
  tell: ((run: RunTarget | null) => void) | undefined,
  run: RunTarget | null,
): void {
  const { workspaceId, sessionId, runId } = run ?? {};
  useEffect(() => {
    tell?.(workspaceId && sessionId ? { workspaceId, sessionId, runId } : null);
  }, [tell, workspaceId, sessionId, runId]);
  useEffect(() => () => tell?.(null), [tell]);
}
