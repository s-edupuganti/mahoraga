import type { BrowserWindow, WebContents } from "electron";
import { desktopIpc } from "../../contracts/ipc";
import type { AppPage } from "./crashed-page";

interface WaitingFlush {
  readonly contents: WebContents;
  readonly done: (isSaved: boolean) => void;
}

/**
 * Asks renderers to send their debounced composer drafts before their window goes away, or
 * before main switches a window's thread on an extension's behalf: the renderer drops a
 * pending draft when the selection changes under it. Call it outside the window's action
 * queue, since the draft save goes through that queue.
 * Each request resolves when the window's main frame acknowledges it after its draft
 * writes settled, or when its page goes or the bound elapses, so shutdown never waits
 * on an unresponsive renderer. A window without a ready app in it has no draft to wait for.
 * Answers whether main has every draft: each window that was asked said so itself.
 */
export class PendingComposerDraftFlusher {
  private nextRequestId = 1;
  private readonly waiting = new Map<number, WaitingFlush>();

  constructor(
    private readonly timeoutMs: number,
    private readonly readyPageOf: (window: BrowserWindow) => AppPage | undefined,
  ) {}

  async flush(windows: readonly BrowserWindow[]): Promise<boolean> {
    const answers = await Promise.all(windows.map((window) => this.flushWindow(window)));
    return answers.every(Boolean);
  }

  /** Called for the owning window's main frame only, through the main-frame IPC helper. */
  acknowledge(contents: WebContents, requestId: number, isSaved: boolean): void {
    const entry = this.waiting.get(requestId);
    if (entry?.contents === contents) entry.done(isSaved);
  }

  private flushWindow(window: BrowserWindow): Promise<boolean> {
    const page = this.readyPageOf(window);
    if (!page) return Promise.resolve(true);
    const contents = window.webContents;
    const requestId = this.nextRequestId++;
    return new Promise<boolean>((resolve) => {
      const done = (isSaved: boolean) => {
        clearTimeout(timer);
        contents.off("destroyed", isGone);
        contents.off("render-process-gone", isGone);
        contents.off("did-navigate", isGone);
        this.waiting.delete(requestId);
        resolve(isSaved);
      };
      const isGone = () => done(false);
      const timer = setTimeout(() => {
        console.warn("pi-gui: a window did not save its composer draft in time.");
        done(false);
      }, this.timeoutMs);
      contents.once("destroyed", isGone);
      contents.once("render-process-gone", isGone);
      contents.once("did-navigate", isGone);
      this.waiting.set(requestId, { contents, done });
      page.send(desktopIpc.flushPendingComposerDraft, requestId);
    });
  }
}
