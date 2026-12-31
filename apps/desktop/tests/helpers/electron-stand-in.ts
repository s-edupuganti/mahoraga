import { EventEmitter } from "node:events";
import Module, { createRequire } from "node:module";

/** Import this before a main-process file that a unit test needs. Outside Electron its module is
 * only a path; this gives the file an `app` that sends events, and nothing else that works. */
export const app = Object.assign(new EventEmitter(), { isPackaged: false });

/** What was done that connects a real app to macOS's notification system, which makes macOS ask. */
export const connections: ("isSupported" | "notification")[] = [];

/** The notifications on the screen, by what they say. */
export const onScreen: string[] = [];

/** Every notification that was shown, the last one last, so that a test can click on it. */
export const shown: EventEmitter[] = [];

class Notification extends EventEmitter {
  static isSupported(): boolean {
    connections.push("isSupported");
    return true;
  }
  constructor(private readonly options: { readonly body: string }) {
    super();
    connections.push("notification");
  }
  show(): void {
    onScreen.push(this.options.body);
    shown.push(this);
  }
  close(): void {
    const place = onScreen.indexOf(this.options.body);
    if (place < 0) return;
    onScreen.splice(place, 1);
    // Electron says so later, when another one can have taken its place.
    setImmediate(() => this.emit("close"));
  }
}

const load = createRequire(__filename);
const id = load.resolve("electron");
load.cache[id] = Object.assign(new Module(id), {
  filename: id,
  loaded: true,
  exports: { app, Notification, shell: {} },
});
