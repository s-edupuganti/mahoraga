import { app, type BrowserWindow, Notification, shell } from "electron";
import { execFile } from "node:child_process";
import { appendFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { DesktopNotificationPermissionStatus } from "../../contracts/ipc";
import { isDecision, requestFromMacOs, type RequestResult } from "./macos-notification-request";

/** What a look counts for is settled when it begins, so it cannot matter which one ends first. */
interface Rank {
  readonly order: number;
  /** Goes up each time an answer becomes known, and each time it turns out to be gone. */
  readonly era: number;
  readonly knewAnswer: boolean;
}

type Read = () => Promise<DesktopNotificationPermissionStatus | undefined>;
type Look = (read: Read) => Promise<DesktopNotificationPermissionStatus>;

const execFileAsync = promisify(execFile);
const TEST_STATUS_ENV = "PI_APP_TEST_NOTIFICATION_PERMISSION_STATUS";
const TEST_REQUEST_RESULT_ENV = "PI_APP_TEST_NOTIFICATION_PERMISSION_REQUEST_RESULT";
const TEST_REQUEST_LOG_PATH_ENV = "PI_APP_TEST_NOTIFICATION_PERMISSION_REQUEST_LOG_PATH";
const TEST_SETTINGS_LOG_PATH_ENV = "PI_APP_TEST_NOTIFICATION_SETTINGS_LOG_PATH";
const TEST_HELPER_STATUS_ENV = "PI_APP_TEST_NOTIFICATION_PERMISSION_HELPER_STATUS";
const TEST_HELPER_STATUS_FILE_ENV = "PI_APP_TEST_NOTIFICATION_PERMISSION_HELPER_STATUS_FILE";
const TEST_HELPER_FOLLOWS_REQUEST_ENV =
  "PI_APP_TEST_NOTIFICATION_PERMISSION_HELPER_FOLLOWS_REQUEST";
const NOTIFICATION_STATUS_HELPER_NAME = "pi-gui-notification-status-helper";
const RECONCILIATION_POLL_INTERVAL_MS = 500;
const RECONCILIATION_MS = 10_000;
/** macOS's question stays on the screen longer than anybody waits for its answer. */
const LATE_ANSWER_MS = 60_000;
/** A look answers within a moment. One that takes longer hangs. */
const LOOK_MS = 3_000;

let testPermissionStatus = normalizePermissionStatus(process.env[TEST_STATUS_ENV]);

export class NotificationPermissionService {
  private window: BrowserWindow | null = null;
  private stopTrackingWindow: (() => void) | undefined;
  private readonly listeners = new Set<(status: DesktopNotificationPermissionStatus) => void>();
  private lastPublishedStatus: DesktopNotificationPermissionStatus = "unknown";
  private looks = 0;
  private era = 0;
  private newest: { readonly rank: Rank; readonly status: DesktopNotificationPermissionStatus } = {
    rank: { order: 0, era: 0, knewAnswer: false },
    status: "unknown",
  };
  private reconciliationBaselineStatus: DesktopNotificationPermissionStatus | null = null;
  private reconciliationPoll:
    { readonly endsAt: number; timer?: ReturnType<typeof setTimeout> } | undefined;
  private disposed = false;
  /** Whether the question was put to the person since the app started. */
  private asked = false;
  private asking: Promise<DesktopNotificationPermissionStatus> | undefined;
  private readonly handleAppReactivation = () => {
    void this.reconcileOnActivation().catch((error: unknown) => {
      console.error("[notification-permission] reconcileOnActivation failed", error);
    });
  };

  constructor(
    private readonly getWindow: () => BrowserWindow | null,
    private readonly macOs = {
      read: readNotificationPermissionStatus,
      request: requestNotificationPermissionInternal,
    },
    /** Only ever goes forward, also when the clock of the Mac is set. */
    private readonly now = () => performance.now(),
  ) {
    app.on("activate", this.handleAppReactivation);
    app.on("browser-window-focus", this.handleAppReactivation);
  }

  dispose(): void {
    this.disposed = true;
    app.off("activate", this.handleAppReactivation);
    app.off("browser-window-focus", this.handleAppReactivation);
    this.endReconciliation();
    this.trackWindow(null);
    this.listeners.clear();
  }

  trackWindow(window: BrowserWindow | null): void {
    if (window === this.window) {
      return;
    }

    this.stopTrackingWindow?.();
    this.stopTrackingWindow = undefined;
    this.window = window && !window.isDestroyed() ? window : null;
    if (!this.window) {
      return;
    }

    const handleWindowActivation = () => {
      void this.reconcileOnActivation().catch((error: unknown) => {
        console.error("[notification-permission] reconcileOnActivation failed", error);
      });
    };
    const clearTrackedWindow = () => {
      this.trackWindow(null);
    };

    this.window.on("focus", handleWindowActivation);
    this.window.on("show", handleWindowActivation);
    this.window.on("restore", handleWindowActivation);
    this.window.once("closed", clearTrackedWindow);
    this.stopTrackingWindow = () => {
      this.window?.off("focus", handleWindowActivation);
      this.window?.off("show", handleWindowActivation);
      this.window?.off("restore", handleWindowActivation);
      this.window?.off("closed", clearTrackedWindow);
    };
  }

  subscribe(listener: (status: DesktopNotificationPermissionStatus) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async getCurrentStatus(): Promise<DesktopNotificationPermissionStatus> {
    await this.look(() => this.macOs.read(this.getWindow()));
    return this.newest.status;
  }

  /** Gives what this look found, which a newer one can already have overtaken. */
  private readonly look: Look = async (read) => {
    const rank = this.begin();
    const status = (await read()) ?? "unknown";
    this.learn(rank, status);
    return status;
  };

  /** While the question is being put, everybody waits for the same one. */
  requestPermission(): Promise<DesktopNotificationPermissionStatus> {
    this.asking ??= this.ask().finally(() => {
      this.asking = undefined;
    });
    return this.asking;
  }

  private async ask(): Promise<DesktopNotificationPermissionStatus> {
    const rank = this.begin();
    const status = await this.macOs.request(this.getWindow(), this.look);
    const reached = status !== "unknown";
    this.asked ||= reached;
    if (status === "seen") return this.newest.status;
    // An answer to the question itself is the newest there is. Running out of time says nothing
    // about what the person chose.
    if (isDecision(status)) this.learn(this.begin(), status);
    else if (!isDecision(this.newest.status)) this.learn(rank, status);
    if (reached && this.newest.status === "default") {
      this.reconciliationBaselineStatus ??= "default";
      this.startReconciliationPoll(LATE_ANSWER_MS);
    }
    return this.newest.status;
  }

  /** Asks once at most: the person can still be thinking about it, and Settings can ask again. */
  async ensurePermission(): Promise<DesktopNotificationPermissionStatus> {
    const current = await this.getCurrentStatus();
    if (current !== "default" || this.asked) {
      return current;
    }
    return this.requestPermission();
  }

  async openSystemSettings(): Promise<void> {
    this.reconciliationBaselineStatus = await this.getCurrentStatus();
    this.clearReconciliationPoll();
    await openSystemNotificationSettingsInternal();
  }

  private async reconcileOnActivation(): Promise<void> {
    const status = await this.getCurrentStatus();
    const baseline = this.reconciliationBaselineStatus;
    if (baseline === null) {
      return;
    }
    const poll = this.reconciliationPoll;
    if (status !== baseline || (poll && this.now() >= poll.endsAt)) {
      this.endReconciliation();
      return;
    }
    // Coming back again and again does not make it look for longer.
    if (!poll) this.startReconciliationPoll(RECONCILIATION_MS);
  }

  /** Looks until something changed or the time is over, however long each look takes. */
  private startReconciliationPoll(lengthMs: number): void {
    this.clearReconciliationPoll();
    if (this.disposed) return;
    const poll: NonNullable<typeof this.reconciliationPoll> = { endsAt: this.now() + lengthMs };
    this.reconciliationPoll = poll;

    const look = async () => {
      const left = poll.endsAt - this.now();
      if (left <= 0) {
        this.endReconciliation();
        return;
      }
      // One that hangs is not waited for. Should it end after all, it still reports what it found.
      const status = await within(this.getCurrentStatus(), Math.min(left, LOOK_MS));
      if (this.reconciliationPoll !== poll) return;
      if (status !== undefined && status !== this.reconciliationBaselineStatus) {
        this.endReconciliation();
        return;
      }
      schedule();
    };
    const schedule = () => {
      if (this.now() >= poll.endsAt) {
        this.endReconciliation();
        return;
      }
      poll.timer = setTimeout(() => {
        look().catch((error: unknown) => {
          console.error("[notification-permission] look failed", error);
          if (this.reconciliationPoll === poll) schedule();
        });
      }, RECONCILIATION_POLL_INTERVAL_MS);
    };
    schedule();
  }

  private endReconciliation(): void {
    this.reconciliationBaselineStatus = null;
    this.clearReconciliationPoll();
  }

  private clearReconciliationPoll(): void {
    clearTimeout(this.reconciliationPoll?.timer);
    this.reconciliationPoll = undefined;
  }

  private begin(): Rank {
    const knewAnswer = isDecision(this.newest.status);
    return { order: ++this.looks, era: this.era, knewAnswer };
  }

  private learn(rank: Rank, status: DesktopNotificationPermissionStatus): void {
    // A look that could not be read says nothing about the status, also when nothing is known yet.
    if (status === "unknown" || !this.counts(rank, status)) return;
    if (isDecision(status) !== isDecision(this.newest.status)) this.era += 1;
    this.newest = { rank, status };
    this.publish(status);
  }

  /**
   * Of two looks the one that began last counts. Only while no answer is known, any answer beats
   * finding none: the person may have given it during both.
   */
  private counts(rank: Rank, status: DesktopNotificationPermissionStatus): boolean {
    const { newest } = this;
    if (rank.era !== newest.rank.era) return rank.era > newest.rank.era;
    const answered = isDecision(status);
    if (!rank.knewAnswer && answered !== isDecision(newest.status)) return answered;
    return rank.order > newest.rank.order;
  }

  private publish(status: DesktopNotificationPermissionStatus): void {
    if (status === this.lastPublishedStatus) {
      return;
    }
    this.lastPublishedStatus = status;
    for (const listener of this.listeners) {
      listener(status);
    }
  }
}

/** Undefined when the work takes longer than this. */
async function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const over = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await Promise.race([work, over]);
  } finally {
    clearTimeout(timer);
  }
}

export async function readNotificationPermissionStatus(
  window: BrowserWindow | null,
): Promise<DesktopNotificationPermissionStatus> {
  if (testPermissionStatus) {
    return testPermissionStatus;
  }

  // Only macOS knows. When its answer is missing for a moment, the page's own would be a guess: it
  // says "granted" whatever the person chose.
  if (resolveNotificationStatusHelperPath()) {
    return (await readPackagedMacOsNotificationPermissionStatus()) ?? "unknown";
  }

  return readRendererNotificationPermission(window);
}

async function requestNotificationPermissionInternal(
  window: BrowserWindow | null,
  look: Look,
): Promise<RequestResult> {
  await logPermissionRequestAttempt();
  const seen = async () => {
    await look(() => readNotificationPermissionStatus(window));
    return "seen" as const;
  };
  const override = normalizePermissionStatus(process.env[TEST_REQUEST_RESULT_ENV]);
  if (process.platform === "darwin" && app.isPackaged) {
    if (override) {
      await updatePackagedHelperOverrideStatus(override);
      return seen();
    }

    const packagedMacOsStatus = await requestFromMacOs({
      ask: requestPackagedMacOsNotificationPermission,
      // Electron connects the app to answer this.
      connect: () => void Notification.isSupported(),
      look: () => look(readPackagedMacOsNotificationPermissionStatus),
      pause: (ms) => delay(ms),
    });
    // The page's own request says "granted" without asking anybody, so it is no way out here.
    return packagedMacOsStatus ?? "unknown";
  }

  if (!window || window.isDestroyed() || window.webContents.isDestroyed()) {
    if (override) {
      testPermissionStatus = override;
      return override;
    }
    return "unknown";
  }

  try {
    const value: unknown = await window.webContents.executeJavaScript(
      override
        ? `globalThis.Notification ? Promise.resolve(${JSON.stringify(override)}) : Promise.resolve("unsupported")`
        : `globalThis.Notification ? Notification.requestPermission() : Promise.resolve("unsupported")`,
      true,
    );
    const normalized = normalizePermissionStatus(value) ?? "unknown";
    if (override) {
      testPermissionStatus = normalized;
    }
    await updatePackagedHelperOverrideStatus(normalized);
    return await seen();
  } catch {
    return "unknown";
  }
}

async function requestPackagedMacOsNotificationPermission(): Promise<
  DesktopNotificationPermissionStatus | undefined
> {
  const helperPath = resolveNotificationStatusHelperPath();
  if (!helperPath) {
    return undefined;
  }

  try {
    const { stdout } = await execFileAsync(helperPath, ["--request"], {
      env: process.env,
    });
    const parsed = JSON.parse(stdout) as { status?: unknown };
    return normalizePermissionStatus(parsed.status) ?? "unknown";
  } catch (error) {
    // One that did start can have asked before it failed.
    const { syscall } = error as NodeJS.ErrnoException;
    return syscall?.startsWith("spawn") ? undefined : "unknown";
  }
}

async function openSystemNotificationSettingsInternal(): Promise<void> {
  const testLogPath = process.env[TEST_SETTINGS_LOG_PATH_ENV]?.trim();
  if (testLogPath) {
    await appendFile(testLogPath, `${new Date().toISOString()}\n`, "utf8");
    return;
  }

  if (process.platform !== "darwin") {
    await shell.openExternal(
      "https://support.apple.com/guide/mac-help/change-notifications-settings-mh40583/mac",
    );
    return;
  }

  const targets = [
    "x-apple.systempreferences:com.apple.Notifications-Settings.extension",
    "x-apple.systempreferences:com.apple.preference.notifications",
  ] as const;

  for (const target of targets) {
    try {
      await execFileAsync("open", [target]);
      return;
    } catch {
      // Try the next fallback.
    }
  }

  await shell.openPath("/System/Applications/System Settings.app");
}

async function readRendererNotificationPermission(
  window: BrowserWindow | null,
): Promise<DesktopNotificationPermissionStatus> {
  if (!window || window.isDestroyed() || window.webContents.isDestroyed()) {
    return "unknown";
  }

  try {
    const value: unknown = await window.webContents.executeJavaScript(
      `globalThis.Notification?.permission ?? "unsupported"`,
      true,
    );
    return normalizePermissionStatus(value) ?? "unknown";
  } catch {
    return "unknown";
  }
}

async function readPackagedMacOsNotificationPermissionStatus(): Promise<
  DesktopNotificationPermissionStatus | undefined
> {
  const helperPath = resolveNotificationStatusHelperPath();
  if (!helperPath) {
    return undefined;
  }
  try {
    const { stdout } = await execFileAsync(helperPath, [], {
      env: process.env,
      timeout: LOOK_MS,
      killSignal: "SIGKILL",
    });
    const parsed = JSON.parse(stdout) as { status?: unknown };
    return normalizePermissionStatus(parsed.status);
  } catch {
    return undefined;
  }
}

function resolveNotificationStatusHelperPath(): string | undefined {
  if (process.platform !== "darwin" || !app.isPackaged) {
    return undefined;
  }

  return path.join(process.resourcesPath, "..", "MacOS", NOTIFICATION_STATUS_HELPER_NAME);
}

async function logPermissionRequestAttempt(): Promise<void> {
  const testLogPath = process.env[TEST_REQUEST_LOG_PATH_ENV]?.trim();
  if (!testLogPath) {
    return;
  }

  await appendFile(testLogPath, `${new Date().toISOString()}\n`, "utf8");
}

async function updatePackagedHelperOverrideStatus(
  status: DesktopNotificationPermissionStatus,
): Promise<void> {
  if (process.env[TEST_HELPER_FOLLOWS_REQUEST_ENV] !== "1") {
    return;
  }

  const helperStatusFilePath = process.env[TEST_HELPER_STATUS_FILE_ENV]?.trim();
  if (helperStatusFilePath) {
    await writeFile(helperStatusFilePath, `${status}\n`, "utf8");
    return;
  }

  if (
    !(TEST_HELPER_STATUS_ENV in process.env) ||
    !normalizePermissionStatus(process.env[TEST_HELPER_STATUS_ENV])
  ) {
    return;
  }
  process.env[TEST_HELPER_STATUS_ENV] = status;
}

function normalizePermissionStatus(
  value: unknown,
): DesktopNotificationPermissionStatus | undefined {
  switch (value) {
    case "granted":
    case "denied":
    case "default":
    case "unsupported":
    case "unknown":
      return value;
    default:
      return undefined;
  }
}
