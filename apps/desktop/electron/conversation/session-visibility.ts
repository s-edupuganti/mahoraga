import type { BrowserWindow } from "electron";
import type { DesktopAppState } from "../../contracts/desktop-state";
import type { SessionRef } from "@pi-gui/session-driver";

type SessionVisibilityOverride = "active" | "inactive" | undefined;

export function isSessionActivelyViewed(
  state:
    Pick<DesktopAppState, "activeView" | "selectedWorkspaceId" | "selectedSessionId"> | undefined,
  sessionRef: SessionRef,
  window: BrowserWindow | null,
): boolean {
  if (!isSelectedSession(state, sessionRef)) {
    return false;
  }
  const override = sessionVisibilityOverride();
  if (override === "active") {
    return true;
  }
  if (override === "inactive") {
    return false;
  }
  if (!window || window.isDestroyed() || window.isMinimized() || !window.isVisible()) {
    return false;
  }
  return window.isFocused();
}

/** Whether any window shows it, with or without the focus. Then what comes in it is seen. */
export function isSessionShownNow(
  state:
    Pick<DesktopAppState, "activeView" | "selectedWorkspaceId" | "selectedSessionId"> | undefined,
  sessionRef: SessionRef,
  isShown: (sessionRef: SessionRef) => boolean,
): boolean {
  const override = sessionVisibilityOverride();
  return override
    ? override === "active" && isSelectedSession(state, sessionRef)
    : isShown(sessionRef);
}

export function isSessionVisibleInWindow(
  state:
    Pick<DesktopAppState, "activeView" | "selectedWorkspaceId" | "selectedSessionId"> | undefined,
  sessionRef: SessionRef,
  window: BrowserWindow | null,
): boolean {
  if (!isSelectedSession(state, sessionRef)) {
    return false;
  }
  return Boolean(window && !window.isDestroyed() && !window.isMinimized() && window.isVisible());
}

function isSelectedSession(
  state:
    Pick<DesktopAppState, "activeView" | "selectedWorkspaceId" | "selectedSessionId"> | undefined,
  sessionRef: SessionRef,
): boolean {
  if (!state) {
    return false;
  }
  if (state.activeView !== "threads") {
    return false;
  }
  return (
    state.selectedWorkspaceId === sessionRef.workspaceId &&
    state.selectedSessionId === sessionRef.sessionId
  );
}

function sessionVisibilityOverride(): SessionVisibilityOverride {
  return (globalThis as { __PI_APP_TEST_SESSION_VISIBILITY__?: SessionVisibilityOverride })
    .__PI_APP_TEST_SESSION_VISIBILITY__;
}
