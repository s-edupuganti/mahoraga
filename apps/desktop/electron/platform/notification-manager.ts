import { Notification, type BrowserWindow } from "electron";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { DesktopAppStore } from "../application/app-store";
import type { NotificationPermissionService } from "./notification-permission";
import type { DesktopAppState } from "../../contracts/desktop-state";
import { modelFailureSentence, sessionKey } from "@pi-gui/session-driver";
import type { SessionDriverEvent, SessionErrorInfo, SessionRef } from "@pi-gui/session-driver";
import { getSelectedSession } from "../../contracts/desktop-state";
import { isSessionActivelyViewed } from "../conversation/session-visibility";

const MAX_COMPLETED_RUN_KEYS = 500;
// An extension that throws on a frequent event repeats the same error notice; notify once per window.
const REPEATED_NOTICE_WINDOW_MS = 30_000;

/**
 * A Mac always has notifications. To answer there, Electron connects the app to macOS's notification
 * system, and on a Mac that has not seen the app before that alone shows the permission prompt.
 */
const canNotify = () => process.platform === "darwin" || Notification.isSupported();

/** One notification, while it waits for macOS and then while it is on the screen. */
interface Delivery {
  readonly event: SessionDriverEvent;
  shown?: Electron.Notification;
}

export class NotificationManager {
  private readonly completedRunKeys = new Set<string>();
  /** The oldest first. One that is over is not in here any more, whatever ended it. */
  private readonly deliveries = new Set<Delivery>();
  private readonly lastNoticeBySession = new Map<string, { notice: string; at: number }>();
  private latestState: DesktopAppState | undefined;
  private trackedWindow: BrowserWindow | null = null;
  private stopTrackingWindow: (() => void) | undefined;
  private lastActivelyViewedSession: SessionRef | undefined;
  private backgroundCandidateSessions: SessionRef[] = [];
  private permissionRequestPending = false;
  private stopped = false;

  constructor(
    private readonly store: DesktopAppStore,
    private readonly getWindow: () => BrowserWindow | null,
    private readonly notificationPermissionService: NotificationPermissionService,
    private readonly selectSessionInWindow?: (sessionRef: SessionRef) => Promise<void>,
  ) {}

  start(): () => void {
    const stopState = this.store.subscribe((state) => {
      this.latestState = state;
      for (const delivery of this.deliveries) {
        if (!this.store.hasSession(delivery.event.sessionRef)) this.end(delivery);
      }
      void this.reevaluateOnboardingState().catch((error: unknown) => {
        console.error("[notification-manager] reevaluateOnboardingState failed", error);
      });
    });
    const stopEvents = this.store.subscribeToSessionEvents((event, state) => {
      this.latestState = state;
      void this.reevaluateOnboardingState().catch((error: unknown) => {
        console.error("[notification-manager] reevaluateOnboardingState failed", error);
      });
      void this.handleEvent(event).catch((error: unknown) => {
        console.error("[notification-manager] handleEvent failed", error);
      });
    });
    return () => {
      this.stopped = true;
      this.deliveries.clear();
      stopState();
      stopEvents();
      this.trackWindow(null);
    };
  }

  trackWindow(window: BrowserWindow | null): void {
    if (window === this.trackedWindow) {
      return;
    }

    this.stopTrackingWindow?.();
    this.stopTrackingWindow = undefined;
    if (!window) {
      this.trackedWindow = null;
      this.lastActivelyViewedSession = undefined;
      this.backgroundCandidateSessions = [];
      return;
    }

    this.trackedWindow = window && !window.isDestroyed() ? window : null;
    if (!this.trackedWindow) {
      this.lastActivelyViewedSession = undefined;
      this.backgroundCandidateSessions = [];
      return;
    }

    const reevaluateVisibility = () => {
      void this.reevaluateOnboardingState(false).catch((error: unknown) => {
        console.error("[notification-manager] reevaluateOnboardingState failed", error);
      });
    };
    const clearTrackedWindow = () => {
      this.trackWindow(null);
    };

    this.trackedWindow.on("focus", reevaluateVisibility);
    this.trackedWindow.on("blur", reevaluateVisibility);
    this.trackedWindow.on("show", reevaluateVisibility);
    this.trackedWindow.on("hide", reevaluateVisibility);
    this.trackedWindow.on("minimize", reevaluateVisibility);
    this.trackedWindow.on("restore", reevaluateVisibility);
    this.trackedWindow.once("closed", clearTrackedWindow);
    this.stopTrackingWindow = () => {
      this.trackedWindow?.off("focus", reevaluateVisibility);
      this.trackedWindow?.off("blur", reevaluateVisibility);
      this.trackedWindow?.off("show", reevaluateVisibility);
      this.trackedWindow?.off("hide", reevaluateVisibility);
      this.trackedWindow?.off("minimize", reevaluateVisibility);
      this.trackedWindow?.off("restore", reevaluateVisibility);
      this.trackedWindow?.off("closed", clearTrackedWindow);
    };
    reevaluateVisibility();
  }

  private async handleEvent(event: SessionDriverEvent): Promise<void> {
    if (event.type === "sessionClosed") {
      this.lastNoticeBySession.delete(sessionKey(event.sessionRef));
    }
    if (!canNotify()) {
      return;
    }
    if (!this.shouldNotify(event)) {
      return;
    }

    if (event.type === "runCompleted") {
      const dedupeKey = `${sessionKey(event.sessionRef)}:${event.runId ?? "completed"}`;
      if (this.completedRunKeys.has(dedupeKey)) {
        return;
      }
      this.completedRunKeys.add(dedupeKey);
      // Bound the dedupe set so a long-lived process can't leak it unboundedly;
      // evict oldest (insertion-ordered) entries past the cap.
      while (this.completedRunKeys.size > MAX_COMPLETED_RUN_KEYS) {
        const oldest = this.completedRunKeys.values().next().value;
        if (oldest === undefined) {
          break;
        }
        this.completedRunKeys.delete(oldest);
      }
      await this.showNotification(event, event.snapshot.title, "Agent finished responding");
      return;
    }

    if (event.type === "runFailed") {
      await this.showNotification(
        event,
        this.titleForSession(event.sessionRef),
        this.failureBody(event.sessionRef, event.error),
      );
      return;
    }

    if (event.type === "hostUiRequest" && requiresAttention(event)) {
      if (!this.claimNoticeNotification(event)) {
        return;
      }
      await this.showNotification(
        event,
        this.titleForSession(event.sessionRef),
        hostUiBody(event, this.store.scheduledTaskBehind(event.sessionRef.sessionId)),
      );
    }
  }

  /** A notice never replaces a waiting dialog's notification, and a repeated notice notifies once. */
  private claimNoticeNotification(
    event: Extract<SessionDriverEvent, { type: "hostUiRequest" }>,
  ): boolean {
    if (event.request.kind !== "notify") {
      return true;
    }
    const key = sessionKey(event.sessionRef);
    if ((this.latestState?.sessionExtensionUiBySession[key]?.pendingDialogs.length ?? 0) > 0) {
      return false;
    }
    const now = Date.now();
    const notice = `${event.request.level ?? "info"}:${event.request.message}`;
    for (const [other, { at }] of this.lastNoticeBySession) {
      if (now - at >= REPEATED_NOTICE_WINDOW_MS) this.lastNoticeBySession.delete(other);
    }
    if (this.lastNoticeBySession.get(key)?.notice === notice) {
      return false;
    }
    this.lastNoticeBySession.set(key, { notice, at: now });
    return true;
  }

  private shouldNotify(event: SessionDriverEvent): boolean {
    if (
      event.type !== "runCompleted" &&
      event.type !== "runFailed" &&
      event.type !== "hostUiRequest"
    ) {
      return false;
    }
    if (!this.store.hasSession(event.sessionRef)) {
      return false;
    }

    const preferences = this.latestState?.notificationPreferences;
    if (event.type === "runCompleted" && preferences && !preferences.backgroundCompletion) {
      return false;
    }
    if (event.type === "runFailed" && preferences && !preferences.backgroundFailure) {
      return false;
    }
    if (event.type === "hostUiRequest" && preferences && !preferences.attentionNeeded) {
      return false;
    }

    const window = this.getWindow();
    if (!window || window.isDestroyed()) {
      return true;
    }

    return !isSessionActivelyViewed(this.latestState, event.sessionRef, window);
  }

  private async reevaluateOnboardingState(syncWindow = true): Promise<void> {
    if (syncWindow && this.syncWindowTracking()) {
      return;
    }
    if (!canNotify()) {
      this.lastActivelyViewedSession = undefined;
      this.backgroundCandidateSessions = [];
      return;
    }

    const state = this.latestState;
    if (!state) {
      this.lastActivelyViewedSession = undefined;
      this.backgroundCandidateSessions = [];
      return;
    }

    const window = this.getWindow();
    const nextActivelyViewedSession = this.getActivelyViewedSession(state, window);
    const previousActivelyViewedSession = this.lastActivelyViewedSession;
    this.lastActivelyViewedSession = nextActivelyViewedSession;

    if (
      previousActivelyViewedSession &&
      !sameSessionRef(previousActivelyViewedSession, nextActivelyViewedSession)
    ) {
      this.enqueueBackgroundCandidate(previousActivelyViewedSession);
    }
    if (nextActivelyViewedSession) {
      for (const delivery of this.deliveries) {
        if (sameSessionRef(delivery.event.sessionRef, nextActivelyViewedSession)) {
          this.end(delivery);
        }
      }
      this.backgroundCandidateSessions = this.backgroundCandidateSessions.filter(
        (candidateSessionRef) => !sameSessionRef(candidateSessionRef, nextActivelyViewedSession),
      );
    }

    await this.maybeRequestNotificationPermission(state, window);
  }

  private async maybeRequestNotificationPermission(
    state: DesktopAppState,
    window: BrowserWindow | null,
  ): Promise<void> {
    this.backgroundCandidateSessions = this.backgroundCandidateSessions.filter(
      (candidateSessionRef) => {
        if (isSessionActivelyViewed(state, candidateSessionRef, window)) {
          return false;
        }
        return Boolean(this.sessionFromLatestState(candidateSessionRef));
      },
    );
    if (!this.notificationPreferencesEnabled(state)) {
      return;
    }

    const runnableCandidate = () =>
      this.backgroundCandidateSessions.find(
        (candidateSessionRef) =>
          this.sessionFromLatestState(candidateSessionRef)?.status === "running" &&
          this.store.hasSession(candidateSessionRef),
      );
    const nextRunnableCandidate = runnableCandidate();
    if (!nextRunnableCandidate) {
      return;
    }

    if (this.permissionRequestPending) {
      return;
    }

    this.permissionRequestPending = true;
    let wanted = true;
    try {
      await this.notificationPermissionService.ensurePermission(() => {
        // When its thread was removed, another one can have moved to the background meanwhile.
        wanted =
          !this.stopped &&
          (this.store.hasSession(nextRunnableCandidate) || runnableCandidate() !== undefined) &&
          this.latestState !== undefined &&
          this.notificationPreferencesEnabled(this.latestState);
        return wanted;
      });
    } finally {
      // One that waits here can still become a reason when nothing was asked for it.
      if (wanted) this.backgroundCandidateSessions = [];
      this.permissionRequestPending = false;
    }
  }

  private enqueueBackgroundCandidate(sessionRef: SessionRef): void {
    if (
      this.backgroundCandidateSessions.some((candidateSessionRef) =>
        sameSessionRef(candidateSessionRef, sessionRef),
      )
    ) {
      return;
    }
    this.backgroundCandidateSessions.push(sessionRef);
  }

  private async showNotification(
    event: SessionDriverEvent,
    title: string,
    body: string,
  ): Promise<void> {
    const delivery: Delivery = { event };
    this.deliveries.add(delivery);
    try {
      if (process.platform === "darwin") {
        const wasOpen = this.isOpenQuestion(event);
        // Everything that can change while macOS is asking.
        const wanted = () =>
          this.deliveries.has(delivery) &&
          (!wasOpen || this.isOpenQuestion(event)) &&
          this.shouldNotify(event);
        await this.notificationPermissionService
          .askBeforeNotifying(wanted)
          .catch((error: unknown) => {
            console.error("[notification-manager] askBeforeNotifying failed", error);
          });
        if (!wanted()) return;
      }
      // Nothing is waited for from here until it is on the screen.
      for (const older of this.deliveries) {
        if (older === delivery) break;
        if (sameSessionRef(older.event.sessionRef, event.sessionRef)) this.end(older);
      }
      if (!process.env.PI_APP_TEST_MODE) this.present(delivery, title, body);
    } finally {
      if (!delivery.shown) this.end(delivery);
    }
    await this.logNotification(event.sessionRef, title, body);
  }

  private present(delivery: Delivery, title: string, body: string): void {
    const notification = new Notification({
      title,
      body,
      silent: false,
    });
    notification.on("click", () => {
      const { sessionRef } = delivery.event;
      // A click can come late. The store would open another thread in place of a removed one.
      if (!this.store.hasSession(sessionRef)) return;
      this.openSession(sessionRef)
        .then(() => this.end(delivery))
        .catch((error: unknown) => {
          console.error("[notification-manager] openSession failed", error);
        });
    });
    notification.on("close", () => {
      this.deliveries.delete(delivery);
    });
    notification.show();
    delivery.shown = notification;
  }

  private end(delivery: Delivery): void {
    this.deliveries.delete(delivery);
    delivery.shown?.close();
  }

  private isOpenQuestion(event: SessionDriverEvent): boolean {
    if (event.type !== "hostUiRequest") return false;
    const { requestId } = event.request;
    const ui = this.latestState?.sessionExtensionUiBySession[sessionKey(event.sessionRef)];
    return ui?.pendingDialogs.some((dialog) => dialog.requestId === requestId) ?? false;
  }

  private async logNotification(
    sessionRef: SessionRef,
    title: string,
    body: string,
  ): Promise<void> {
    const logPath = process.env.PI_APP_NOTIFICATION_LOG_PATH?.trim();
    if (!logPath) {
      return;
    }

    await mkdir(dirname(logPath), { recursive: true });
    await appendFile(
      logPath,
      `${JSON.stringify({ sessionRef, title, body, timestamp: new Date().toISOString() })}\n`,
      "utf8",
    );
  }

  /** Brings a window to the front with this thread open. */
  async openSession(sessionRef: SessionRef): Promise<void> {
    if (this.selectSessionInWindow) {
      await this.selectSessionInWindow(sessionRef);
    } else {
      await this.store.selectSession(sessionRef);
    }
    const window = this.getWindow();
    // Background tests keep every window off the screen.
    if (!window || window.isDestroyed() || process.env.PI_APP_TEST_MODE === "background") {
      return;
    }
    if (window.isMinimized()) {
      window.restore();
    }
    window.show();
    window.focus();
  }

  private sessionFromLatestState(sessionRef: SessionRef) {
    const state = this.latestState;
    const workspace = state?.workspaces.find((entry) => entry.id === sessionRef.workspaceId);
    return workspace?.sessions.find((entry) => entry.id === sessionRef.sessionId);
  }

  private getActivelyViewedSession(
    state: DesktopAppState,
    window: BrowserWindow | null,
  ): SessionRef | undefined {
    const selectedSession = getSelectedSession(state);
    if (!selectedSession) {
      return undefined;
    }

    const sessionRef = {
      workspaceId: state.selectedWorkspaceId,
      sessionId: state.selectedSessionId,
    };
    return isSessionActivelyViewed(state, sessionRef, window) ? sessionRef : undefined;
  }

  private notificationPreferencesEnabled(state: DesktopAppState): boolean {
    const preferences = state.notificationPreferences;
    return (
      preferences.backgroundCompletion ||
      preferences.backgroundFailure ||
      preferences.attentionNeeded
    );
  }

  private syncWindowTracking(): boolean {
    const window = this.getWindow();
    if (window !== this.trackedWindow) {
      this.trackWindow(window);
      return true;
    }
    return false;
  }

  /** What a person reads in the thread. What came back from the provider is only there. */
  private failureBody(
    { workspaceId }: SessionRef,
    { message, modelFailure, refusedModel }: SessionErrorInfo,
  ): string {
    if (!modelFailure || refusedModel) return message;
    const { reason, provider } = modelFailure;
    const known = this.latestState?.runtimeByWorkspace[workspaceId]?.providers;
    return modelFailureSentence(reason, known?.find(({ id }) => id === provider)?.name ?? provider);
  }

  private titleForSession(sessionRef: SessionRef): string {
    return this.sessionFromLatestState(sessionRef)?.title ?? "pi session";
  }
}

function requiresAttention(event: Extract<SessionDriverEvent, { type: "hostUiRequest" }>): boolean {
  // Info notices stay in-app so chatty extensions don't spam the OS.
  return (
    event.request.kind === "confirm" ||
    event.request.kind === "input" ||
    event.request.kind === "select" ||
    (event.request.kind === "notify" &&
      (event.request.level === "warning" || event.request.level === "error"))
  );
}

function hostUiBody(
  event: Extract<SessionDriverEvent, { type: "hostUiRequest" }>,
  scheduledTask: string | undefined,
): string {
  if (event.request.kind === "notify") {
    return `${event.request.level === "error" ? "Error" : "Warning"}: ${event.request.message}`;
  }
  if (
    event.request.kind === "confirm" ||
    event.request.kind === "input" ||
    event.request.kind === "select"
  ) {
    const question = event.request.title;
    return scheduledTask === undefined
      ? question
      : `Scheduled task “${scheduledTask}” is waiting for your answer: ${question}`;
  }
  return "Needs your input";
}

function sameSessionRef(left: SessionRef | undefined, right: SessionRef | undefined): boolean {
  if (!left || !right) {
    return left === right;
  }
  return left.workspaceId === right.workspaceId && left.sessionId === right.sessionId;
}
