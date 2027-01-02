import type { BrowserWindow, WebContents } from "electron";
import type { SessionRef } from "@pi-gui/session-driver";
import type {
  AppView,
  DesktopAppState,
  DesktopAppViewState,
  SelectedTranscriptRecord,
  SessionExtensionUiUpdate,
} from "../../contracts/desktop-state";
import { selectedTranscriptPatch } from "../../contracts/desktop-state";
import { desktopIpc } from "../../contracts/ipc";
import { SerializedActionQueue } from "./action-queue";
import type { AppPage, CrashedPage } from "./crashed-page";

interface WindowViewState {
  readonly selectedWorkspaceId: string;
  readonly selectedSessionId: string;
  readonly activeView: AppView;
  readonly sidebarCollapsed: boolean;
}

export interface WindowStateOwner {
  snapshot(): DesktopAppState;
  applyView(view: DesktopAppViewState): DesktopAppState;
  projectStateForView(
    view: DesktopAppViewState,
    state: DesktopAppState,
    previousView?: DesktopAppViewState,
  ): DesktopAppState;
  getState(): Promise<DesktopAppState>;
  getStateForView(view: DesktopAppViewState): Promise<DesktopAppState>;
  getSelectedTranscriptForView(view: DesktopAppViewState): Promise<SelectedTranscriptRecord | null>;
  markTranscriptSeen(record: SelectedTranscriptRecord): void;
  subscribe(listener: (state: DesktopAppState) => void): () => void;
  subscribeToSelectedTranscript(listener: () => void): () => void;
  subscribeToExtensionUi(listener: (update: SessionExtensionUiUpdate) => void): () => void;
  emit(): void;
  handleWindowActivation(): void;
}

export interface WindowOwnerOptions {
  readonly isOnScreen?: (window: BrowserWindow) => boolean;
  readonly onActiveWindowChanged?: (window: BrowserWindow | null) => void;
  readonly onWindowClosed?: (window: BrowserWindow) => void;
  /** A window went to another thread or view, out of sight or back, or was closed. */
  readonly onViewChanged?: () => void;
}

export interface WindowActionOptions {
  readonly forceActiveWindow?: boolean;
}

function viewFromState(state: DesktopAppState): WindowViewState {
  return {
    selectedWorkspaceId: state.selectedWorkspaceId,
    selectedSessionId: state.selectedSessionId,
    activeView: state.activeView,
    sidebarCollapsed: state.sidebarCollapsed,
  };
}

const NO_ORCHESTRATION_CHILDREN: DesktopAppState["orchestrationChildren"] = [];

// Full child records carry every child thread's transcript and the window never
// reads them, so pushes drop them. The window draws the tree from childThreadLinks,
// which every push and every getState() reply carries.
function stateForPush(state: DesktopAppState): DesktopAppState {
  return state.orchestrationChildren.length === 0
    ? state
    : { ...state, orchestrationChildren: NO_ORCHESTRATION_CHILDREN };
}

/** What a page was sent. The next page was sent nothing yet, so it starts with the whole. */
interface SentToPage {
  transcript?: SelectedTranscriptRecord | null;
  /** The model catalog is large and rarely changes, so pushes leave it out while it is the same object. */
  catalog?: DesktopAppState["runtimeByWorkspace"];
  /** Counts the reads of the transcript, so that one which ends late cannot follow a newer one. */
  startedReads: number;
  newestRead: number;
}

export class WindowOwner {
  private readonly windows = new Set<BrowserWindow>();
  private readonly windowIds = new WeakMap<BrowserWindow, number>();
  private readonly pages = new WeakMap<WebContents, CrashedPage>();
  private readonly sentToPages = new WeakMap<AppPage, SentToPage>();
  /** The windows with something to send that had no ready page for it. */
  private readonly heldBack = new WeakSet<BrowserWindow>();
  private readonly views = new Map<number, WindowViewState>();
  private readonly stopPublishing = new Map<number, () => void>();
  private readonly stopTrackingActivation = new Map<number, () => void>();
  private readonly actionQueue = new SerializedActionQueue();
  private activeWindow: BrowserWindow | null = null;
  private activeActionWebContentsId: number | undefined;
  private deferredActivationWebContentsId: number | undefined;
  private composerDraftPersistOriginWebContentsId: number | undefined;

  constructor(
    private readonly stateOwner: WindowStateOwner,
    private readonly options: WindowOwnerOptions = {},
  ) {}

  add(window: BrowserWindow, page: CrashedPage, sourceView?: DesktopAppViewState): void {
    const webContentsId = window.webContents.id;
    this.pages.set(window.webContents, page);
    this.windows.add(window);
    this.windowIds.set(window, webContentsId);
    this.setView(webContentsId, this.resolveView(sourceView));
    this.setActiveWindow(window);
    this.attachStatePublisher(window, page);
    this.attachActivationTracking(window);
  }

  remove(window: BrowserWindow): void {
    const webContentsId = this.windowIds.get(window);
    if (webContentsId === undefined) {
      return;
    }
    this.stopPublishing.get(webContentsId)?.();
    this.stopPublishing.delete(webContentsId);
    this.stopTrackingActivation.get(webContentsId)?.();
    this.stopTrackingActivation.delete(webContentsId);
    this.windows.delete(window);
    this.windowIds.delete(window);
    this.views.delete(webContentsId);

    if (this.activeWindow === window) {
      this.activeWindow = [...this.windows].find((candidate) => !candidate.isDestroyed()) ?? null;
      if (this.activeWindow) {
        this.setActiveWindow(this.activeWindow);
        this.applyViewToStateOwner(this.activeWindow.webContents.id);
      } else {
        this.options.onActiveWindowChanged?.(null);
      }
    }
    this.options.onWindowClosed?.(window);
    this.options.onViewChanged?.();
  }

  allWindows(): readonly BrowserWindow[] {
    return [...this.windows];
  }

  size(): number {
    return this.windows.size;
  }

  /**
   * The app's page in a window, if there is one. Whatever sends to a window sends to this page, and
   * takes it before it waits for something, unless what it sends is for any page of the window. The
   * page may not be ready yet. It can still be answered, since it can ask before main hears of it.
   */
  pageOf(contents: WebContents): AppPage | undefined {
    return this.pages.get(contents)?.app();
  }

  /**
   * The same page, but only once it is ready. Whatever counts something as seen, sent or typed there
   * asks for this one. So nothing is missed while a window is between two pages.
   */
  readyPageOf(window: BrowserWindow): AppPage | undefined {
    return window.isDestroyed() ? undefined : this.pages.get(window.webContents)?.ready();
  }

  /** The active window while the app is ready in it, so that a person there can see its thread. */
  viewed(): BrowserWindow | null {
    const window = this.activeWindow;
    return window && this.readyPageOf(window) ? window : null;
  }

  /** Whether a window has a page, or gets one back, or is one of the small ones without a thread. */
  private isUsable(window: BrowserWindow): boolean {
    return !window.isDestroyed() && this.pages.get(window.webContents)?.state() !== "nothing";
  }

  active(): BrowserWindow | null {
    return this.activeWindow && this.isUsable(this.activeWindow) ? this.activeWindow : null;
  }

  foreground(): BrowserWindow | null {
    const usable = [...this.windows].filter((window) => this.isUsable(window));
    return usable.find((window) => window.isFocused()) ?? this.active() ?? usable[0] ?? null;
  }

  foregroundView(): DesktopAppViewState | undefined {
    const window = this.foreground();
    return window ? this.viewForWindow(window) : undefined;
  }

  resolveDialogWindow(parentWindow?: BrowserWindow | null): BrowserWindow | undefined {
    if (parentWindow && this.isUsable(parentWindow)) {
      return parentWindow;
    }
    return this.active() ?? undefined;
  }

  windowForSender(sender: WebContents): BrowserWindow {
    const window = this.windowOf(sender);
    if (!window || sender.isCrashed()) {
      throw new Error("IPC sender is not an active pi-gui window");
    }
    return window;
  }

  private windowOf(contents: WebContents): BrowserWindow | undefined {
    return [...this.windows].find(
      (window) => !window.isDestroyed() && window.webContents === contents,
    );
  }

  viewForSender(sender: WebContents): DesktopAppViewState {
    const window = this.windowForSender(sender);
    return this.viewForWindow(window);
  }

  viewForWindow(window: BrowserWindow): DesktopAppViewState {
    return this.views.get(window.webContents.id) ?? viewFromState(this.stateOwner.snapshot());
  }

  targetForSender(sender: WebContents): SessionRef | undefined {
    const view = this.viewForSender(sender);
    return view.selectedWorkspaceId && view.selectedSessionId
      ? { workspaceId: view.selectedWorkspaceId, sessionId: view.selectedSessionId }
      : undefined;
  }

  async stateForWindow(window?: BrowserWindow | null): Promise<DesktopAppState> {
    if (window && !window.isDestroyed()) {
      return this.stateOwner.getStateForView(this.viewForWindow(window));
    }
    return this.stateOwner.getState();
  }

  /** The windows that have this thread open, the active one first. */
  windowsShowing(sessionRef: SessionRef): readonly BrowserWindow[] {
    const isActive = (window: BrowserWindow) => Number(window === this.activeWindow);
    return [...this.windows]
      .filter((window) => this.showsSession(window, sessionRef))
      .sort((a, b) => isActive(b) - isActive(a));
  }

  /**
   * Whether a window has this thread open and a page to show it, or gets one back. A question needs
   * such a window, or nobody could answer it.
   */
  private showsSession(window: BrowserWindow, sessionRef: SessionRef): boolean {
    if (!this.isUsable(window)) return false;
    const view = this.views.get(window.webContents.id);
    return (
      view?.activeView === "threads" &&
      view.selectedWorkspaceId === sessionRef.workspaceId &&
      view.selectedSessionId === sessionRef.sessionId
    );
  }

  activate(window: BrowserWindow): void {
    if (!this.windows.has(window) || window.isDestroyed()) {
      return;
    }
    if (this.activeActionWebContentsId !== undefined) {
      this.deferredActivationWebContentsId = window.webContents.id;
      return;
    }
    this.applyActivation(window);
  }

  async runStateAction(
    window: BrowserWindow | null | undefined,
    action: () => Promise<DesktopAppState>,
    options: WindowActionOptions = {},
  ): Promise<DesktopAppState> {
    return this.enqueueAction(async () => {
      const context = this.beginAction(window, options);
      try {
        const state = await action();
        if (!context.window || context.window.isDestroyed()) {
          return state;
        }
        return this.finishStateAction(context.window, state);
      } finally {
        this.endAction(context.webContentsId, context.previousActionWebContentsId);
      }
    });
  }

  async runStateResultAction<T extends { readonly state: DesktopAppState }>(
    window: BrowserWindow | null | undefined,
    action: () => Promise<T>,
    options: WindowActionOptions = {},
  ): Promise<T> {
    return this.enqueueAction(async () => {
      const context = this.beginAction(window, options);
      try {
        const result = await action();
        if (!context.window || context.window.isDestroyed()) {
          return result;
        }
        const state = this.finishStateAction(context.window, result.state);
        return { ...result, state };
      } finally {
        this.endAction(context.webContentsId, context.previousActionWebContentsId);
      }
    });
  }

  async runUnscopedStateAction(
    window: BrowserWindow | null | undefined,
    action: () => Promise<DesktopAppState>,
  ): Promise<DesktopAppState> {
    const state = await action();
    if (!window || window.isDestroyed()) {
      return state;
    }
    return this.projectAndRemember(window.webContents.id, state);
  }

  async runImmediateStateAction(
    window: BrowserWindow | null | undefined,
    action: () => Promise<DesktopAppState>,
  ): Promise<DesktopAppState> {
    const state = await action();
    if (!window || window.isDestroyed()) {
      return state;
    }
    const projected = this.projectAndRemember(window.webContents.id, state);
    const page = this.publishedPage(window);
    if (page) {
      this.sentTo(page).catalog = projected.runtimeByWorkspace;
      page.send(desktopIpc.stateChanged, stateForPush(projected));
      this.publishTranscriptSoon(window);
    }
    return projected;
  }

  async withComposerDraftPersistOrigin<T>(
    sender: WebContents,
    action: () => Promise<T>,
  ): Promise<T> {
    const previousOrigin = this.composerDraftPersistOriginWebContentsId;
    // Its page can have crashed while this waited its turn. What was typed there is saved all the same.
    this.composerDraftPersistOriginWebContentsId = sender.isDestroyed() ? undefined : sender.id;
    try {
      return await action();
    } finally {
      this.composerDraftPersistOriginWebContentsId = previousOrigin;
    }
  }

  private setView(webContentsId: number, view: WindowViewState): void {
    const before = this.views.get(webContentsId);
    this.views.set(webContentsId, view);
    if (
      before?.activeView !== view.activeView ||
      before.selectedWorkspaceId !== view.selectedWorkspaceId ||
      before.selectedSessionId !== view.selectedSessionId
    ) {
      this.options.onViewChanged?.();
    }
  }

  private resolveView(sourceView?: DesktopAppViewState): WindowViewState {
    const state = this.stateOwner.snapshot();
    return viewFromState(
      this.stateOwner.projectStateForView({ ...viewFromState(state), ...sourceView }, state),
    );
  }

  private projectState(
    webContentsId: number,
    state: DesktopAppState = this.stateOwner.snapshot(),
    view: WindowViewState = this.views.get(webContentsId) ?? viewFromState(state),
    previousView: WindowViewState | undefined = this.views.get(webContentsId),
  ): DesktopAppState {
    const projected = this.stateOwner.projectStateForView(view, state, previousView);
    if (
      projected.composerDraftSyncSource === "persist" &&
      this.composerDraftPersistOriginWebContentsId !== undefined &&
      webContentsId !== this.composerDraftPersistOriginWebContentsId
    ) {
      return { ...projected, composerDraftSyncSource: "remote-persist" };
    }
    return projected;
  }

  private projectAndRemember(webContentsId: number, state: DesktopAppState): DesktopAppState {
    const projected = this.projectState(webContentsId, state);
    this.setView(webContentsId, viewFromState(projected));
    return projected;
  }

  /** The page that is sent what changed. What comes while no page is ready waits for the next one. */
  private publishedPage(window: BrowserWindow): AppPage | undefined {
    const page = this.readyPageOf(window);
    if (!page) this.heldBack.add(window);
    return page;
  }

  private sentTo(page: AppPage): SentToPage {
    const sent = this.sentToPages.get(page) ?? { startedReads: 0, newestRead: 0 };
    this.sentToPages.set(page, sent);
    return sent;
  }

  private publishState(
    window: BrowserWindow,
    state: DesktopAppState = this.stateOwner.snapshot(),
  ): void {
    const page = this.publishedPage(window);
    if (!page) {
      return;
    }
    const webContentsId = window.webContents.id;
    const view =
      webContentsId === this.activeActionWebContentsId
        ? viewFromState(state)
        : (this.views.get(webContentsId) ?? viewFromState(state));
    const projected = this.projectState(webContentsId, state, view);
    this.setView(webContentsId, viewFromState(projected));
    const pushed = stateForPush(projected);
    const sent = this.sentTo(page);
    if (sent.catalog === projected.runtimeByWorkspace) {
      const { runtimeByWorkspace: _unchanged, ...withoutCatalog } = pushed;
      page.send(desktopIpc.stateChanged, withoutCatalog);
      return;
    }
    sent.catalog = projected.runtimeByWorkspace;
    page.send(desktopIpc.stateChanged, pushed);
  }

  async transcriptForSender(sender: WebContents): Promise<SelectedTranscriptRecord | null> {
    const window = this.windowForSender(sender);
    const page = this.pageOf(sender);
    const record = await this.stateOwner.getSelectedTranscriptForView(this.viewForWindow(window));
    // Hydration ignores the initial reply once a transcript push has won.
    if (page && record && this.sentTo(page).transcript === undefined) {
      this.acknowledgeTranscript(window, page, record);
    }
    return record;
  }

  private acknowledgeTranscript(
    window: BrowserWindow,
    page: AppPage,
    record: SelectedTranscriptRecord,
  ): void {
    if (this.readyPageOf(window) !== page || !this.showsSession(window, record)) return;
    if (this.options.isOnScreen?.(window) ?? (window.isVisible() && !window.isMinimized())) {
      this.stateOwner.markTranscriptSeen(record);
    }
  }

  private async publishTranscript(window: BrowserWindow): Promise<void> {
    const page = this.publishedPage(window);
    if (!page) {
      return;
    }
    const webContentsId = window.webContents.id;
    const sent = this.sentTo(page);
    const read = ++sent.startedReads;
    const payload = await this.stateOwner.getSelectedTranscriptForView(this.viewForWindow(window));
    if (!page.isThere() || read < sent.newestRead) {
      return;
    }
    sent.newestRead = read;
    // Transcript arrays are replaced on writes, so identity detects changes
    // without serializing unchanged transcripts for unrelated session events.
    // Check it before projecting state, which clones the whole app state.
    const previous = sent.transcript;
    if (payload) {
      if (
        previous &&
        previous.workspaceId === payload.workspaceId &&
        previous.sessionId === payload.sessionId &&
        previous.transcript === payload.transcript &&
        previous.schemaInfo === payload.schemaInfo
      ) {
        // The page may have received these rows behind Settings or while minimized.
        this.acknowledgeTranscript(window, page, payload);
        return;
      }
    } else if (previous === null) {
      return;
    }
    const projected = this.projectState(webContentsId);
    if (payload) {
      if (
        projected.selectedWorkspaceId !== payload.workspaceId ||
        projected.selectedSessionId !== payload.sessionId
      ) {
        return;
      }
    } else if (projected.selectedSessionId) {
      return;
    }
    sent.transcript = payload;
    const patch = previous && payload ? selectedTranscriptPatch(previous, payload) : undefined;
    if (!patch || patch.deleteCount !== 0 || patch.rows.length !== 0) {
      page.send(desktopIpc.selectedTranscriptChanged, patch ?? payload);
    }
    if (payload) this.acknowledgeTranscript(window, page, payload);
  }

  // The window could not apply a patch (it reloaded or missed one), so send it the whole transcript.
  resendSelectedTranscript(sender: WebContents): void {
    const window = this.windowOf(sender);
    const page = window && this.publishedPage(window);
    if (!page) {
      return;
    }
    this.sentTo(page).transcript = undefined;
    this.publishTranscriptSoon(window);
  }

  private publishTranscriptSoon(window: BrowserWindow): void {
    void this.publishTranscript(window).catch((error: unknown) => {
      console.error("[window-owner] failed to publish selected transcript", error);
    });
  }

  private setActiveWindow(window: BrowserWindow): void {
    if (window.isDestroyed()) {
      return;
    }
    this.activeWindow = window;
    this.options.onActiveWindowChanged?.(window);
  }

  private applyViewToStateOwner(webContentsId: number): void {
    const view = this.views.get(webContentsId) ?? viewFromState(this.stateOwner.snapshot());
    this.stateOwner.applyView(view);
  }

  private applyActivation(window: BrowserWindow): void {
    this.setActiveWindow(window);
    this.applyViewToStateOwner(window.webContents.id);
    this.stateOwner.handleWindowActivation();
    this.setView(window.webContents.id, viewFromState(this.stateOwner.snapshot()));
  }

  private applyDeferredActivation(): boolean {
    const webContentsId = this.deferredActivationWebContentsId;
    this.deferredActivationWebContentsId = undefined;
    if (webContentsId === undefined) {
      return false;
    }
    const window = [...this.windows].find(
      (candidate) => !candidate.isDestroyed() && candidate.webContents.id === webContentsId,
    );
    if (!window || !this.isUsable(window)) {
      return false;
    }
    this.applyActivation(window);
    return true;
  }

  private restoreForegroundUnlessSender(senderWebContentsId: number | undefined): void {
    const foregroundWindow = this.foreground();
    if (!foregroundWindow || foregroundWindow.webContents.id === senderWebContentsId) {
      return;
    }
    this.applyViewToStateOwner(foregroundWindow.webContents.id);
    this.stateOwner.emit();
  }

  private enqueueAction<T>(action: () => Promise<T>): Promise<T> {
    return this.actionQueue.run(action);
  }

  private beginAction(window: BrowserWindow | null | undefined, options: WindowActionOptions) {
    const liveWindow = window && !window.isDestroyed() ? window : undefined;
    const webContentsId = liveWindow?.webContents.id;
    const foregroundWindow = this.foreground();
    const senderIsForeground = Boolean(
      liveWindow && foregroundWindow?.webContents.id === liveWindow.webContents.id,
    );
    const windowIsFocused =
      Boolean(liveWindow?.isFocused()) || senderIsForeground || options.forceActiveWindow === true;
    if (liveWindow && webContentsId !== undefined) {
      if (windowIsFocused) {
        this.setActiveWindow(liveWindow);
      }
      this.applyViewToStateOwner(webContentsId);
    }
    const previousActionWebContentsId = this.activeActionWebContentsId;
    this.activeActionWebContentsId = webContentsId;
    return { window: liveWindow, webContentsId, previousActionWebContentsId };
  }

  private finishStateAction(window: BrowserWindow, state: DesktopAppState): DesktopAppState {
    const webContentsId = window.webContents.id;
    const previousView = this.views.get(webContentsId);
    const projected = this.projectState(webContentsId, state, viewFromState(state), previousView);
    this.setView(webContentsId, viewFromState(projected));
    this.publishState(window, projected);
    this.publishTranscriptSoon(window);
    return projected;
  }

  private endAction(
    senderWebContentsId: number | undefined,
    previousActionWebContentsId: number | undefined,
  ): void {
    this.activeActionWebContentsId = previousActionWebContentsId;
    if (!this.applyDeferredActivation()) {
      this.restoreForegroundUnlessSender(senderWebContentsId);
    }
  }

  private attachStatePublisher(window: BrowserWindow, page: CrashedPage): void {
    const stops = [
      this.stateOwner.subscribeToExtensionUi((update) => {
        this.publishedPage(window)?.send(desktopIpc.extensionUiChanged, update);
      }),
      this.stateOwner.subscribe((state) => {
        this.publishState(window, state);
        this.publishTranscriptSoon(window);
      }),
      this.stateOwner.subscribeToSelectedTranscript(() => this.publishTranscriptSoon(window)),
    ];
    this.stopPublishing.set(window.webContents.id, () => {
      for (const stop of stops) stop();
    });
    page.onChange((state) => {
      if (state === "app") {
        // A page reads all when it starts. If something was held back meanwhile, it gets the whole.
        if (this.heldBack.delete(window)) {
          this.publishState(window);
          this.publishTranscriptSoon(window);
        }
        // Nothing counted as seen without a ready page. In a window with the focus it does now.
        if (window.isFocused()) this.activate(window);
      }
      // An empty window shows no thread any more, and one that is back shows it again.
      this.options.onViewChanged?.();
    });
  }

  private attachActivationTracking(window: BrowserWindow): void {
    const webContentsId = window.webContents.id;
    this.stopTrackingActivation.get(webContentsId)?.();
    const handleActivation = () => this.activate(window);
    const notifyFocused = () => {
      this.pageOf(window.webContents)?.send(desktopIpc.windowFocused);
    };
    const viewChanged = () => this.options.onViewChanged?.();
    const stop = () => {
      window.off("minimize", viewChanged);
      window.off("hide", viewChanged);
      window.off("show", viewChanged);
      window.off("restore", viewChanged);
      window.off("enter-full-screen", viewChanged);
      window.off("leave-full-screen", viewChanged);
      window.off("focus", notifyFocused);
      window.off("focus", handleActivation);
      window.off("show", handleActivation);
      window.off("restore", handleActivation);
    };
    window.on("minimize", viewChanged);
    window.on("hide", viewChanged);
    window.on("show", viewChanged);
    window.on("restore", viewChanged);
    window.on("enter-full-screen", viewChanged);
    window.on("leave-full-screen", viewChanged);
    window.on("focus", handleActivation);
    window.on("focus", notifyFocused);
    window.on("show", handleActivation);
    window.on("restore", handleActivation);
    this.stopTrackingActivation.set(webContentsId, stop);
  }
}
