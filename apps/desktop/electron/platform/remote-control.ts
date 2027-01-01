/**
 * Chromium can hand its windows to another program, which then reads them and clicks in them. The
 * packaged app does not start that way (#513). Importing this file is the check, so main.ts imports
 * it before anything else.
 */
import { app, dialog } from "electron";

/** Put in by electron.vite.config.mjs. Only a test build may be worked from outside. */
declare const __MAHORAGA_TEST_BUILD__: boolean;

/** All that Electron 37 takes. Chromium's others of this kind only change what these two do. */
const SWITCHES = ["remote-debugging-port", "remote-debugging-pipe"];

const used = SWITCHES.find((name) => app.commandLine.hasSwitch(name));

/** Whether another program can work the windows: a run from source, or a test build. */
export const isRemotelyControlled = used !== undefined;

if (used && app.isPackaged && !__MAHORAGA_TEST_BUILD__) {
  const title = "Mahoraga cannot start while another program can control its window";
  const content = `It was started with --${used}. Another program could then answer Mahoraga’s questions for you. Nothing was changed. Open Mahoraga again without it.`;
  // For a script that started it, which sees no message.
  console.error(`${title}\n${content}`);
  if (process.env.PI_APP_TEST_MODE !== "background") dialog.showErrorBox(title, content);
  app.exit(1);
}

if (__MAHORAGA_TEST_BUILD__) {
  app.on("browser-window-created", (_event, window) => {
    const show = (title: string) => window.setTitle(`${title} (test build)`);
    show(window.getTitle());
    window.on("page-title-updated", (event, title) => {
      event.preventDefault();
      show(title);
    });
  });
}
