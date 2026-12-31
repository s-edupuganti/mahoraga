import path from "node:path";
import { BrowserWindow, type Rectangle } from "electron";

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
  webContents.once("render-process-gone", () => window.destroy());
  window.once("ready-to-show", () => {
    if (!hidden) window.showInactive();
  });
  window.loadURL(new URL("screen-bar.html", appUrl).toString()).catch((error: unknown) => {
    console.error("[screen-bar] could not load the bar", error);
  });
  return window;
}
