import path from "node:path";
import { BrowserWindow, type Rectangle } from "electron";

/** Chromium's code for a load that was stopped or gave way to another one. */
const ABORTED = -3;

/**
 * Tells when a window's page ends or cannot be loaded. It can tell of one failure twice, and always
 * a moment later: Electron is still clearing the page away when it says so.
 */
export function onPageFailed(window: BrowserWindow, failed: (reason: string) => void): void {
  const { webContents } = window;
  const tell = (reason: string) => setImmediate(() => failed(reason));
  webContents.on("render-process-gone", (_event, { reason }) => tell(`its page ended: ${reason}`));
  webContents.on("did-fail-load", (_event, code, description, _url, isMainFrame) => {
    if (isMainFrame && code !== ABORTED) tell(`its page did not load: ${description}`);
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
  window.loadURL(new URL("screen-bar.html", appUrl).toString()).catch(() => {
    // Also a load that was stopped: here no other one follows.
    setImmediate(() => failed("its page did not load"));
  });
  return window;
}
