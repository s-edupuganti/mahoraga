import type { Dispatch, SetStateAction } from "react";
import type { RuntimeSnapshot } from "@pi-gui/session-driver/runtime-types";
import type { DesktopAppState } from "../../contracts/desktop-state";
import type { PiDesktopApi } from "../../contracts/ipc";
import { updateSnapshot } from "./desktop-app-state";

/** What a person can choose about the model of the open thread. */
export function sessionModelCommands(
  api: PiDesktopApi,
  setSnapshot: Dispatch<SetStateAction<DesktopAppState | null>>,
  workspaceId: string | undefined,
  sessionId: string | undefined,
) {
  const inThread = (
    action: (workspaceId: string, sessionId: string) => Promise<DesktopAppState>,
  ) => {
    if (!workspaceId || !sessionId) return;
    void updateSnapshot(setSnapshot, () => action(workspaceId, sessionId)).catch(
      (error: unknown) => {
        console.error("[renderer] updateSnapshot failed", error);
      },
    );
  };
  return {
    /** With `resend`, the last message is sent again once the model is set. */
    setModel: (provider: string, modelId: string, resend = false) =>
      inThread((...thread) =>
        api[resend ? "resendWithModel" : "setSessionModel"](...thread, provider, modelId),
      ),
    setThinking: (level: string) =>
      inThread((...thread) =>
        api.setSessionThinkingLevel(
          ...thread,
          level as NonNullable<RuntimeSnapshot["settings"]["defaultThinkingLevel"]>,
        ),
      ),
  };
}
