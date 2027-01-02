import { isRemotelyControlled } from "./platform/remote-control";
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  Menu,
  nativeImage,
  nativeTheme,
  net,
  powerMonitor,
  protocol,
  screen,
  session,
  shell,
  type MenuItemConstructorOptions,
  type MessageBoxOptions,
} from "electron";
import { isValidHttpBaseUrl, startSideSession } from "@pi-gui/pi-sdk-driver";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import type {
  AgentToolResult,
  ExtensionContext,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { augmentPosixPath } from "../scripts/augment-path.cjs";
import { DesktopAppStore, PERMISSION_LEVELS_EXTENSION } from "./application/app-store";
import { createLostScreen } from "./application/lost-screen";
import { DEFAULT_MAHORAGA_SETTINGS } from "../contracts/mahoraga";
import { TOOL_IMAGE_SCHEME } from "../contracts/tool-output-images";
import { reopenCrashedPage, type AppPage } from "./windows/crashed-page";
import { WindowOwner } from "./windows/window-owner";
import { PendingComposerDraftFlusher } from "./windows/pending-draft-flush";
import { createScreenBar } from "./windows/screen-bar";
import { onPageEnded, openScreenBarWindow } from "./windows/screen-bar-window";
import { StoppedScreen } from "./mahoraga/stopped-screen";
import { SignInWindow } from "./windows/sign-in-window";
import { windowChromeArguments, windowChromeOptions } from "./windows/window-chrome";
import { TurnCheckpointStore } from "./workbench/checkpoint-store";
import {
  DesktopExtensionViewOwner,
  DESKTOP_EXTENSION_SCHEME,
} from "./extensions/extension-view-owner";
import { performExtensionViewHostAction } from "./extensions/extension-view-actions";
import { extensionFrameDocument } from "./extensions/extension-frame-document";
import { ReviewOwner } from "./workbench/review-owner";
import { registerDesktopIpc } from "./ipc/register-desktop-ipc";
import { createFreefallCompanion, type FreefallCompanion } from "./freefall/companion";
import { freefallInstallerFor } from "./freefall/install";
import { createScreenSetup } from "./freefall/setup";
import { createActivityLog } from "./application/activity-log";
import { openRunLog, redact } from "./platform/run-log";
import { findStartProblem } from "./platform/start-problem";
import { createFreefallExtension, missedAnswerRefusal } from "./freefall/extension";
import { createBuiltInScreenExtension } from "./screen-driver/extension";
import {
  builtInScreenHelperPath,
  createBuiltInScreenDriver,
  permissionsForSetup,
  type BuiltInScreenDriver,
} from "./screen-driver/host";
import { createHelperPermissions } from "./screen-driver/permissions";
import { createMahoragaExtension } from "./mahoraga/extension";
import { scheduledAnswerLimitMs } from "./mahoraga/settings";
import { permissionLevelFromEnv } from "./application/permission-level";
import {
  builtInPermissionsFor,
  isAutomatedRun,
  usesBuiltInScreenDriver,
} from "./application/built-in-screen-driver";
import {
  createOrchestrationRuntimeExtension,
  createOrchestrationRuntimeTools,
  type OrchestrationRuntimeBridge,
} from "./orchestration/orchestration-runtime";
import {
  createScheduledTaskRuntimeExtension,
  createScheduledTaskRuntimeTools,
  type ScheduledTaskRuntimeBridge,
} from "./scheduled-tasks/scheduled-task-runtime";
import { getChangedFiles, getFileDiff, stageFile } from "./platform/files/app-store-diff";
import { listWorkspaceFiles, readWorkspaceFile } from "./platform/files/app-store-files";
import { resolveExistingWorkspacePath } from "./platform/files/workspace-paths";
import { MAIN_DEV_RELOAD_MARKER } from "./dev-reload-main-probe";
import { NotificationManager } from "./platform/notification-manager";
import { NotificationPermissionService } from "./platform/notification-permission";
import {
  checkForUpdate,
  initUpdateChecker,
  openReleasesPage,
  UPDATE_CHECKS_ENABLED,
} from "./platform/update-checker";
import { ThemeManager } from "./platform/theme-manager";
import { EditorService } from "./platform/editors/editor-service";
import { windowBackgroundFor } from "../contracts/theme";
import { startQuitGuard } from "./platform/quit-guard";
import { createQuitSteps } from "./platform/quit-steps";
import { endShellsThatStay, TerminalService } from "./platform/terminal-service";
import type { DesktopAppState, DesktopAppViewState } from "../contracts/desktop-state";
import {
  builtInScreenArgument,
  desktopCommands,
  desktopIpc,
  getDesktopCommandFromShortcut,
  isSinglePressCommand,
  isCloseFocusedSurfaceShortcut,
  getSidePanelTabCommand,
  platformShortcutModifier,
  type CustomProviderProbeInput,
  type CustomProviderProbeResult,
} from "../contracts/ipc";
import {
  assertComposerImageBytes,
  assertComposerImageFileSizes,
  assertComposerImagePixels,
  SUPPORTED_COMPOSER_IMAGE_TYPES,
  type ClipboardImageRead,
} from "../contracts/composer-attachments";
import type {
  ComposerAttachment,
  ComposerFileAttachment,
  ComposerImageAttachment,
} from "../contracts/desktop-state";
import type { SessionDriverEvent } from "@pi-gui/session-driver";
import type { GenerateThreadTitleOptions } from "@pi-gui/pi-sdk-driver";
import type { SessionRef, WorkspaceRef } from "@pi-gui/session-driver";
import type { RuntimeLoginCallbacks } from "@pi-gui/session-driver/runtime-types";

protocol.registerSchemesAsPrivileged([
  {
    scheme: DESKTOP_EXTENSION_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
  { scheme: TOOL_IMAGE_SCHEME, privileges: { standard: true, secure: true } },
]);

const isDev = Boolean(process.env.ELECTRON_RENDERER_URL);
const appTestMode = resolveAppTestMode(process.env.PI_APP_TEST_MODE);
const windowTestMode = appTestMode ?? "foreground";
const devReloadMarkersEnabled = process.env.PI_APP_DEV_RELOAD_MARKERS === "1";
const TURN_CAPTURE_BACKSTOP_MS = 10_000;
let store: DesktopAppStore;
let extensionViewOwner: DesktopExtensionViewOwner | undefined;
let windowOwner: WindowOwner;
const themeManager = new ThemeManager();
const editorService = new EditorService();
let mainWindow: BrowserWindow | null = null;
let notificationManager: NotificationManager | undefined;
let notificationPermissionService: NotificationPermissionService | undefined;
let terminalService: TerminalService | undefined;
let freefallCompanion: FreefallCompanion | undefined;
let builtInScreenDriver: BuiltInScreenDriver | undefined;
let integratedTerminalShell = "";
let applicationRelaunchRequested = false;

function requestApplicationRelaunch(): void {
  if (applicationRelaunchRequested) {
    return;
  }
  applicationRelaunchRequested = true;
  app.relaunch();
  app.quit();
}

interface OrchestrationRuntimeToolTestInput {
  readonly toolName: string;
  readonly toolCallId?: string;
  readonly sessionRef: SessionRef;
  readonly params: unknown;
}

interface ScheduledTaskRuntimeToolTestInput {
  readonly toolName: string;
  readonly toolCallId?: string;
  readonly sessionRef: SessionRef;
  readonly params: unknown;
}

function createStoreBackedScheduledTaskRuntimeBridge(): ScheduledTaskRuntimeBridge {
  return {
    createScheduledTask: async (ctx, input) => {
      await store.initialize();
      return store.createScheduledTaskToolResult(sessionRefFromExtensionContext(ctx), input);
    },
    listScheduledTasks: async () => {
      await store.initialize();
      return store.listScheduledTasksToolResult();
    },
    updateScheduledTask: async (_ctx, input) => {
      await store.initialize();
      return store.updateScheduledTaskToolResult(input);
    },
  };
}

async function runScheduledTaskRuntimeToolForTest(
  bridge: ScheduledTaskRuntimeBridge,
  input: ScheduledTaskRuntimeToolTestInput,
): Promise<AgentToolResult<unknown>> {
  await store.initialize();
  const tool = createScheduledTaskRuntimeTools(bridge, () => input.sessionRef.workspaceId).find(
    (entry) => entry.name === input.toolName,
  );
  if (!tool) {
    throw new Error(`Unknown scheduled-task runtime tool: ${input.toolName}`);
  }
  return tool.execute(
    input.toolCallId ?? `test-${input.toolName}`,
    input.params,
    undefined,
    undefined,
    createTestExtensionContext(input.sessionRef),
  );
}

let stopNotifications: (() => void) | undefined;
let stopUpdateChecker: (() => void) | undefined;
let stopPruningTerminals: (() => void) | undefined;
let retainedTerminalWorkspacePathSignature = "";
// The next page starts without the focus and only tells of a change, so each page has its own.
const terminalFocusedPages = new WeakSet<AppPage>();
const sidePanelFocusedPages = new WeakSet<AppPage>();
const surfaceCloseShortcutIds = new Set<number>();
// "flushing" while quit saves drafts and the store; "done" once quit may proceed.
let quitFlush: "idle" | "flushing" | "done" = "idle";
let endQuitSoon: ((isSaved: boolean) => void) | undefined;
let isEverythingSaved = false;

const SUPPORTED_IMAGE_TYPES = SUPPORTED_COMPOSER_IMAGE_TYPES;
const SUPPORTED_IMAGE_MIME_TYPES = new Set<string>(
  SUPPORTED_IMAGE_TYPES.map((type) => type.mimeType),
);
const NEW_WINDOW_MENU_ITEM_ID = "file.new-window";

function createStoreBackedOrchestrationRuntimeBridge(): OrchestrationRuntimeBridge {
  return {
    archiveChildThreads: async (ctx, threadIds) => {
      await store.initialize();
      return store.archiveChildThreadsToolResult(sessionRefFromExtensionContext(ctx), threadIds);
    },
    createChildThread: async (ctx, input) => {
      await store.initialize();
      return store.createChildThreadToolResult(sessionRefFromExtensionContext(ctx), input);
    },
    listThreads: async (ctx, input) => {
      await store.initialize();
      return store.listThreadsToolResult(sessionRefFromExtensionContext(ctx), input.workspace);
    },
    readThread: async (ctx, threadId) => {
      await store.initialize();
      return store.readThreadToolResult(sessionRefFromExtensionContext(ctx), threadId);
    },
    sendMessageToThread: async (ctx, input) => {
      await store.initialize();
      return store.sendMessageToThreadToolResult(sessionRefFromExtensionContext(ctx), input);
    },
  };
}

function sessionRefFromExtensionContext(ctx: ExtensionContext): SessionRef {
  const sessionId = ctx.sessionManager.getSessionId();
  const cwd = path.resolve(ctx.sessionManager.getCwd?.() ?? ctx.cwd);
  const sessionRef = store.findSessionRefByCwdAndSessionId(cwd, sessionId);
  if (!sessionRef) {
    throw new Error(`Unable to resolve orchestration session for ${cwd}:${sessionId}`);
  }
  return sessionRef;
}

async function runOrchestrationRuntimeToolForTest(
  bridge: OrchestrationRuntimeBridge,
  input: OrchestrationRuntimeToolTestInput,
): Promise<AgentToolResult<unknown>> {
  await store.initialize();
  const tool = createOrchestrationRuntimeTools(bridge).find(
    (entry) => entry.name === input.toolName,
  );
  if (!tool) {
    throw new Error(`Unknown orchestration runtime tool: ${input.toolName}`);
  }
  return tool.execute(
    input.toolCallId ?? `test-${input.toolName}`,
    input.params,
    undefined,
    undefined,
    createTestExtensionContext(input.sessionRef),
  );
}

function createTestExtensionContext(sessionRef: SessionRef): ExtensionToolContext {
  const workspace = store
    .snapshot()
    .workspaces.find(
      (entry) =>
        entry.id === sessionRef.workspaceId &&
        entry.sessions.some((session) => session.id === sessionRef.sessionId),
    );
  if (!workspace) {
    throw new Error(`Unknown test session: ${sessionRef.workspaceId}:${sessionRef.sessionId}`);
  }

  return {
    hasUI: false,
    mode: "json",
    cwd: workspace.path,
    sessionManager: {
      getSessionId: () => sessionRef.sessionId,
      getCwd: () => workspace.path,
    } as ExtensionContext["sessionManager"],
    ui: {} as ExtensionContext["ui"],
    modelRegistry: {} as ExtensionContext["modelRegistry"],
    scopedModels: [],
    model: undefined,
    signal: undefined,
    isIdle: () => true,
    isProjectTrusted: () => true,
    abort: () => undefined,
    hasPendingMessages: () => false,
    shutdown: () => undefined,
    getContextUsage: () => undefined,
    compact: () => undefined,
    getSystemPrompt: () => "",
    tools: [],
    executeTool: () => Promise.reject(new Error("Nested tool calls are not available in tests")),
  };
}
const OPEN_FOLDER_MENU_ITEM_ID = "file.open-folder";
const CHECK_FOR_UPDATES_MENU_ITEM_ID = "app.check-for-updates";
const QUIT_FLUSH_TIMEOUT_MS = 5_000;
// Part of that budget. What does not stop by then ends with the app, and the rest is still saved.
const QUIT_STOP_TIMEOUT_MS = 2_000;
const QUIT_LEASE_TIMEOUT_MS = 2_000;
// For what the app cannot bound itself: its own code standing still, and Chromium's end after it.
// The first is longer than all limits above together, so it never cuts off what they allow.
const QUIT_SAVING_SECONDS = (QUIT_FLUSH_TIMEOUT_MS + QUIT_LEASE_TIMEOUT_MS) / 1_000 + 1;
const QUIT_ENDING_SECONDS = 3;
// Part of the quit budget above: renderers get this long to send their debounced drafts.
const DRAFT_FLUSH_TIMEOUT_MS = 2_000;
const composerDraftFlusher = new PendingComposerDraftFlusher(DRAFT_FLUSH_TIMEOUT_MS, (window) =>
  windowOwner.readyPageOf(window),
);
// Windows whose draft was flushed and whose close is now allowed through.
const windowsClosingAfterDraftFlush = new WeakSet<BrowserWindow>();

function getTerminalService(): TerminalService {
  if (!terminalService) {
    terminalService = new TerminalService({
      getWorkspacePath: (workspaceId) => store.getWorkspacePath(workspaceId),
      getIntegratedTerminalShell: () => integratedTerminalShell,
      isPackaged: app.isPackaged,
      send: (contents, channel, payload) => windowOwner.pageOf(contents)?.send(channel, payload),
    });
  }
  return terminalService;
}

// Resolve the bundled application icon. In dev the repo's `resources/icon.png`
// sits two levels up from the compiled `out/main/main.js`; in a packaged build
// it is copied to `process.resourcesPath` via `extraResources` in
// electron-builder.yml. On macOS packaged builds the window/dock icon already
// comes from `icon.icns` in the app bundle, so we only need the PNG for dev
// and for Linux/Windows window chrome.
const appIconPath = app.isPackaged
  ? path.join(process.resourcesPath, "icon.png")
  : path.join(__dirname, "..", "..", "resources", "icon.png");
const appIcon = nativeImage.createFromPath(appIconPath);

function parseExternalWebUrl(url: string): URL | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : null;
  } catch {
    return null;
  }
}

function appRendererUrl(): string {
  if (isDev && process.env.ELECTRON_RENDERER_URL) {
    return process.env.ELECTRON_RENDERER_URL;
  }
  const indexPath = path.join(__dirname, "..", "renderer", "index.html");
  return pathToFileURL(indexPath).toString();
}

function isInAppNavigationUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const appUrl = new URL(appRendererUrl());
    return parsed.href === appUrl.href || (isDev && parsed.origin === appUrl.origin);
  } catch {
    return false;
  }
}

function openExternalWebUrl(url: string): boolean {
  const parsed = parseExternalWebUrl(url);
  if (!parsed) {
    return false;
  }
  void shell.openExternal(parsed.toString()).catch((error) => {
    console.error(`Failed to open external URL: ${parsed.toString()}`, error);
  });
  return true;
}

/** MCP sign-in pages: any https URL, or http only on this machine (a local OAuth server). */
function openMcpSignInUrl(url: string): void {
  const parsed = parseExternalWebUrl(url);
  const loopback =
    parsed?.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname.toLowerCase());
  if (!parsed || (parsed.protocol !== "https:" && !loopback)) {
    // Sign-in URLs carry state and codes in their query, so logs name the origin at most.
    console.error(
      `Refusing to open an MCP sign-in URL${parsed ? ` on ${parsed.origin}` : " that is not http or https"}`,
    );
    showMcpSignInUrl(url, "Mahoraga opens only https links, or http links on this computer.");
    return;
  }
  shell.openExternal(parsed.toString()).catch((error: unknown) => {
    console.error(`Failed to open an MCP sign-in URL on ${parsed.origin}`, error);
    showMcpSignInUrl(parsed.toString(), "Mahoraga could not open your browser.");
  });
}

/** When the browser cannot be opened, the link is shown so the person can copy it. */
function showMcpSignInUrl(url: string, reason: string): void {
  const window = resolveDialogWindow();
  const options: MessageBoxOptions = {
    type: "warning",
    title: "Mahoraga",
    message: "Open this MCP sign-in link yourself",
    detail: `${reason} Check the link before you open it:\n\n${url}`,
    buttons: ["Copy link", "Close"],
    defaultId: 0,
    cancelId: 1,
  };
  (window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options))
    .then(({ response }) => {
      if (response === 0) clipboard.writeText(url);
    })
    .catch((error: unknown) => {
      console.error("Failed to show the MCP sign-in link", error);
    });
}

async function openExternalLink(url: string): Promise<void> {
  const parsed = parseExternalWebUrl(url);
  if (!parsed) {
    throw new Error(`Refusing to open unsupported URL: ${url}`);
  }
  await shell.openExternal(parsed.toString());
}

function readClipboardImageAttachment(): ClipboardImageRead {
  const image = clipboard.readImage();
  if (image.isEmpty()) {
    return { ok: false };
  }

  const size = image.getSize();
  try {
    assertComposerImagePixels(size.width, size.height);
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  const png = image.toPNG();
  if (png.length === 0) {
    return { ok: false };
  }
  try {
    assertComposerImageBytes(png.length);
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  return {
    ok: true,
    attachment: {
      id: randomUUID(),
      kind: "image",
      name: "pasted-image.png",
      mimeType: "image/png",
      data: png.toString("base64"),
    },
  };
}

function dispatchCloseFocusedSurface(window: BrowserWindow, event: Electron.Event): void {
  event.preventDefault();
  const webContentsId = window.webContents.id;
  surfaceCloseShortcutIds.add(webContentsId);
  setImmediate(() => {
    surfaceCloseShortcutIds.delete(webContentsId);
  });
  window.webContents.send(desktopIpc.appCommand, desktopCommands.closeFocusedSurface);
}

// The native window colour matches the renderer's theme, so load, reload and
// resize never flash another theme's colour.
function currentWindowBackground(): string {
  return windowBackgroundFor(
    store?.snapshot().themePresetId ?? "default",
    themeManager.getResolvedTheme(),
  );
}

// Windows created transparent keep their glass until the next launch.
const opaqueAppWindows = new Set<BrowserWindow>();

function refreshWindowBackgrounds(): void {
  if (!store) return;
  const color = currentWindowBackground();
  for (const window of opaqueAppWindows) {
    if (!window.isDestroyed()) window.setBackgroundColor(color);
  }
}

function createWindow(takesFocus = true): BrowserWindow {
  const backgroundTestMode = windowTestMode === "background";
  const enableTransparency = store ? store.snapshot().enableTransparency : false;
  const window = new BrowserWindow({
    width: 1480,
    height: 980,
    minWidth: 560,
    minHeight: 600,
    transparent: enableTransparency,
    vibrancy: process.platform === "darwin" && enableTransparency ? "under-window" : undefined,
    ...windowChromeOptions(process.platform),
    backgroundColor: enableTransparency ? "#00000000" : currentWindowBackground(),
    show: false,
    acceptFirstMouse: true,
    icon: appIcon,
    webPreferences: {
      preload: path.join(__dirname, "..", "preload", "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Keep hidden test windows responsive so Playwright exercises the same UI flows.
      backgroundThrottling: !backgroundTestMode,
      additionalArguments: [
        ...windowChromeArguments(process.platform),
        ...(usesBuiltInScreenDriver(process.env) ? [builtInScreenArgument] : []),
      ],
    },
  });

  window.webContents.setWindowOpenHandler(({ url }) => {
    if (!isInAppNavigationUrl(url)) {
      openExternalWebUrl(url);
    }
    return { action: "deny" };
  });
  window.webContents.on("will-frame-navigate", (event) => {
    if (event.isMainFrame) return;
    try {
      const url = new URL(event.url);
      if (
        url.protocol !== `${DESKTOP_EXTENSION_SCHEME}:` ||
        url.pathname !== "/" ||
        url.search ||
        url.hash
      )
        throw new Error("Unexpected frame navigation");
      if (!extensionViewOwner) throw new Error("Extension host unavailable");
      extensionViewOwner.getConnectionContext(url.hostname, window.webContents.id);
    } catch {
      event.preventDefault();
    }
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (isInAppNavigationUrl(url)) {
      return;
    }
    event.preventDefault();
    openExternalWebUrl(url);
  });

  // A page can refuse to go, and nobody is asked about it. That would take the whole quit back.
  window.webContents.on("will-prevent-unload", (event) => {
    if (quitFlush === "done") event.preventDefault();
  });
  window.on("close", (event) => {
    // First, so that nothing below can hold a window once the app may end.
    if (quitFlush === "done") return;
    if (surfaceCloseShortcutIds.has(window.webContents.id)) {
      event.preventDefault();
      surfaceCloseShortcutIds.delete(window.webContents.id);
      return;
    }
    // Quit flushes every window's draft and then the store before it closes any window. A
    // close during that flush would drop this window's draft, and closing the last window
    // would re-enter quit and skip the store flush, so quit closes it once the flush ends.
    if (quitFlush === "flushing") {
      event.preventDefault();
      return;
    }
    if (windowsClosingAfterDraftFlush.delete(window)) return;
    // Otherwise hold this close until the renderer sends its debounced draft, since closing
    // the window would discard it.
    event.preventDefault();
    void composerDraftFlusher
      .flush([window])
      .finally(() => {
        if (window.isDestroyed()) return;
        windowsClosingAfterDraftFlush.add(window);
        window.close();
      })
      .catch((error: unknown) => {
        console.error("[main] Closing the window after its draft flush failed", error);
      });
  });
  window.once("ready-to-show", () => {
    if (backgroundTestMode) return;
    if (takesFocus) window.show();
    else window.showInactive();
  });
  window.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") {
      return;
    }

    // Side panel tab chords act from the terminal and extension views too. The
    // key is not consumed: that would also swallow the modifier's keyup, leaving
    // the tab hints up, and on Windows and Linux it would let the Alt release
    // open the hidden menu bar. The page takes no default action for these keys,
    // and the renderer's own handling of the same keydown is idempotent.
    const sidePanelTabCommand = getSidePanelTabCommand(process.platform, input);
    if (sidePanelTabCommand) {
      if (!input.isAutoRepeat) window.webContents.send(desktopIpc.appCommand, sidePanelTabCommand);
      return;
    }

    const lowerKey = input.key.toLowerCase();
    const platformModifier = platformShortcutModifier(process.platform, input);
    const command = getDesktopCommandFromShortcut({
      modifier: platformModifier,
      alt: input.alt,
      shift: input.shift,
      key: input.key,
      code: input.code,
    });
    const page = windowOwner.pageOf(window.webContents);
    const terminalFocused = page !== undefined && terminalFocusedPages.has(page);
    const closeFocusedSurface =
      isCloseFocusedSurfaceShortcut({
        meta: input.meta,
        control: input.control,
        alt: input.alt,
        shift: input.shift,
        key: input.key,
        code: input.code,
        platform: process.platform,
      }) &&
      (terminalFocused || (page !== undefined && sidePanelFocusedPages.has(page)));
    if (terminalFocused) {
      // Control chords belong to the shell, so only macOS Command chords open
      // a palette or act on the thread from the terminal. New Tab stays with the
      // terminal, which opens another shell.
      if (
        process.platform === "darwin" &&
        isSinglePressCommand(command) &&
        command !== desktopCommands.newSidePanelTab
      ) {
        event.preventDefault();
        if (!input.isAutoRepeat) window.webContents.send(desktopIpc.appCommand, command);
      } else if (command === desktopCommands.toggleSidePanel) {
        event.preventDefault();
        window.webContents.send(desktopIpc.appCommand, command);
      } else if (closeFocusedSurface) {
        dispatchCloseFocusedSurface(window, event);
      }
      return;
    }
    if (closeFocusedSurface) {
      dispatchCloseFocusedSurface(window, event);
      return;
    }
    if (platformModifier && input.shift && lowerKey === "n") {
      event.preventDefault();
      createAppWindow(windowOwner.viewForWindow(window));
      return;
    }

    if (platformModifier && !input.shift && lowerKey === "o") {
      event.preventDefault();
      void pickWorkspaceViaDialog(window).catch((error: unknown) => {
        console.error("[main] pickWorkspaceViaDialog failed", error);
      });
      return;
    }

    if (platformModifier && !input.shift && lowerKey === "v") {
      const clipboardImage = readClipboardImageAttachment();
      if (clipboardImage.ok || clipboardImage.message) {
        event.preventDefault();
        window.webContents.send(desktopIpc.clipboardImagePasted, clipboardImage);
        return;
      }
    }

    if (command) {
      event.preventDefault();
      // Holding a palette chord would open and close it at the repeat rate.
      if (isSinglePressCommand(command) && input.isAutoRepeat) {
        return;
      }
      window.webContents.send(desktopIpc.appCommand, command);
    }
  });

  if (isDev) {
    void window.loadURL(process.env.ELECTRON_RENDERER_URL as string).catch((error: unknown) => {
      console.error("[main] loadURL failed", error);
    });
    if (process.env.PI_APP_OPEN_DEVTOOLS !== "0") {
      window.webContents.openDevTools({ mode: "detach" });
    }
  } else {
    void window.loadURL(appRendererUrl()).catch((error: unknown) => {
      console.error("[main] loadURL failed", error);
    });
  }

  if (!enableTransparency) {
    opaqueAppWindows.add(window);
    window.once("closed", () => opaqueAppWindows.delete(window));
  }

  return window;
}

function createAppWindow(sourceView?: DesktopAppViewState, takesFocus = true): BrowserWindow {
  const window = createWindow(takesFocus);
  const webContentsId = window.webContents.id;
  const page = reopenCrashedPage(window, {
    url: appRendererUrl(),
    isLeaving: () => quitFlush !== "idle",
  });
  windowOwner.add(window, page, sourceView);
  themeManager.trackWindow(window);

  window.once("closed", () => {
    windowOwner.remove(window);
    surfaceCloseShortcutIds.delete(webContentsId);
    terminalService?.disposeWebContents(webContentsId);
    if (windowOwner.size() === 0) {
      terminalService?.dispose();
      terminalService = undefined;
    }
  });

  return window;
}

/** Background tests keep every window off the screen, and there each counts as being on it. */
function isOnScreen(window: BrowserWindow): boolean {
  return !window.isMinimized() && (windowTestMode === "background" || window.isVisible());
}

function bringForward(window: BrowserWindow): void {
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function resolveAppTestMode(value: string | undefined): "foreground" | "background" | undefined {
  return value === "foreground" || value === "background" ? value : undefined;
}

function resolveDialogWindow(parentWindow?: BrowserWindow | null): BrowserWindow | undefined {
  return windowOwner.resolveDialogWindow(parentWindow);
}

async function stateForWindow(window?: BrowserWindow | null): Promise<DesktopAppState> {
  return windowOwner.stateForWindow(window);
}

function runWindowScopedForWindow(
  window: BrowserWindow | null | undefined,
  action: () => Promise<DesktopAppState>,
  options: { readonly forceActiveWindow?: boolean } = {},
): Promise<DesktopAppState> {
  return windowOwner.runStateAction(window, action, options);
}

async function pickWorkspacePathViaDialog(
  parentWindow?: BrowserWindow | null,
): Promise<string | undefined> {
  const window = resolveDialogWindow(parentWindow);
  const result = window
    ? await dialog.showOpenDialog(window, {
        properties: ["openDirectory", "createDirectory"],
        title: "Open workspace folder",
      })
    : await dialog.showOpenDialog({
        properties: ["openDirectory", "createDirectory"],
        title: "Open workspace folder",
      });
  if (result.canceled || result.filePaths.length === 0) {
    return undefined;
  }
  return result.filePaths[0] as string;
}

async function addPickedWorkspace(
  window: BrowserWindow | null | undefined,
  workspacePath: string,
): Promise<DesktopAppState> {
  const nextState = await store.addWorkspace(workspacePath);
  if (!nextState.selectedWorkspaceId) {
    return nextState;
  }
  const newThreadState =
    nextState.activeView === "new-thread" ? nextState : await store.setActiveView("new-thread");
  // For the page that is there now, since the person chose the folder for this window.
  if (window && !window.isDestroyed()) {
    windowOwner
      .pageOf(window.webContents)
      ?.send(desktopIpc.workspacePicked, nextState.selectedWorkspaceId);
  }
  return newThreadState;
}

async function pickWorkspaceViaDialog(
  parentWindow?: BrowserWindow | null,
): Promise<DesktopAppState> {
  const window = resolveDialogWindow(parentWindow);
  const workspacePath = await pickWorkspacePathViaDialog(window);
  if (!workspacePath) {
    return stateForWindow(window);
  }
  return runWindowScopedForWindow(window, () => addPickedWorkspace(window, workspacePath));
}

async function runManualUpdateCheck(): Promise<void> {
  // The answer takes a while, so it is shown on a window that is there then.
  const showDialog = (options: MessageBoxOptions) => {
    const window = resolveDialogWindow();
    return window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options);
  };

  try {
    const result = await checkForUpdate();

    if (result.status === "update-available") {
      // The manual menu path always confirms with a dialog — a notification may
      // be silently suppressed if the OS permission is denied.
      const choice = await showDialog({
        type: "info",
        title: app.name,
        message: `Version ${result.latestVersion} is available.`,
        detail: `You have ${result.currentVersion}.`,
        buttons: ["Download", "Later"],
        defaultId: 0,
        cancelId: 1,
      });
      if (choice.response === 0) {
        await openReleasesPage(result.releaseUrl);
      }
      return;
    }

    if (result.status === "up-to-date") {
      await showDialog({
        type: "info",
        title: app.name,
        message: `You're up to date on version ${result.currentVersion}.`,
        buttons: ["OK"],
      });
      return;
    }

    await showDialog({
      type: "warning",
      title: app.name,
      message: "Could not check for updates right now.",
      detail: result.message,
      buttons: ["OK"],
    });
  } catch (error) {
    console.error("[main] manual update check failed:", error);
    await showDialog({
      type: "warning",
      title: app.name,
      message: "Could not check for updates right now.",
      detail: error instanceof Error ? error.message : String(error),
      buttons: ["OK"],
    }).catch(() => undefined);
  }
}

function installApplicationMenu(): void {
  if (process.platform !== "darwin") {
    return;
  }

  const template: MenuItemConstructorOptions[] = [
    {
      label: app.name,
      submenu: [
        { role: "about" },
        { type: "separator" },
        {
          id: CHECK_FOR_UPDATES_MENU_ITEM_ID,
          label: "Check for Updates…",
          visible: UPDATE_CHECKS_ENABLED,
          click: () => {
            void runManualUpdateCheck().catch((error: unknown) => {
              console.error("[main] runManualUpdateCheck failed", error);
            });
          },
        },
        { type: "separator", visible: UPDATE_CHECKS_ENABLED },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: "File",
      submenu: [
        {
          label: "New Thread",
          accelerator: "CommandOrControl+N",
          click: () => {
            const window = BrowserWindow.getFocusedWindow() ?? mainWindow;
            window?.webContents.send(desktopIpc.appCommand, desktopCommands.openNewThread);
          },
        },
        {
          id: NEW_WINDOW_MENU_ITEM_ID,
          label: "New Window",
          accelerator: "CommandOrControl+Shift+N",
          click: () => {
            createAppWindow(windowOwner.foregroundView());
          },
        },
        { type: "separator" },
        {
          id: OPEN_FOLDER_MENU_ITEM_ID,
          label: "Open Folder…",
          accelerator: "Command+O",
          click: () => {
            void pickWorkspaceViaDialog(mainWindow).catch((error: unknown) => {
              console.error("[main] pickWorkspaceViaDialog failed", error);
            });
          },
        },
        { type: "separator" },
        { role: "close" },
      ],
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        // Cmd+R toggles Review and Shift+Cmd+R renames the thread, so neither
        // reload has a shortcut.
        {
          label: "Reload",
          click: () => BrowserWindow.getFocusedWindow()?.webContents.reload(),
        },
        {
          label: "Force Reload",
          click: () => BrowserWindow.getFocusedWindow()?.webContents.reloadIgnoringCache(),
        },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    { role: "windowMenu" },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// Ensure npm (and other Homebrew/npm-global binaries) are available even when
// pi-gui is launched via Finder/Dock (which hands the process a minimal PATH).
// POSIX-only; on Windows the PATH is left untouched (see augmentPosixPath).
// Tests that need an exact PATH (no gh, say, on a Mac runner whose Homebrew has one) opt out.
const augmentedPath = augmentPosixPath();
if (augmentedPath.changed && !(appTestMode && process.env.PI_APP_TEST_EXACT_PATH === "1")) {
  process.env.PATH = augmentedPath.path;
}

/** The commit this build came from, put in by electron.vite.config.mjs. */
declare const __MAHORAGA_BUILD__: string;

function describeError(error: unknown): string {
  try {
    return error instanceof Error ? String(error.stack ?? error.message) : String(error);
  } catch {
    return "The thrown value could not be read";
  }
}

app.setName("Mahoraga");

const configuredUserDataDir = process.env.PI_APP_USER_DATA_DIR?.trim() || app.getPath("userData");
app.setPath("userData", configuredUserDataDir);
// A run with its own data folder, as every test has, keeps its log there too.
const logFolder = process.env.PI_APP_USER_DATA_DIR?.trim()
  ? path.join(configuredUserDataDir, "logs")
  : app.getPath("logs");

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  // app.quit() before ready can leave a windowless macOS process alive.
  // Duplicate instances have no store or windows, so exit immediately. The lock is also refused
  // when its file could not be made, and then no other copy shows a window.
  const problem = findStartProblem(configuredUserDataDir);
  if (problem) dialog.showErrorBox(problem.title, problem.content);
  app.exit(0);
}

const { file: logFile, write: writeLog } = openRunLog({ dir: logFolder });
const quitSteps = createQuitSteps(writeLog);

function logMainError(error: unknown, origin: string): void {
  try {
    const description = describeError(error);
    writeLog("app.error", { from: "main", origin, error: description });
    // The test harness reports uncaught errors during shutdown even when quitting succeeds.
    if (origin === "uncaughtException") {
      const what = endQuitSoon ? "uncaught error while quitting" : "uncaught exception";
      console.error("[main]", what, redact(description));
    } else if (origin === "promise") {
      console.error("[main] unhandled rejection", redact(description));
    }
  } catch {
    // The log's own fallback to stderr can fail too. Do not report that through itself.
  }
}

async function saveDraftsAfterError(): Promise<void> {
  if (!store) return;
  const saved = await composerDraftFlusher.flush(windowOwner.allWindows());
  if (!saved) logMainError("A window did not confirm its draft", "drafts");
  await store.persistUiState();
}

async function offerToClose(): Promise<void> {
  const window = windowOwner.foreground();
  if (!window?.isVisible()) return;
  const { response } = await dialog.showMessageBox(window, {
    type: "error",
    message: "Mahoraga ran into a problem and may need to close.",
    buttons: ["Close Mahoraga", "Keep it open"],
    defaultId: 1,
    cancelId: 1,
  });
  if (response === 0 && !endQuitSoon) app.quit();
}

// A monitor alone leaves Electron's blocking error box in charge. An extension's timer
// can throw on every launch, so leave a way to get to Settings and turn it off.
let handledException = false;
process.on("uncaughtException", (error, origin) => {
  logMainError(error, origin);
  if (endQuitSoon || handledException) return;
  handledException = true;
  if (!app.isReady()) {
    try {
      if (appTestMode !== "background") {
        dialog.showErrorBox(
          "Mahoraga",
          "Mahoraga could not start, so please try opening it again.",
        );
      }
    } finally {
      app.exit(1);
    }
    return;
  }

  // Neither a failed sheet nor a missing answer may delay the draft save.
  void saveDraftsAfterError().catch((failure: unknown) => logMainError(failure, "drafts"));
  void offerToClose().catch((failure: unknown) => logMainError(failure, "notice"));
});

process.on("unhandledRejection", (reason) => logMainError(reason, "promise"));
for (const origin of ["stdout", "stderr"] as const) {
  process[origin].on("error", (error) => logMainError(error, origin));
}

app.on("web-contents-created", (_event, contents) => {
  contents.on("console-message", ({ level, message }) => {
    if (level === "error" && message.startsWith("Uncaught")) {
      writeLog("app.error", { from: "window", error: message });
    }
  });
  contents.on("render-process-gone", (_gone, { reason, exitCode }) => {
    writeLog("window.gone", { reason, exitCode });
  });
});

app.on("second-instance", () => {
  const window = windowOwner.foreground();
  if (window) bringForward(window);
});

app
  .whenReady()
  .then(async () => {
    if (!hasSingleInstanceLock) {
      return;
    }

    // On macOS, packaged builds already render the dock icon from `icon.icns`
    // in the app bundle. In dev we override the generic Electron dock icon with
    // the real PNG so the running app looks right end-to-end.
    if (process.platform === "darwin" && !app.isPackaged) {
      app.dock?.setIcon(appIcon);
    }

    let generateThreadTitleOverride:
      | ((
          workspace: WorkspaceRef,
          options: GenerateThreadTitleOptions,
        ) => Promise<string | null | undefined>)
      | undefined;
    let deferredThreadTitle:
      | {
          resolve: (title: string | null) => void;
          reject: (error: Error) => void;
        }
      | undefined;
    const orchestrationRuntimeBridge = createStoreBackedOrchestrationRuntimeBridge();
    const scheduledTaskRuntimeBridge = createStoreBackedScheduledTaskRuntimeBridge();
    const checkpoints = new TurnCheckpointStore(configuredUserDataDir);
    const extensionViews: DesktopExtensionViewOwner = new DesktopExtensionViewOwner({
      frameDocument: extensionFrameDocument,
      hostAssets: {
        "frame-bridge.js": {
          body: await readFile(
            createRequire(__filename).resolve("@pi-gui/extension-ui/frame-bridge"),
            "utf8",
          ),
          contentType: "text/javascript; charset=utf-8",
        },
      },
      onHostAction: (context) =>
        performExtensionViewHostAction(
          {
            store,
            windows: windowOwner,
            views: extensionViews,
            openExternal: openExternalLink,
            saveComposerDraft: async (window) => void (await composerDraftFlusher.flush([window])),
          },
          context,
        ),
      onDiagnostic: (target, source, message) =>
        console.error("[extension-view]", target.sessionId, source, message),
    });
    extensionViewOwner = extensionViews;
    protocol.handle(DESKTOP_EXTENSION_SCHEME, (request) =>
      extensionViews.assetResponse(request.url),
    );
    const screenCompanion = createFreefallCompanion({
      env: process.env,
      automated: appTestMode !== undefined,
    });
    freefallCompanion = screenCompanion;
    const activity = createActivityLog(writeLog, (sessionRef) => store.sessionFilePath(sessionRef));
    screenCompanion.subscribe(activity.screen);
    const pushToWindows = (channel: string, value: unknown) => {
      for (const window of BrowserWindow.getAllWindows())
        windowOwner?.pageOf(window.webContents)?.send(channel, value);
    };
    const stoppedScreen = new StoppedScreen(screenCompanion, (callId) =>
      pushToWindows(desktopIpc.stoppedScreenStepChanged, callId),
    );
    const usesBuiltInScreen = usesBuiltInScreenDriver(process.env);
    const lostScreen = usesBuiltInScreen
      ? { current: () => null }
      : createLostScreen(screenCompanion, (lost) =>
          pushToWindows(desktopIpc.lostScreenChanged, lost),
        );
    if (!usesBuiltInScreen) screenCompanion.start();
    const debugged = isRemotelyControlled;
    const helperPath = builtInScreenHelperPath({
      packaged: app.isPackaged,
      automated: isAutomatedRun(process.env, debugged),
      resourcesPath: process.resourcesPath,
      env: process.env,
    });
    const builtInPermissions = builtInPermissionsFor({
      env: process.env,
      debugged,
      helper: createHelperPermissions({
        helperPath,
        openExternal: (url) => shell.openExternal(url),
        onProblem: (message) => writeLog("screen-driver.permissions", { problem: message }),
      }),
    });
    const builtInScreen = usesBuiltInScreen
      ? createBuiltInScreenDriver({
          helperPath,
          macOS: process.getSystemVersion(),
          permissions: builtInPermissions,
        })
      : undefined;
    builtInScreenDriver = builtInScreen;
    builtInScreen?.subscribe((state) => writeLog("screen-driver.state", { status: state.status }));
    builtInScreen?.start();
    const screenBar = createScreenBar({
      windowsShowing: (sessionRef) => windowOwner.windowsShowing(sessionRef),
      isVisible: isOnScreen,
      workAreaOf: (bounds = windowOwner.active()?.getBounds()) =>
        (bounds ? screen.getDisplayMatching(bounds) : screen.getPrimaryDisplay()).workArea,
      openOwn: (bounds) =>
        openScreenBarWindow(bounds, {
          appUrl: appRendererUrl(),
          hidden: windowTestMode === "background",
        }),
      openFull: ({ workspaceId, sessionId }) =>
        createAppWindow(
          {
            selectedWorkspaceId: workspaceId,
            selectedSessionId: sessionId,
            activeView: "threads",
          },
          false,
        ),
      openThread: async (sessionRef) => notificationManager?.openSession(sessionRef),
      stopThread: (sessionRef, runId) => store.cancelCurrentRun(sessionRef, runId),
      tellThread: (sessionRef, message) => store.tellThread(sessionRef, message),
      log: (error) => writeLog("app.error", { from: "screen-bar", error }),
    });
    app.once("before-quit", screenBar.end);
    app.on("web-contents-created", (_event, contents) =>
      onPageEnded(contents, screenBar.pageEnded),
    );
    const scheduledAnswerMs = scheduledAnswerLimitMs(process.env, appTestMode !== undefined);
    const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
    const driverOptions: NonNullable<
      ConstructorParameters<typeof DesktopAppStore>[0]["driverOptions"]
    > = {
      onTurnCaptureBoundary: (boundary, signal) => checkpoints.recordBoundary(boundary, signal),
      // The store bounds each capture from when it starts; this only stops a stuck boundary,
      // including one waiting behind another run's capture in the same checkout.
      turnCaptureTimeoutMs: TURN_CAPTURE_BACKSTOP_MS,
      desktopExtensions: {
        onChanged: (runtime) => extensionViews.replaceRuntime(runtime),
        onInvalidated: ({ target, generation }) =>
          extensionViews.invalidateRuntime(target, generation),
      },
      openUrl: openMcpSignInUrl,
      agentName: app.getName(),
      builtinExtensions: [
        {
          name: PERMISSION_LEVELS_EXTENSION,
          displayName: "Permission levels",
          description: "Asks before the agent does more than the current level allows",
          factory: createMahoragaExtension({
            stopped: stoppedScreen,
            settings: () => ({
              ...DEFAULT_MAHORAGA_SETTINGS,
              defaultLevel: store.permissionLevel(),
            }),
            ownFolders: { app: configuredUserDataDir, agent: path.resolve(getAgentDir()) },
            screen: screenCompanion,
            lastCheck: (_event, tool) => missedAnswerRefusal(screenCompanion, tool),
            answerLimitMs: (sessionId) =>
              store.scheduledTaskBehind(sessionId) === undefined ? undefined : scheduledAnswerMs,
            screenModel: { choice: () => store.screenModel(), start: startSideSession },
            screenHelper: helperPath,
          }),
        },
        builtInScreen
          ? {
              name: "mahoraga-screen",
              displayName: "Screen control",
              description: "Gives the agent the screen tools of the driver inside Mahoraga",
              factory: createBuiltInScreenExtension(builtInScreen, () => store.permissionLevel()),
            }
          : {
              name: "mahoraga-screen",
              displayName: "Screen control",
              description:
                "Gives the agent Freefall's screen tools while Freefall is open and allowed",
              factory: createFreefallExtension(screenCompanion, () => store.permissionLevel()),
            },
        {
          name: "pi-gui-thread-orchestration",
          displayName: "Thread orchestration",
          description: "Lets the agent start, read and message other Mahoraga threads",
          factory: createOrchestrationRuntimeExtension(orchestrationRuntimeBridge),
        },
        {
          name: "pi-gui-scheduled-tasks",
          displayName: "Scheduled tasks",
          description: "Lets the agent create and update local Mahoraga scheduled tasks",
          factory: createScheduledTaskRuntimeExtension(scheduledTaskRuntimeBridge, (ctx) => {
            try {
              return sessionRefFromExtensionContext(ctx).workspaceId;
            } catch {
              return undefined;
            }
          }),
        },
      ],
    };
    store = new DesktopAppStore({
      powerMonitor,
      userDataDir: configuredUserDataDir,
      initialWorkspacePaths: resolveInitialWorkspacePaths(),
      permissionLevelOverride: permissionLevelFromEnv(process.env),
      getWindow: () => windowOwner?.viewed() ?? null,
      isSessionShown: (sessionRef) =>
        windowOwner
          ?.windowsShowing(sessionRef)
          .some((window) => isOnScreen(window) && windowOwner.readyPageOf(window)) ?? false,
      hasOtherWindows: () => (windowOwner?.allWindows().length ?? 0) > 1,
      activity: {
        questionAnswered: activity.questionAnswered,
        sessionEvent: (event) => {
          activity.sessionEvent(event);
          screenBar.sessionEvent(event);
        },
      },
      driverOptions,
      generateThreadTitleOverride: async (workspace, options) =>
        generateThreadTitleOverride?.(workspace, options),
    });
    protocol.handle(TOOL_IMAGE_SCHEME, (request) => store.transcriptImageResponse(request.url));
    windowOwner = new WindowOwner(store, {
      isOnScreen,
      onActiveWindowChanged: (window) => {
        mainWindow = window;
        notificationManager?.trackWindow(window);
        notificationPermissionService?.trackWindow(window);
      },
      onViewChanged: screenBar.windowsChanged,
    });
    writeLog("app.started", {
      version: app.getVersion(),
      build: __MAHORAGA_BUILD__,
      packaged: app.isPackaged,
      system: `${process.platform} ${process.getSystemVersion()}`,
    });
    await store.initialize();
    const logSettings = (state: DesktopAppState) => {
      const workspaceId = state.selectedWorkspaceId || state.workspaces[0]?.id;
      const { defaultProvider, defaultModelId } =
        (workspaceId && state.runtimeByWorkspace[workspaceId]?.settings) || {};
      activity.settings({
        level: store.permissionLevel(),
        defaultModel: defaultModelId && `${defaultProvider ?? "?"}:${defaultModelId}`,
        screenModel:
          state.screenModel && `${state.screenModel.provider}:${state.screenModel.modelId}`,
      });
    };
    logSettings(store.snapshot());
    store.subscribe(logSettings);
    store.subscribe(screenBar.stateChanged);
    themeManager.setMode(store.snapshot().themeMode);
    integratedTerminalShell = (await store.getState()).integratedTerminalShell;
    nativeTheme.on("updated", refreshWindowBackgrounds);
    let windowBackgroundPresetId = store.snapshot().themePresetId;
    stopPruningTerminals = store.subscribe((state) => {
      integratedTerminalShell = state.integratedTerminalShell;
      if (state.themePresetId !== windowBackgroundPresetId) {
        windowBackgroundPresetId = state.themePresetId;
        refreshWindowBackgrounds();
      }
      const workspacePaths = state.workspaces.map((workspace) => workspace.path);
      const workspacePathSignature = workspacePaths.join("\0");
      if (workspacePathSignature !== retainedTerminalWorkspacePathSignature) {
        retainedTerminalWorkspacePathSignature = workspacePathSignature;
        terminalService?.retainWorkspacePaths(workspacePaths);
      }
    });
    installApplicationMenu();
    if (process.env.PI_APP_TEST_MODE) {
      Object.assign(globalThis, {
        __PI_APP_TEST_HOOKS: {
          builtInPermissions,
          emitSessionEvent: (event: SessionDriverEvent) => store.emitTestSessionEvent(event),
          handleWindowActivation: () => {
            if (mainWindow) {
              windowOwner.activate(mainWindow);
            }
          },
          promptForText: (message: string, placeholder?: string, allowEmpty?: boolean) =>
            promptForText(mainWindow, message, placeholder ?? "", allowEmpty ?? false),
          runOrchestrationRuntimeTool: (input: OrchestrationRuntimeToolTestInput) =>
            runOrchestrationRuntimeToolForTest(orchestrationRuntimeBridge, input),
          runScheduledTaskRuntimeTool: (input: ScheduledTaskRuntimeToolTestInput) =>
            runScheduledTaskRuntimeToolForTest(scheduledTaskRuntimeBridge, input),
          fireDueScheduledTasks: (nowIso?: string) =>
            store.fireDueScheduledTasks(nowIso ? new Date(nowIso) : undefined),
          setDeferredThreadTitleMode: () => {
            generateThreadTitleOverride = () =>
              new Promise<string | null>((resolve, reject) => {
                deferredThreadTitle = { resolve, reject };
              });
          },
          hasDeferredThreadTitle: () => Boolean(deferredThreadTitle),
          resolveDeferredThreadTitle: (title: string) => {
            if (!deferredThreadTitle) {
              throw new Error("Deferred thread-title request is unavailable");
            }
            const pending = deferredThreadTitle;
            deferredThreadTitle = undefined;
            pending.resolve(title);
          },
          rejectDeferredThreadTitle: () => {
            if (!deferredThreadTitle) {
              throw new Error("Deferred thread-title request is unavailable");
            }
            const pending = deferredThreadTitle;
            deferredThreadTitle = undefined;
            pending.reject(new Error("Deferred thread-title rejected by test"));
          },
        },
      });
    }
    notificationPermissionService = new NotificationPermissionService(() => mainWindow);
    notificationPermissionService.subscribe((status) => {
      for (const window of BrowserWindow.getAllWindows())
        windowOwner
          .pageOf(window.webContents)
          ?.send(desktopIpc.notificationPermissionStatusChanged, status);
    });
    notificationManager = new NotificationManager(
      store,
      () => windowOwner.viewed(),
      notificationPermissionService,
      async (sessionRef) => {
        // On a Mac a scheduled run can ask while every window is closed.
        const window = windowOwner.foreground() ?? createAppWindow();
        await runWindowScopedForWindow(window, () => store.selectSession(sessionRef), {
          forceActiveWindow: true,
        });
        // Also a window whose page is away, which the manager does not see. Background tests keep
        // every window off the screen.
        if (!window.isDestroyed() && windowTestMode !== "background") bringForward(window);
      },
    );
    stopNotifications = notificationManager.start();
    if (!isDev) {
      stopUpdateChecker = initUpdateChecker();
    }

    registerDesktopIpc({
      windows: windowOwner,
      owners: {
        state: store,
        workbench: store,
        extensionViews,
        review: new ReviewOwner({
          checkpoints,
          logGitProblem: (said) => writeLog("git.problem", { said }),
          userDataDir: app.getPath("userData"),
          resolveCheckoutPath: (checkoutId) => store.getWorkspacePath(checkoutId),
          validateTask: (target) =>
            store
              .snapshot()
              .workspaces.some(
                (workspace) =>
                  workspace.id === target.workspaceId &&
                  workspace.sessions.some((session) => session.id === target.sessionId),
              ),
        }),
        workspace: store,
        conversation: store,
        orchestration: store,
        scheduledTasks: store,
        settings: store,
        composerDraftFlush: composerDraftFlusher,
      },
      capabilities: {
        ping: () =>
          devReloadMarkersEnabled
            ? `pi desktop ready:${MAIN_DEV_RELOAD_MARKER}`
            : "pi desktop ready",
        theme: themeManager,
        editors: editorService,
        openExternal: openExternalLink,
        pickWorkspace: (window) => pickWorkspaceViaDialog(window),
        createLoginCallbacks: (window) => createRuntimeLoginCallbacks(window),
        probeCustomProviderModels,
        screenSetup: createScreenSetup({
          companion: screenCompanion,
          installer: freefallInstallerFor({
            env: process.env,
            automated: appTestMode !== undefined,
            fetch: (url, init) => net.fetch(url, init),
          }),
          // Automated runs start on the app itself unless they are about setup.
          offered: appTestMode === undefined || process.env.MAHORAGA_SETUP === "1",
          openUrl: (url) => shell.openExternal(url),
        }),
        builtInPermissions: builtInScreen
          ? permissionsForSetup(builtInScreen, builtInPermissions)
          : builtInPermissions,
        screenBar,
        stoppedScreen,
        lostScreen,
        activity,
        openLogFolder: async () => {
          const problem = await shell.openPath(logFolder);
          if (problem) throw new Error(problem);
        },
        notificationPermission: () => notificationPermissionService,
        terminal: getTerminalService,
        optionalTerminal: () => terminalService,
        setTerminalFocused: (page, focused) =>
          terminalFocusedPages[focused ? "add" : "delete"](page),
        setSidePanelFocused: (page, focused) =>
          sidePanelFocusedPages[focused ? "add" : "delete"](page),
        setTransparency: (enabled) => {
          if (process.platform !== "darwin") {
            return;
          }
          for (const window of windowOwner.allWindows()) {
            if (!window.isDestroyed()) {
              window.setVibrancy(enabled ? "under-window" : null);
            }
          }
        },
        pickComposerAttachments: async (window, existing = []) => {
          const parent = resolveDialogWindow(window);
          const result = parent
            ? await dialog.showOpenDialog(parent, {
                properties: ["openFile", "multiSelections"],
                title: "Attach files",
              })
            : await dialog.showOpenDialog({
                properties: ["openFile", "multiSelections"],
                title: "Attach files",
              });
          if (result.canceled || result.filePaths.length === 0) {
            return undefined;
          }
          return readComposerAttachmentsFromPaths(result.filePaths, existing);
        },
        readClipboardImage: readClipboardImageAttachment,
        validateComposerAttachments: (attachments) =>
          attachments.flatMap(validateComposerAttachmentPayload),
        listWorkspaceFiles,
        readWorkspaceFile,
        revealWorkspaceFile: async (workspacePath, filePath) => {
          const resolved = await resolveExistingWorkspacePath(workspacePath, filePath);
          shell.showItemInFolder(resolved);
        },
        getChangedFiles,
        getFileDiff,
        stageFile,
        relaunchApplication: requestApplicationRelaunch,
      },
    });

    createAppWindow();
    void notificationPermissionService.getCurrentStatus().catch((error: unknown) => {
      console.error("[main] getCurrentStatus failed", error);
    });

    app.on("activate", () => {
      if (windowOwner.size() === 0) {
        createAppWindow();
        if (notificationPermissionService) {
          void notificationPermissionService.getCurrentStatus().catch((error: unknown) => {
            console.error("[main] getCurrentStatus failed", error);
          });
        }
      }
    });
  })
  .catch((error: unknown) => {
    console.error("[main] Application startup failed", error);
    writeLog("app.error", { from: "main", origin: "startup", error: describeError(error) });
    app.exit(1);
  });

app.on("window-all-closed", () => {
  // macOS normally keeps the app alive after its final window closes. The
  // Electron harness closes windows to end each isolated run, so let explicit
  // test-mode launches quit instead of leaving their process behind forever.
  if (process.platform !== "darwin" || appTestMode !== undefined) {
    stopNotifications?.();
    stopNotifications = undefined;
    notificationManager = undefined;
    notificationPermissionService?.dispose();
    notificationPermissionService = undefined;
    stopUpdateChecker?.();
    stopUpdateChecker = undefined;
    stopPruningTerminals?.();
    stopPruningTerminals = undefined;
    terminalService?.dispose();
    terminalService = undefined;
    app.quit();
  }
});

/** From here on the app ends within a few seconds, whatever happens to it. */
function guardQuit(): (isSaved: boolean) => void {
  return startQuitGuard({
    savingSeconds: QUIT_SAVING_SECONDS,
    endingSeconds: QUIT_ENDING_SECONDS,
    logFile,
    stackFile: logFile.replace(/\.log$/, "-stands-still.log"),
    onError: (error) => writeLog("app.error", { from: "quit-guard", error: describeError(error) }),
  });
}

app.on("will-quit", () => {
  // What pages stored as their windows closed is else written only at the very end.
  session.defaultSession.flushStorageData();
  writeLog("app.quit");
});

// The last event, also when the app ends itself without having been told to quit.
app.on("quit", () => {
  endQuitSoon ??= guardQuit();
  // Without a store there was nothing to save yet.
  endQuitSoon(isEverythingSaved || !store);
});

app.on("before-quit", (event) => {
  endQuitSoon ??= guardQuit();
  // An error here would else end the app before anything is saved.
  quitSteps.attempt("helpers", () => {
    freefallCompanion?.stop();
    stopNotifications?.();
    stopNotifications = undefined;
    notificationManager = undefined;
    notificationPermissionService?.dispose();
    notificationPermissionService = undefined;
    stopUpdateChecker?.();
    stopUpdateChecker = undefined;
    stopPruningTerminals?.();
    stopPruningTerminals = undefined;
  });
  quitSteps.attempt("terminal", () => {
    terminalService?.dispose();
    terminalService = undefined;
  });
  if (quitFlush === "done" || !store) {
    return;
  }

  event.preventDefault();
  // A second quit request during the flush waits for the one already running.
  if (quitFlush === "flushing") return;
  quitFlush = "flushing";
  writeLog("app.quit-asked");
  void saveBeforeQuit(store)
    .finally(() => {
      quitFlush = "done";
      app.quit();
    })
    .catch((error: unknown) => {
      console.error("[main] Saving before the quit failed", error);
    });
});

/** The steps that save what a person would miss. The others only end what runs. */
const SAVING_STEPS = ["drafts", "messages", "runs", "state"];

/** Ends what runs and saves everything, within limits. A step that fails skips no other. */
async function saveBeforeQuit(quittingStore: DesktopAppStore): Promise<void> {
  const from = performance.now();
  const { step, within, notDone } = quitSteps;
  const shellsEnd = endShellsThatStay(QUIT_STOP_TIMEOUT_MS);
  const save = async () => {
    // Renderers send their debounced drafts first so the store flush below includes them.
    await step("drafts", async () => {
      const areSaved = await composerDraftFlusher.flush(windowOwner.allWindows());
      if (!areSaved) throw new Error("A window did not say that its draft is saved");
    });
    await step("messages", () => quittingStore.stopSending());
    await step("runs", () => quittingStore.stopRuns(), QUIT_STOP_TIMEOUT_MS);
    // Not before: a run that loses its screen driver goes on, and asks its model what to do.
    await step("screen-driver", () => builtInScreenDriver?.stop());
    await Promise.all([
      step("state", () => quittingStore.flushPersistence()),
      step("extensions", () => extensionViewOwner?.dispose()),
      step("shells", () => shellsEnd),
    ]);
  };
  // Never let a hung flush block quit forever — quit after a bounded wait.
  if (!(await within(QUIT_FLUSH_TIMEOUT_MS, save())))
    console.warn("pi-gui: persistence flush timed out during quit; quitting anyway.");
  await step("leases", () => quittingStore.releaseSessionLeases(), QUIT_LEASE_TIMEOUT_MS);
  const missing = notDone(SAVING_STEPS);
  isEverythingSaved = missing.length === 0;
  // Before the log, which can be on the disk that does not answer.
  endQuitSoon?.(isEverythingSaved);
  const ms = Math.round(performance.now() - from);
  if (isEverythingSaved) writeLog("app.quit-saved", { ms });
  else writeLog("app.quit-incomplete", { ms, step: missing.join(",") });
}

function resolveInitialWorkspacePaths(): readonly string[] {
  const raw = process.env.PI_APP_INITIAL_WORKSPACES;
  if (raw !== undefined) {
    return raw
      .split(path.delimiter)
      .map((entry) => entry.trim())
      .filter(Boolean);
  }

  return [];
}

async function readComposerAttachmentsFromPaths(
  filePaths: readonly string[],
  existing: readonly ComposerAttachment[] = [],
): Promise<ComposerAttachment[]> {
  const planned = filePaths.map((filePath) => ({
    filePath,
    mimeType: mimeTypeForPath(filePath),
  }));
  const imageSizes = await Promise.all(
    planned
      .filter((entry) => entry.mimeType.startsWith("image/"))
      .map(async (entry) => (await stat(entry.filePath)).size),
  );
  assertComposerImageFileSizes(imageSizes, existing);
  return Promise.all(planned.map((entry) => readComposerAttachment(entry.filePath)));
}

async function readComposerAttachment(filePath: string): Promise<ComposerAttachment> {
  const mimeType = mimeTypeForPath(filePath);
  if (mimeType.startsWith("image/")) {
    return readComposerImageAttachment(filePath, mimeType);
  }

  const stats = await stat(filePath);
  return {
    id: randomUUID(),
    kind: "file",
    name: path.basename(filePath),
    mimeType,
    fsPath: filePath,
    ...(typeof stats.size === "number" ? { sizeBytes: stats.size } : {}),
  };
}

async function readComposerImageAttachment(
  filePath: string,
  mimeType: string,
): Promise<ComposerImageAttachment> {
  const stats = await stat(filePath);
  assertComposerImageBytes(stats.size);
  const buffer = await readFile(filePath);
  assertComposerImageBytes(buffer.length);
  const image = nativeImage.createFromBuffer(buffer);
  if (!image.isEmpty()) {
    const size = image.getSize();
    assertComposerImagePixels(size.width, size.height);
  }
  return {
    id: randomUUID(),
    kind: "image",
    name: path.basename(filePath),
    mimeType,
    data: buffer.toString("base64"),
  };
}

function mimeTypeForPath(filePath: string): string {
  const extension = path.extname(filePath).slice(1).toLowerCase();
  const supported = SUPPORTED_IMAGE_TYPES.find((type) => type.extension === extension);
  if (supported) {
    return supported.mimeType;
  }
  return "application/octet-stream";
}

function validateComposerAttachmentPayload(attachment: ComposerAttachment): ComposerAttachment[] {
  if (attachment.kind === "image") {
    if (
      typeof attachment.data !== "string" ||
      typeof attachment.mimeType !== "string" ||
      !SUPPORTED_IMAGE_MIME_TYPES.has(attachment.mimeType)
    ) {
      return [];
    }
    return [
      {
        ...attachment,
        kind: "image",
      },
    ];
  }

  if (
    attachment.kind !== "file" ||
    typeof attachment.fsPath !== "string" ||
    typeof attachment.mimeType !== "string" ||
    typeof attachment.name !== "string"
  ) {
    return [];
  }

  const normalized: ComposerFileAttachment = {
    ...attachment,
    kind: "file",
    fsPath: attachment.fsPath.trim(),
    name: attachment.name.trim() || path.basename(attachment.fsPath),
  };
  if (!normalized.fsPath) {
    return [];
  }
  return [normalized];
}

function createRuntimeLoginCallbacks(window?: BrowserWindow | null): RuntimeLoginCallbacks {
  const signIn = new SignInWindow(
    () => resolveDialogWindow(window),
    windowTestMode !== "background",
  );
  return {
    signal: signIn.signal,
    onAuth: async ({ url, instructions, signal }) => {
      await signIn.wait({ instructions, signal });
      await shell.openExternal(url);
    },
    onManualCodeInput: (prompt) => signIn.askForPaste(prompt),
    onPrompt: ({ message, placeholder, allowEmpty }) =>
      promptForText(signIn.current() ?? window, message, placeholder, allowEmpty ?? false),
  };
}

// Electron does not implement window.prompt(), so provider-login text prompts
// are served by a small dedicated modal window instead.
async function promptForText(
  parentWindow: BrowserWindow | null | undefined,
  message: string,
  placeholder = "",
  allowEmpty = false,
): Promise<string> {
  const parent = resolveDialogWindow(parentWindow);
  if (!parent) {
    throw new Error("Main window is not available for login.");
  }
  parent.show();
  parent.focus();

  const modal = new BrowserWindow({
    parent,
    modal: true,
    show: false,
    width: 460,
    height: 220,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    autoHideMenuBar: process.platform !== "darwin",
    title: "Mahoraga",
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });

  try {
    await modal.loadURL(promptDataUrl(message, placeholder));
    modal.show();
    modal.focus();

    const result = await new Promise<string | null>((resolve) => {
      let settled = false;
      const finish = (value: string | null) => {
        if (!settled) {
          settled = true;
          resolve(value);
        }
      };
      // Closing the window (title-bar close) counts as a cancel.
      modal.once("closed", () => finish(null));
      // The page wires its own buttons on load and exposes the outcome as a
      // promise; awaiting it here avoids any handler-attachment race.
      modal.webContents
        .executeJavaScript("window.__piPromptResult", true)
        .then((value) => finish(typeof value === "string" ? value : null))
        .catch(() => finish(null));
    });

    if (result === null) {
      throw new Error("Login cancelled.");
    }
    const trimmedResult = result.trim();
    if (!allowEmpty && trimmedResult.length === 0) {
      throw new Error("Login cancelled.");
    }
    return trimmedResult;
  } finally {
    if (!modal.isDestroyed()) {
      modal.destroy();
    }
  }
}

function promptDataUrl(message: string, placeholder: string): string {
  const html = `<!doctype html><html><head><meta charset="utf-8" />
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 18px 20px; font: 13px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    background: #f4f5f7; color: #1b1d22; display: flex; flex-direction: column; gap: 14px; height: 100vh; }
  @media (prefers-color-scheme: dark) { body { background: #23262d; color: #e7e9ee; } input { background: #171a1f; color: #e7e9ee; border-color: #3a3f4a; } }
  .msg { line-height: 1.4; white-space: pre-wrap; }
  input { width: 100%; padding: 8px 10px; font-size: 13px; border: 1px solid #c3c8d0; border-radius: 6px;
    background: #fff; color: inherit; }
  input:focus { outline: 2px solid #4a8cff; outline-offset: 0; border-color: #4a8cff; }
  .row { margin-top: auto; display: flex; justify-content: flex-end; gap: 8px; }
  button { padding: 6px 16px; font-size: 13px; border-radius: 6px; border: 1px solid transparent; cursor: pointer; }
  #pi-prompt-cancel { background: transparent; border-color: #b7bdc7; color: inherit; }
  #pi-prompt-ok { background: #2f6ae0; color: #fff; }
</style></head>
<body>
  <div class="msg">${escapeHtml(message)}</div>
  <input id="pi-prompt-input" type="text" placeholder="${escapeHtml(placeholder)}" autofocus />
  <div class="row">
    <button id="pi-prompt-cancel" type="button">Cancel</button>
    <button id="pi-prompt-ok" type="button">OK</button>
  </div>
  <script>
    (function () {
      var resolveResult;
      window.__piPromptResult = new Promise(function (resolve) { resolveResult = resolve; });
      function wire() {
        var input = document.getElementById('pi-prompt-input');
        var ok = document.getElementById('pi-prompt-ok');
        var cancel = document.getElementById('pi-prompt-cancel');
        if (!input || !ok || !cancel) { resolveResult(null); return; }
        ok.addEventListener('click', function () { resolveResult(input.value); });
        cancel.addEventListener('click', function () { resolveResult(null); });
        input.addEventListener('keydown', function (event) {
          if (event.key === 'Enter') { event.preventDefault(); resolveResult(input.value); }
          else if (event.key === 'Escape') { event.preventDefault(); resolveResult(null); }
        });
        input.focus();
        document.body.dataset.piReady = '1';
      }
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', wire);
      } else {
        wire();
      }
    })();
  </script>
</body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function probeCustomProviderModels(
  input: CustomProviderProbeInput,
): Promise<CustomProviderProbeResult> {
  const baseUrl = input.baseUrl?.trim();
  if (!baseUrl || !isValidHttpBaseUrl(baseUrl)) {
    return { ok: false, error: "Base URL must start with http:// or https://" };
  }
  const target = `${baseUrl.replace(/\/+$/, "")}/models`;
  const apiKey = input.apiKey?.trim();
  try {
    const response = await net.fetch(target, {
      method: "GET",
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      return { ok: false, error: `${response.status} ${response.statusText} from ${target}` };
    }
    const payload = (await response.json()) as unknown;
    const data = (payload as { data?: unknown }).data;
    if (!Array.isArray(data)) {
      return { ok: false, error: `Response from ${target} is missing a "data" array` };
    }
    const models = data
      .map((entry) => {
        if (
          entry &&
          typeof entry === "object" &&
          typeof (entry as { id?: unknown }).id === "string"
        ) {
          return (entry as { id: string }).id;
        }
        return undefined;
      })
      .filter((id): id is string => Boolean(id && id.length > 0));
    return { ok: true, models };
  } catch (error) {
    return { ok: false, error: describeProbeError(error, target) };
  }
}

function describeProbeError(error: unknown, target: string): string {
  if (error instanceof Error && error.name === "TimeoutError") {
    return `Timed out after 5s contacting ${target}`;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
