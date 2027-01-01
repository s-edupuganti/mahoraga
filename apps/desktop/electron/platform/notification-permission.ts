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
/** A look answers within a moment. What goes on without it waits no longer, but it still counts. */
const LOOK_MS = 3_000;
/** The helper itself gives up after five seconds. One that runs for longer than this hangs. */
const HELPER_LIMIT = { timeout: 10_000, killSignal: "SIGKILL" } as const;

/** Undefined when it takes longer than that. */
async function within<T>(ms: number, work: Promise<T>): Promise<T | undefined> {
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

/** What a page says. Electron never answers once its window was closed, so that has an end too. */
const askPage = (window: BrowserWindow, code: string): Promise<unknown> =>
  within(HELPER_LIMIT.timeout, window.webContents.executeJavaScript(code, true));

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
  private readonly closing = new AbortController();
  /** Whether the question was put to the person since the app started. */
  private asked = false;
  private askingAgainShowsNothing = false;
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
    this.closing.abort();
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
    return this.shown();
  }

  /**
   * For a page that shows the status. While nothing at all is known such a page has nothing to
   * offer, so it goes on looking for a minute from then. What it finds is published.
   */
  async refresh(): Promise<DesktopNotificationPermissionStatus> {
    if ((await this.glance(LOOK_MS)) === "unknown") {
      this.reconciliationBaselineStatus = "unknown";
      this.startReconciliationPoll(LATE_ANSWER_MS);
    }
    return this.shown();
  }

  private shown(): DesktopNotificationPermissionStatus {
    const { status } = this.newest;
    return status === "default" && this.askingAgainShowsNothing ? "asked" : status;
  }

  /** What is known after one more look. One that hangs still reports what it finds in the end. */
  private async glance(ms: number): Promise<DesktopNotificationPermissionStatus> {
    await within(ms, this.getCurrentStatus());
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
    const came = await this.macOs.request(this.getWindow(), this.look, this.closing.signal);
    const reached = came !== "unknown";
    this.asked ||= reached;
    if (came === "seen") return this.shown();
    this.askingAgainShowsNothing ||= came === "asked";
    const status = came === "asked" ? "default" : came;
    // An answer to the question itself is the newest there is. Running out of time says nothing
    // about what the person chose.
    if (isDecision(status)) this.learn(this.begin(), status);
    else if (!isDecision(this.newest.status)) this.learn(rank, status);
    this.publish();
    if (reached && this.newest.status === "default") {
      this.reconciliationBaselineStatus = "default";
      this.startReconciliationPoll(LATE_ANSWER_MS);
    }
    return this.shown();
  }

  /**
   * Asks once at most: the person can still be thinking about it, and Settings can ask again. The
   * look before it can take a while, so whether it is still wanted counts after that.
   */
  async ensurePermission(wanted = () => true): Promise<DesktopNotificationPermissionStatus> {
    await this.getCurrentStatus();
    const over = this.closing.signal.aborted || !wanted();
    if (over || this.newest.status !== "default" || this.asked) return this.shown();
    return this.requestPermission();
  }

  /**
   * Before a notification is shown: that connects the app, so macOS would put its question then,
   * without the app knowing. Asking first also gives the person the time to allow this one.
   */
  async askBeforeNotifying(wanted: () => boolean): Promise<void> {
    if (!isDecision(this.newest.status)) await this.ensurePermission(wanted);
  }

  async openSystemSettings(): Promise<void> {
    const status = await this.glance(LOOK_MS);
    if (this.closing.signal.aborted) return;
    this.reconciliationBaselineStatus = status;
    this.clearReconciliationPoll();
    await openSystemNotificationSettingsInternal();
  }

  private async reconcileOnActivation(): Promise<void> {
    await this.getCurrentStatus();
    const { status } = this.newest;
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
    if (this.closing.signal.aborted) return;
    const poll: NonNullable<typeof this.reconciliationPoll> = { endsAt: this.now() + lengthMs };
    this.reconciliationPoll = poll;

    const look = async () => {
      const left = poll.endsAt - this.now();
      if (left <= 0) {
        // One last look, also when the Mac slept past the end. It reports by itself.
        this.endReconciliation();
        await this.getCurrentStatus();
        return;
      }
      const status = await this.glance(Math.min(left, LOOK_MS));
      if (this.reconciliationPoll !== poll) return;
      if (status !== this.reconciliationBaselineStatus) {
        this.endReconciliation();
        return;
      }
      schedule();
    };
    const schedule = () => {
      const left = Math.max(0, poll.endsAt - this.now());
      poll.timer = setTimeout(
        () => {
          look().catch((error: unknown) => {
            console.error("[notification-permission] look failed", error);
            if (this.reconciliationPoll === poll) schedule();
          });
        },
        Math.min(left, RECONCILIATION_POLL_INTERVAL_MS),
      );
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
    this.publish();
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

  private publish(): void {
    const status = this.shown();
    if (status === this.lastPublishedStatus) {
      return;
    }
    this.lastPublishedStatus = status;
    for (const listener of this.listeners) {
      listener(status);
    }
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
  closing: AbortSignal,
): Promise<RequestResult> {
  await logPermissionRequestAttempt();
  const seen = async () => {
    await look(() => readNotificationPermissionStatus(window));
    return "seen" as const;
  };
  if (process.env[TEST_REQUEST_RESULT_ENV] === "asked") return "asked";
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
      closing,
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
    const value = await askPage(
      window,
      override
        ? `globalThis.Notification ? Promise.resolve(${JSON.stringify(override)}) : Promise.resolve("unsupported")`
        : `globalThis.Notification ? Notification.requestPermission() : Promise.resolve("unsupported")`,
    );
    if (value === undefined) return "unknown";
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
      ...HELPER_LIMIT,
    });
    const parsed = JSON.parse(stdout) as { status?: unknown };
    return normalizePermissionStatus(parsed.status) ?? "unknown";
  } catch (error) {
    // One that did start can have asked before it failed or was ended.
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
    const value = await askPage(window, `globalThis.Notification?.permission ?? "unsupported"`);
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
      ...HELPER_LIMIT,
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
