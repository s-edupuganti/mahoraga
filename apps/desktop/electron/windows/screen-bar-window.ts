import path from "node:path";
import { BrowserWindow, type Rectangle } from "electron";

/**
 * Tells when a window's page ends, cannot be loaded, or never came as its load was stopped. It can
 * tell of one failure twice, and always a moment later: Electron is still clearing the page away
 * when it says so.
 */
export function onPageFailed(window: BrowserWindow, failed: (reason: string) => void): void {
  const { webContents } = window;
  let hasPage = false;
  webContents.on("did-navigate", () => {
    hasPage = true;
  });
  webContents.on("render-process-gone", (_event, { reason }) => {
    setImmediate(() => failed(`its page ended: ${reason}`));
  });
  // Nothing else is told of a load that was stopped before its page came. A page that is there
  // stays when a later load is stopped.
  webContents.on("did-stop-loading", () => {
    setImmediate(() => {
      if (hasPage || webContents.isDestroyed() || webContents.isLoadingMainFrame()) return;
      failed("its page did not load");
    });
  });
}

/**
 * A small window that is only a bar, for a thread that no app window can show it for. It has a page
 * of its own, opens without taking the focus and comes back when someone closes it, as the agent is
 * still using the screen. `hidden` keeps it off the screen in background tests.
 */
export function openScreenBarWindow(
  bounds: Rectangle,
  { appUrl, hidden }: { readonly appUrl: string; readonly hidden: boolean },
  failed: (reason: string) => void,
): BrowserWindow {
  const window = new BrowserWindow({
    ...bounds,
    // On a Mac only a panel shows over other apps in full screen without hiding the Dock icon.
    ...(process.platform === "darwin" ? { type: "panel" } : {}),
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    acceptFirstMouse: true,
    title: "Mahoraga",
    webPreferences: {
      preload: path.join(__dirname, "..", "preload", "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: !hidden,
    },
  });
  const { webContents } = window;
  webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  webContents.on("will-navigate", (event) => event.preventDefault());
  onPageFailed(window, failed);
  window.once("ready-to-show", () => {
    if (!hidden) window.showInactive();
  });
  // `onPageFailed` tells of a load that fails.
  window.loadURL(new URL("screen-bar.html", appUrl).toString()).catch(() => undefined);
  return window;
}
