import path from "node:path";
import { BrowserWindow, type Rectangle, type WebContents } from "electron";

/** Chromium's code for a load that was stopped. A page that is there stays then. */
const ABORTED = -3;

/**
 * Tells when a window loses its page: it crashed, could not be loaded, never came as its load was
 * stopped, broke off halfway, or gave way to another one. It can tell of one failure twice, and
 * always a moment later: Electron is still clearing the page away when it says so.
 */
export function onPageEnded(
  contents: WebContents,
  ended: (window: BrowserWindow, reason: string) => void,
): void {
  /** Ready once it has come as a whole and its scripts have run. */
  let page: { isReady: boolean } | undefined;
  const tell = (reason: string) => {
    page = undefined;
    setImmediate(() => {
      // None for a page that is not that of a window, or once its window has closed.
      const window = contents.isDestroyed() ? null : BrowserWindow.fromWebContents(contents);
      if (window && !window.isDestroyed() && window.webContents === contents) ended(window, reason);
    });
  };
  contents.on("did-navigate", () => {
    if (page) tell("another page took its place");
    const next = { isReady: false };
    page = next;
    // From the frame, as the contents also tell when a page is ready that has already given way.
    contents.mainFrame.once("dom-ready", () => {
      next.isReady = true;
    });
  });
  contents.on("render-process-gone", (_event, { reason }) => tell(`its page ended: ${reason}`));
  contents.on("did-fail-load", (_event, code, _description, _url, isMainFrame) => {
    if (isMainFrame && code !== ABORTED) tell("its page did not load");
  });
  // Nothing else is told of a load that was stopped before its page came, or before it was ready.
  contents.on("did-stop-loading", () => {
    setImmediate(() => {
      if (page?.isReady || contents.isDestroyed() || contents.isLoadingMainFrame()) return;
      tell("its page did not load");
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
  window.once("ready-to-show", () => {
    if (!hidden) window.showInactive();
  });
  // `onPageEnded` tells of a load that fails.
  window.loadURL(new URL("screen-bar.html", appUrl).toString()).catch(() => undefined);
  return window;
}
