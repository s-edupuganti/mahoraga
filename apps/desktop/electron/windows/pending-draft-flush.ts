import type { BrowserWindow, WebContents } from "electron";
import { desktopIpc } from "../../contracts/ipc";
import type { AppPage } from "./crashed-page";

interface WaitingFlush {
  readonly contents: WebContents;
  readonly done: () => void;
}

/**
 * Asks renderers to send their debounced composer drafts before their window goes away, or
 * before main switches a window's thread on an extension's behalf: the renderer drops a
 * pending draft when the selection changes under it. Call it outside the window's action
 * queue, since the draft save goes through that queue.
 * Each request resolves when the window's main frame acknowledges it after its draft
 * writes settled, or when its page goes or the bound elapses, so shutdown never waits
 * on an unresponsive renderer. A window without the app in it has no draft to wait for.
 */
export class PendingComposerDraftFlusher {
  private nextRequestId = 1;
  private readonly waiting = new Map<number, WaitingFlush>();

  constructor(
    private readonly timeoutMs: number,
    private readonly pageOf: (contents: WebContents) => AppPage | undefined,
  ) {}

  flush(windows: readonly BrowserWindow[]): Promise<void> {
    return Promise.all(windows.map((window) => this.flushWindow(window))).then(() => undefined);
  }

  /** Called for the owning window's main frame only, through the main-frame IPC helper. */
  acknowledge(contents: WebContents, requestId: number): void {
    const entry = this.waiting.get(requestId);
    if (entry?.contents === contents) entry.done();
  }

  private flushWindow(window: BrowserWindow): Promise<void> {
    const contents = window.isDestroyed() ? undefined : window.webContents;
    const page = contents && this.pageOf(contents);
    if (!page) return Promise.resolve();
    const requestId = this.nextRequestId++;
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        contents.off("destroyed", done);
        contents.off("render-process-gone", done);
        contents.off("did-navigate", done);
        this.waiting.delete(requestId);
        resolve();
      };
      const timer = setTimeout(() => {
        console.warn("pi-gui: a window did not save its composer draft in time.");
        done();
      }, this.timeoutMs);
      contents.once("destroyed", done);
      contents.once("render-process-gone", done);
      contents.once("did-navigate", done);
      this.waiting.set(requestId, { contents, done });
      page.send(desktopIpc.flushPendingComposerDraft, requestId);
    });
  }
}
