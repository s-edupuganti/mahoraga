import { EventEmitter } from "node:events";
import Module, { createRequire } from "node:module";

/** Import this before a main-process file that a unit test needs. Outside Electron its module is
 * only a path; this gives the file an `app` that sends events, and nothing else that works. */
export const app = Object.assign(new EventEmitter(), { isPackaged: false });

const load = createRequire(__filename);
const id = load.resolve("electron");
load.cache[id] = Object.assign(new Module(id), {
  filename: id,
  loaded: true,
  exports: { app, Notification: { isSupported: () => true }, shell: {} },
});
