import { BrowserWindow, ipcMain, shell, type IpcMainInvokeEvent } from "electron";
import path from "node:path";
import type { SessionRef } from "@pi-gui/session-driver";
import type {
  ComposerAttachment,
  DesktopAppState,
  WorkspaceSessionTarget,
} from "../../contracts/desktop-state";
import {
  ComposerAttachmentLimitError,
  type ClipboardImageRead,
} from "../../contracts/composer-attachments";
import {
  desktopIpc,
  type ChangedFilesResult,
  type CustomProviderProbeInput,
  type CustomProviderProbeResult,
  type ThreadSearchAnswer,
} from "../../contracts/ipc";
import type { DesktopAppStore } from "../application/app-store";
import type { ActivityLog } from "../application/activity-log";
import type { ScreenSetupCapability } from "../freefall/setup";
import { SCREEN_PERMISSIONS, SCREEN_SETUP_MODES } from "../../contracts/setup";
import {
  NOTHING_KNOWN,
  type BuiltInPermission,
  type BuiltInPermissionsSource,
} from "../../contracts/built-in-permissions";
import type { NotificationPermissionService } from "../platform/notification-permission";
import type { EditorService } from "../platform/editors/editor-service";
import type { TerminalService } from "../platform/terminal-service";
import type { ThemeManager } from "../platform/theme-manager";
import type { createLostScreen } from "../application/lost-screen";
import type { StoppedScreen } from "../mahoraga/stopped-screen";
import type { ScreenBar } from "../windows/screen-bar";
import type { AppPage } from "../windows/crashed-page";
import type { WindowOwner } from "../windows/window-owner";
import type { PendingComposerDraftFlusher } from "../windows/pending-draft-flush";
import { WaitingRequests } from "./waiting-requests";
import { WorkbenchRequests, type WorkbenchOwner } from "./workbench-requests";
import type { DesktopExtensionViewOwner } from "../extensions/extension-view-owner";
import { registerExtensionViewRequests } from "./extension-view-requests";
import { registerReviewRequests, type ReviewRequestsOwner } from "./review-requests";
import { mainFrameHandler } from "./main-frame-ipc";
import { assertComposerAttachmentPixels } from "./composer-attachment-pixels";
import {
  expectAppView,
  expectBoolean,
  expectComposerAttachments,
  expectCreateSessionInput,
  expectCreateWorktreeInput,
  expectCustomProviderConfig,
  expectCustomProviderProbeInput,
  expectForkThreadInput,
  expectHostUiResponse,
  expectMcpServerScope,
  expectModelSettingsScopeMode,
  expectNewMcpServerInput,
  expectNavigateSessionTreeOptions,
  expectNonEmptyString,
  expectNotificationPreferences,
  expectOptionalString,
  expectOptionalThinkingLevel,
  expectRemoveWorktreeInput,
  expectSendChildThreadFollowUpInput,
  expectSaveTaskWorkbenchTemplateInput,
  expectRunTarget,
  expectSessionTarget,
  expectRecord,
  expectSetChildSupervisionLoopInput,
  expectNewThreadDraft,
  expectStartThreadInput,
  expectCreateScheduledTaskInput,
  expectUpdateScheduledTaskInput,
  expectString,
  expectStringArray,
  expectSubmitOptions,
  expectTerminalSize,
  expectPermissionLevel,
  expectScreenModel,
  expectThemeMode,
  expectThemePresetId,
  expectThreadGrouping,
  expectThinkingLevel,
  expectWorkspaceFileListOptions,
  expectDraftTarget,
  expectExtensionActionRequest,
} from "./request-validation";
import { runExtensionAction, type AppOperationHost } from "../extensions/app-operations";

type StateOwner = Pick<
  DesktopAppStore,
  | "getStateForView"
  | "getSelectedTranscriptForView"
  | "setActiveView"
  | "setSidebarCollapsed"
  | "setThreadGrouping"
  | "setWorkspaceCollapsed"
  | "setThemeMode"
  | "setThemePresetId"
>;

type WorkspaceOwner = Pick<
  DesktopAppStore,
  | "addWorkspace"
  | "selectWorkspace"
  | "renameWorkspace"
  | "removeWorkspace"
  | "reorderWorkspaces"
  | "createWorktree"
  | "removeWorktree"
  | "syncCurrentWorkspace"
  | "getWorkspacePath"
  | "getWorkspaceRecords"
>;

type ConversationOwner = Pick<
  DesktopAppStore,
  | "reorderPinnedSessions"
  | "selectSession"
  | "renameSession"
  | "archiveSession"
  | "unarchiveSession"
  | "markSessionRead"
  | "setSessionPinned"
  | "createSession"
  | "startThread"
  | "newThreadDrafts"
  | "forkThread"
  | "cancelCurrentRun"
  | "addComposerAttachments"
  | "removeComposerAttachment"
  | "editQueuedComposerMessage"
  | "cancelQueuedComposerEdit"
  | "removeQueuedComposerMessage"
  | "steerQueuedComposerMessage"
  | "updateComposerDraft"
  | "submitComposer"
  | "composerSubmitNeedsSenderView"
  | "runExtensionCommand"
  | "reportExtensionActionFailure"
  | "getSessionTree"
  | "navigateSessionTree"
  | "respondToHostUiRequest"
  | "setSessionModel"
  | "resendWithModel"
  | "setSessionThinkingLevel"
  | "withError"
>;

type OrchestrationOwner = Pick<
  DesktopAppStore,
  "sendChildThreadFollowUp" | "setChildSupervisionLoop"
>;

type ScheduledTaskOwner = Pick<
  DesktopAppStore,
  | "createScheduledTask"
  | "updateScheduledTask"
  | "deleteScheduledTask"
  | "beginScheduledTaskInterview"
>;

type SettingsOwner = Pick<
  DesktopAppStore,
  | "refreshRuntime"
  | "setModelSettingsScopeMode"
  | "setDefaultModel"
  | "setDefaultThinkingLevel"
  | "loginProvider"
  | "logoutProvider"
  | "setProviderApiKey"
  | "connectProvider"
  | "useRecommendedModel"
  | "setEnableSkillCommands"
  | "listCustomProviders"
  | "setCustomProvider"
  | "deleteCustomProvider"
  | "setScopedModelPatterns"
  | "setSkillEnabled"
  | "setExtensionEnabled"
  | "listMcpServers"
  | "addMcpServer"
  | "removeMcpServer"
  | "setMcpServerEnabled"
  | "setCodemodeAlwaysOn"
  | "setNotificationPreferences"
  | "setIntegratedTerminalShell"
  | "setEnableTransparency"
  | "setPermissionLevel"
  | "setScreenModel"
  | "getSkillFilePath"
  | "getExtensionFilePath"
>;

export interface DesktopIpcOwners {
  readonly state: StateOwner;
  readonly workbench: WorkbenchOwner;
  readonly review: ReviewRequestsOwner;
  readonly extensionViews: DesktopExtensionViewOwner;
  readonly workspace: WorkspaceOwner;
  readonly conversation: ConversationOwner;
  readonly orchestration: OrchestrationOwner;
  readonly scheduledTasks: ScheduledTaskOwner;
  readonly settings: SettingsOwner;
  readonly composerDraftFlush: Pick<PendingComposerDraftFlusher, "acknowledge" | "flush">;
}

export interface DesktopIpcCapabilities {
  readonly ping: () => string;
  readonly theme: ThemeManager;
  readonly editors: EditorService;
  readonly openExternal: (url: string) => Promise<void>;
  readonly pickWorkspace: (window: BrowserWindow) => Promise<DesktopAppState>;
  readonly createLoginCallbacks: (
    window: BrowserWindow,
  ) => Parameters<DesktopAppStore["loginProvider"]>[2];
  readonly probeCustomProviderModels: (
    input: CustomProviderProbeInput,
  ) => Promise<CustomProviderProbeResult>;
  readonly screenSetup: ScreenSetupCapability;
  readonly builtInPermissions: BuiltInPermissionsSource;
  readonly stoppedScreen: Pick<StoppedScreen, "callId" | "reopen">;
  readonly lostScreen: ReturnType<typeof createLostScreen>;
  readonly screenBar: Pick<ScreenBar, "leave" | "stateFor" | "stop" | "stopShown">;
  readonly activity: Pick<ActivityLog, "connecting" | "choosingModel">;
  readonly openLogFolder: () => Promise<void>;
  readonly notificationPermission: () => NotificationPermissionService | undefined;
  readonly terminal: () => TerminalService;
  readonly optionalTerminal: () => TerminalService | undefined;
  readonly setTerminalFocused: (page: AppPage, focused: boolean) => void;
  readonly setSidePanelFocused: (page: AppPage, focused: boolean) => void;
  readonly setTransparency: (enabled: boolean) => void;
  readonly pickComposerAttachments: (
    window: BrowserWindow,
    existing?: readonly ComposerAttachment[],
  ) => Promise<readonly ComposerAttachment[] | undefined>;
  readonly readClipboardImage: () => ClipboardImageRead;
  readonly validateComposerAttachments: (
    attachments: readonly ComposerAttachment[],
  ) => readonly ComposerAttachment[];
  readonly searchThreads: (words: string) => Promise<ThreadSearchAnswer>;
  readonly listWorkspaceFiles: (
    workspacePath: string,
    options?: { readonly force?: boolean },
  ) => Promise<readonly unknown[]>;
  readonly readWorkspaceFile: (workspacePath: string, filePath: string) => Promise<unknown>;
  readonly revealWorkspaceFile: (workspacePath: string, filePath: string) => Promise<void>;
  readonly getChangedFiles: (workspacePath: string) => Promise<ChangedFilesResult>;
  readonly getFileDiff: (workspacePath: string, filePath: string) => Promise<string>;
  readonly stageFile: (
    workspacePath: string,
    filePath: string,
    options: { readonly sourcePath?: string },
  ) => Promise<void>;
  readonly relaunchApplication: () => void;
}

/** Somebody can paste a whole document into the search. */
const MOST_SEARCHED_SIGNS = 1_000;

export interface RegisterDesktopIpcOptions {
  readonly windows: WindowOwner;
  readonly owners: DesktopIpcOwners;
  readonly capabilities: DesktopIpcCapabilities;
}

function senderWindow(windows: WindowOwner, event: IpcMainInvokeEvent): BrowserWindow {
  return windows.windowForSender(event.sender);
}

export function registerDesktopIpc({
  windows,
  owners,
  capabilities,
}: RegisterDesktopIpcOptions): void {
  const handleMainFrame = mainFrameHandler(windows);
  registerReviewRequests(handleMainFrame, owners.review);
  registerExtensionViewRequests(handleMainFrame, windows, owners.extensionViews);
  handleMainFrame(
    desktopIpc.searchThreads,
    (raw) => expectString(raw, "words").slice(0, MOST_SEARCHED_SIGNS),
    capabilities.searchThreads,
  );
  const workbench = new WorkbenchRequests(owners.workbench);
  const workbenchSenders = new WeakSet<Electron.WebContents>();
  const trackWorkbenchSender = (sender: Electron.WebContents) => {
    if (!workbenchSenders.has(sender)) {
      workbenchSenders.add(sender);
      sender.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
        if (isMainFrame && !isInPlace) workbench.resetRenderer(sender);
      });
      // The page before can still save until the next one takes its place, and then that one starts
      // to count from one again.
      sender.on("did-navigate", () => workbench.resetRenderer(sender));
      sender.once("destroyed", () => workbench.resetRenderer(sender));
    }
    return sender;
  };
  handleMainFrame(desktopIpc.getTaskWorkbenchTemplate, expectSessionTarget, (target, request) => {
    trackWorkbenchSender(request.contents);
    return workbench.get(target);
  });
  handleMainFrame(
    desktopIpc.saveTaskWorkbenchTemplate,
    expectSaveTaskWorkbenchTemplateInput,
    (input, request) => workbench.save(trackWorkbenchSender(request.contents), input),
  );
  const run = (event: IpcMainInvokeEvent, action: () => Promise<DesktopAppState>) =>
    windows.runStateAction(senderWindow(windows, event), action);
  const waiting = new WaitingRequests();
  /** For a window of the page that can be closed while it waits. Null if it was, or its page. */
  const runUnlessClosed = (
    event: IpcMainInvokeEvent,
    action: () => Promise<DesktopAppState>,
    isStillThere = () => !event.sender.isDestroyed(),
  ) =>
    waiting.add(event.sender.id, isStillThere, (begin) =>
      run(event, async () => {
        begin();
        return action();
      }),
    );
  /**
   * For what somebody wrote and saves. When the whole window of the app is closed meanwhile, it is
   * saved all the same: nobody could be told that it was not.
   */
  const saveUnlessClosed = async (
    event: IpcMainInvokeEvent,
    action: () => Promise<DesktopAppState>,
  ) => {
    const window = senderWindow(windows, event);
    const done = await runUnlessClosed(event, action, () => true);
    return done ?? windows.stateForWindow(window);
  };
  const immediate = (event: IpcMainInvokeEvent, action: () => Promise<DesktopAppState>) =>
    windows.runImmediateStateAction(senderWindow(windows, event), action);
  const requireWorkspacePath = (event: IpcMainInvokeEvent, rawWorkspaceId: unknown): string => {
    windows.windowForSender(event.sender);
    const workspaceId = expectNonEmptyString(rawWorkspaceId, "workspaceId");
    const workspacePath = owners.workspace.getWorkspacePath(workspaceId);
    if (!workspacePath) {
      throw new Error(`Unknown workspace: ${workspaceId}`);
    }
    return workspacePath;
  };
  const reportLimit = (event: IpcMainInvokeEvent, error: ComposerAttachmentLimitError) =>
    run(event, () => owners.conversation.withError(error));
  const runCatchingLimits = async (
    event: IpcMainInvokeEvent,
    action: () => Promise<DesktopAppState>,
  ): Promise<DesktopAppState> => {
    try {
      return await action();
    } catch (error) {
      if (error instanceof ComposerAttachmentLimitError) {
        return reportLimit(event, error);
      }
      throw error;
    }
  };

  ipcMain.handle(desktopIpc.ping, (event) => {
    windows.windowForSender(event.sender);
    return capabilities.ping();
  });
  ipcMain.handle(desktopIpc.getThemeMode, (event) => {
    windows.windowForSender(event.sender);
    return capabilities.theme.getMode();
  });
  ipcMain.handle(desktopIpc.getResolvedTheme, (event) => {
    windows.windowForSender(event.sender);
    return capabilities.theme.getResolvedTheme();
  });
  ipcMain.handle(desktopIpc.setThemeMode, (event, rawMode: unknown) => {
    windows.windowForSender(event.sender);
    const mode = expectThemeMode(rawMode);
    capabilities.theme.setMode(mode);
    return run(event, () => owners.state.setThemeMode(mode));
  });
  ipcMain.handle(desktopIpc.setThemePresetId, (event, rawPresetId: unknown) => {
    const presetId = expectThemePresetId(rawPresetId);
    return run(event, () => owners.state.setThemePresetId(presetId));
  });
  ipcMain.handle(desktopIpc.openExternal, (event, rawUrl: unknown) => {
    windows.windowForSender(event.sender);
    return capabilities.openExternal(expectString(rawUrl, "url"));
  });
  ipcMain.handle(desktopIpc.relaunchApplication, (event) => {
    windows.windowForSender(event.sender);
    capabilities.relaunchApplication();
  });
  ipcMain.handle(desktopIpc.stateRequest, (event) =>
    owners.state.getStateForView(windows.viewForSender(event.sender)),
  );
  ipcMain.handle(desktopIpc.selectedTranscriptRequest, (event) =>
    owners.state.getSelectedTranscriptForView(windows.viewForSender(event.sender)),
  );
  ipcMain.on(desktopIpc.selectedTranscriptResend, (event) => {
    windows.resendSelectedTranscript(event.sender);
  });

  ipcMain.handle(desktopIpc.addWorkspacePath, (event, rawPath: unknown) =>
    run(event, () => owners.workspace.addWorkspace(expectNonEmptyString(rawPath, "workspacePath"))),
  );
  ipcMain.handle(desktopIpc.pickWorkspace, (event) =>
    capabilities.pickWorkspace(senderWindow(windows, event)),
  );
  ipcMain.handle(desktopIpc.selectWorkspace, (event, rawWorkspaceId: unknown) =>
    run(event, () =>
      owners.workspace.selectWorkspace(expectNonEmptyString(rawWorkspaceId, "workspaceId")),
    ),
  );
  ipcMain.handle(
    desktopIpc.renameWorkspace,
    (event, rawWorkspaceId: unknown, rawDisplayName: unknown) =>
      run(event, () =>
        owners.workspace.renameWorkspace(
          expectNonEmptyString(rawWorkspaceId, "workspaceId"),
          expectString(rawDisplayName, "displayName"),
        ),
      ),
  );
  ipcMain.handle(desktopIpc.removeWorkspace, (event, rawWorkspaceId: unknown) =>
    run(event, () =>
      owners.workspace.removeWorkspace(expectNonEmptyString(rawWorkspaceId, "workspaceId")),
    ),
  );
  ipcMain.handle(desktopIpc.reorderWorkspaces, (event, rawOrder: unknown) =>
    run(event, () => owners.workspace.reorderWorkspaces(expectStringArray(rawOrder, "order"))),
  );
  ipcMain.handle(desktopIpc.reorderPinnedSessions, (event, rawOrder: unknown) =>
    run(event, () =>
      owners.conversation.reorderPinnedSessions(expectStringArray(rawOrder, "order")),
    ),
  );
  ipcMain.handle(desktopIpc.openWorkspaceInFinder, async (event, rawWorkspaceId: unknown) => {
    await shell.openPath(requireWorkspacePath(event, rawWorkspaceId));
  });
  ipcMain.handle(desktopIpc.listEditors, (event) => {
    windows.windowForSender(event.sender);
    return capabilities.editors.list();
  });
  ipcMain.handle(desktopIpc.setPreferredEditor, (event, rawEditorId: unknown) => {
    windows.windowForSender(event.sender);
    return capabilities.editors.select(expectNonEmptyString(rawEditorId, "editorId"));
  });
  ipcMain.handle(
    desktopIpc.openWorkspaceInEditor,
    async (event, rawWorkspaceId: unknown, rawEditorId: unknown) => {
      const workspacePath = requireWorkspacePath(event, rawWorkspaceId);
      const editorId = expectNonEmptyString(rawEditorId, "editorId");
      return capabilities.editors.open(workspacePath, editorId);
    },
  );
  ipcMain.handle(desktopIpc.createWorktree, (event, rawInput: unknown) =>
    run(event, () => owners.workspace.createWorktree(expectCreateWorktreeInput(rawInput))),
  );
  ipcMain.handle(desktopIpc.removeWorktree, (event, rawInput: unknown) =>
    run(event, () => owners.workspace.removeWorktree(expectRemoveWorktreeInput(rawInput))),
  );
  ipcMain.handle(desktopIpc.syncCurrentWorkspace, (event) =>
    run(event, () => owners.workspace.syncCurrentWorkspace()),
  );

  ipcMain.handle(desktopIpc.selectSession, (event, rawTarget: unknown) => {
    const target = expectSessionTarget(rawTarget);
    return run(event, () => owners.conversation.selectSession(target));
  });
  ipcMain.handle(desktopIpc.renameSession, (event, rawTarget: unknown, rawTitle: unknown) => {
    const target = expectSessionTarget(rawTarget);
    const title = expectString(rawTitle, "title");
    return run(event, () => owners.conversation.renameSession(target, title));
  });
  ipcMain.handle(desktopIpc.archiveSession, (event, rawTarget: unknown) => {
    const target = expectSessionTarget(rawTarget);
    return run(event, () => owners.conversation.archiveSession(target));
  });
  ipcMain.handle(desktopIpc.unarchiveSession, (event, rawTarget: unknown) => {
    const target = expectSessionTarget(rawTarget);
    return run(event, () => owners.conversation.unarchiveSession(target));
  });
  ipcMain.handle(desktopIpc.markSessionRead, (event, rawTarget: unknown) => {
    const target = expectSessionTarget(rawTarget);
    return run(event, () => owners.conversation.markSessionRead(target));
  });
  ipcMain.handle(desktopIpc.setSessionPinned, (event, rawTarget: unknown, rawPinned: unknown) => {
    const target = expectSessionTarget(rawTarget);
    const pinned = expectBoolean(rawPinned, "pinned");
    // Pin metadata has an explicit target and must not wait for an active prompt to finish.
    return immediate(event, () => owners.conversation.setSessionPinned(target, pinned));
  });
  ipcMain.handle(desktopIpc.setActiveView, (event, rawView: unknown) => {
    const view = expectAppView(rawView);
    return run(event, () => owners.state.setActiveView(view));
  });
  ipcMain.handle(desktopIpc.setSidebarCollapsed, (event, rawCollapsed: unknown) =>
    run(event, () => owners.state.setSidebarCollapsed(expectBoolean(rawCollapsed, "collapsed"))),
  );
  ipcMain.handle(desktopIpc.setThreadGrouping, (event, rawGrouping: unknown) =>
    run(event, () => owners.state.setThreadGrouping(expectThreadGrouping(rawGrouping))),
  );
  ipcMain.handle(
    desktopIpc.setWorkspaceCollapsed,
    (event, rawWorkspaceId: unknown, rawCollapsed: unknown) => {
      const workspaceId = expectNonEmptyString(rawWorkspaceId, "workspaceId");
      const collapsed = expectBoolean(rawCollapsed, "collapsed");
      return run(event, () => owners.state.setWorkspaceCollapsed(workspaceId, collapsed));
    },
  );

  ipcMain.handle(desktopIpc.refreshRuntime, (event, rawWorkspaceId: unknown) =>
    run(event, () =>
      owners.settings.refreshRuntime(expectOptionalString(rawWorkspaceId, "workspaceId")),
    ),
  );
  ipcMain.handle(desktopIpc.setModelSettingsScopeMode, (event, rawMode: unknown) => {
    const mode = expectModelSettingsScopeMode(rawMode);
    return run(event, () => owners.settings.setModelSettingsScopeMode(mode));
  });
  ipcMain.handle(
    desktopIpc.setSessionModel,
    (
      event,
      rawWorkspaceId: unknown,
      rawSessionId: unknown,
      rawProvider: unknown,
      rawModel: unknown,
    ) =>
      run(event, () =>
        owners.conversation.setSessionModel(
          {
            workspaceId: expectNonEmptyString(rawWorkspaceId, "workspaceId"),
            sessionId: expectNonEmptyString(rawSessionId, "sessionId"),
          },
          expectNonEmptyString(rawProvider, "provider"),
          expectNonEmptyString(rawModel, "modelId"),
        ),
      ),
  );
  ipcMain.handle(
    desktopIpc.resendWithModel,
    (
      event,
      rawWorkspaceId: unknown,
      rawSessionId: unknown,
      rawProvider: unknown,
      rawModel: unknown,
    ) =>
      run(event, () =>
        owners.conversation.resendWithModel(
          {
            workspaceId: expectNonEmptyString(rawWorkspaceId, "workspaceId"),
            sessionId: expectNonEmptyString(rawSessionId, "sessionId"),
          },
          expectNonEmptyString(rawProvider, "provider"),
          expectNonEmptyString(rawModel, "modelId"),
        ),
      ),
  );
  ipcMain.handle(
    desktopIpc.setDefaultModel,
    (event, rawWorkspaceId: unknown, rawProvider: unknown, rawModel: unknown) =>
      run(event, () =>
        capabilities.activity.choosingModel("person", () =>
          owners.settings.setDefaultModel(
            expectNonEmptyString(rawWorkspaceId, "workspaceId"),
            expectNonEmptyString(rawProvider, "provider"),
            expectNonEmptyString(rawModel, "modelId"),
          ),
        ),
      ),
  );
  ipcMain.handle(
    desktopIpc.setDefaultThinkingLevel,
    (event, rawWorkspaceId: unknown, thinkingLevel: unknown) =>
      run(event, () =>
        owners.settings.setDefaultThinkingLevel(
          expectNonEmptyString(rawWorkspaceId, "workspaceId"),
          expectOptionalThinkingLevel(thinkingLevel),
        ),
      ),
  );
  ipcMain.handle(
    desktopIpc.setSessionThinkingLevel,
    (event, rawWorkspaceId: unknown, rawSessionId: unknown, thinkingLevel: unknown) =>
      run(event, () =>
        owners.conversation.setSessionThinkingLevel(
          {
            workspaceId: expectNonEmptyString(rawWorkspaceId, "workspaceId"),
            sessionId: expectNonEmptyString(rawSessionId, "sessionId"),
          },
          expectThinkingLevel(thinkingLevel),
        ),
      ),
  );
  ipcMain.handle(
    desktopIpc.loginProvider,
    (event, rawWorkspaceId: unknown, rawProviderId: unknown) => {
      const window = senderWindow(windows, event);
      const providerId = expectNonEmptyString(rawProviderId, "providerId");
      return windows.runUnscopedStateAction(window, () =>
        capabilities.activity.connecting("sign-in", providerId, () =>
          owners.settings.loginProvider(
            expectNonEmptyString(rawWorkspaceId, "workspaceId"),
            providerId,
            capabilities.createLoginCallbacks(window),
          ),
        ),
      );
    },
  );
  ipcMain.handle(
    desktopIpc.logoutProvider,
    (event, rawWorkspaceId: unknown, rawProviderId: unknown) =>
      run(event, () =>
        owners.settings.logoutProvider(
          expectNonEmptyString(rawWorkspaceId, "workspaceId"),
          expectNonEmptyString(rawProviderId, "providerId"),
        ),
      ),
  );
  ipcMain.handle(
    desktopIpc.connectProvider,
    (event, rawWorkspaceId: unknown, rawProviderId: unknown, rawApiKey: unknown) =>
      run(event, () => {
        const providerId = expectNonEmptyString(rawProviderId, "providerId");
        return capabilities.activity.connecting("key", providerId, () =>
          owners.settings.connectProvider(
            expectNonEmptyString(rawWorkspaceId, "workspaceId"),
            providerId,
            expectNonEmptyString(rawApiKey, "apiKey"),
          ),
        );
      }),
  );
  ipcMain.handle(
    desktopIpc.useRecommendedModel,
    (event, rawWorkspaceId: unknown, rawProviderId: unknown) =>
      run(event, () =>
        capabilities.activity.choosingModel("recommended", () =>
          owners.settings.useRecommendedModel(
            expectNonEmptyString(rawWorkspaceId, "workspaceId"),
            expectNonEmptyString(rawProviderId, "providerId"),
          ),
        ),
      ),
  );
  ipcMain.handle(desktopIpc.getScreenSetup, (event) => {
    windows.windowForSender(event.sender);
    return capabilities.screenSetup.read();
  });
  ipcMain.handle(desktopIpc.openScreenApp, (event) => {
    windows.windowForSender(event.sender);
    return capabilities.screenSetup.openApp();
  });
  ipcMain.handle(desktopIpc.installScreenApp, (event) => {
    windows.windowForSender(event.sender);
    return capabilities.screenSetup.install();
  });
  ipcMain.handle(desktopIpc.openScreenDownload, (event) => {
    windows.windowForSender(event.sender);
    return capabilities.screenSetup.openDownload();
  });
  ipcMain.handle(desktopIpc.useScreenMode, (event, rawMode: unknown) => {
    windows.windowForSender(event.sender);
    const mode = SCREEN_SETUP_MODES.find((known) => known === rawMode);
    if (!mode) throw new Error("Unknown screen mode");
    return capabilities.screenSetup.useMode(mode);
  });
  ipcMain.handle(desktopIpc.openLogFolder, (event) => {
    windows.windowForSender(event.sender);
    return capabilities.openLogFolder();
  });
  ipcMain.handle(desktopIpc.openScreenPermission, (event, rawPermission: unknown) => {
    windows.windowForSender(event.sender);
    const permission = SCREEN_PERMISSIONS.find((known) => known === rawPermission);
    if (!permission) throw new Error("Unknown screen permission");
    return capabilities.screenSetup.openPermission(permission);
  });
  ipcMain.handle(desktopIpc.readBuiltInPermissions, (event) => {
    windows.windowForSender(event.sender);
    return capabilities.builtInPermissions.readScreenPermissions();
  });
  const expectBuiltInPermission = (raw: unknown): BuiltInPermission => {
    if (typeof raw === "string" && Object.hasOwn(NOTHING_KNOWN, raw)) {
      return raw as BuiltInPermission;
    }
    throw new Error("Unknown screen permission");
  };
  ipcMain.handle(desktopIpc.askForBuiltInPermission, (event, raw: unknown) => {
    windows.windowForSender(event.sender);
    return capabilities.builtInPermissions.askFor(expectBuiltInPermission(raw));
  });
  ipcMain.handle(desktopIpc.openBuiltInPermissionSettings, (event, raw: unknown) => {
    windows.windowForSender(event.sender);
    return capabilities.builtInPermissions.openSettingsFor(expectBuiltInPermission(raw));
  });
  ipcMain.handle(
    desktopIpc.setProviderApiKey,
    (event, rawWorkspaceId: unknown, rawProviderId: unknown, rawApiKey: unknown) =>
      run(event, () => {
        const providerId = expectNonEmptyString(rawProviderId, "providerId");
        return capabilities.activity.connecting("key", providerId, () =>
          owners.settings.setProviderApiKey(
            expectNonEmptyString(rawWorkspaceId, "workspaceId"),
            providerId,
            expectString(rawApiKey, "apiKey"),
          ),
        );
      }),
  );
  ipcMain.handle(
    desktopIpc.setEnableSkillCommands,
    (event, rawWorkspaceId: unknown, rawEnabled: unknown) =>
      run(event, () =>
        owners.settings.setEnableSkillCommands(
          expectNonEmptyString(rawWorkspaceId, "workspaceId"),
          expectBoolean(rawEnabled, "enabled"),
        ),
      ),
  );
  ipcMain.handle(desktopIpc.listCustomProviders, (event) => {
    windows.windowForSender(event.sender);
    return owners.settings.listCustomProviders();
  });
  ipcMain.handle(
    desktopIpc.setCustomProvider,
    (event, rawWorkspaceId: unknown, rawConfig: unknown) =>
      saveUnlessClosed(event, async () =>
        owners.settings.setCustomProvider(
          expectNonEmptyString(rawWorkspaceId, "workspaceId"),
          expectCustomProviderConfig(rawConfig),
        ),
      ),
  );
  ipcMain.handle(
    desktopIpc.deleteCustomProvider,
    (event, rawWorkspaceId: unknown, rawProviderId: unknown) =>
      run(event, () =>
        owners.settings.deleteCustomProvider(
          expectNonEmptyString(rawWorkspaceId, "workspaceId"),
          expectNonEmptyString(rawProviderId, "providerId"),
        ),
      ),
  );
  ipcMain.handle(desktopIpc.probeCustomProviderModels, (event, rawInput: unknown) => {
    windows.windowForSender(event.sender);
    return capabilities.probeCustomProviderModels(expectCustomProviderProbeInput(rawInput));
  });
  ipcMain.handle(
    desktopIpc.setScopedModelPatterns,
    (event, rawWorkspaceId: unknown, rawPatterns: unknown) =>
      run(event, () =>
        owners.settings.setScopedModelPatterns(
          expectNonEmptyString(rawWorkspaceId, "workspaceId"),
          expectStringArray(rawPatterns, "patterns"),
        ),
      ),
  );
  ipcMain.handle(
    desktopIpc.setSkillEnabled,
    (event, rawWorkspaceId: unknown, rawFilePath: unknown, rawEnabled: unknown) =>
      run(event, () =>
        owners.settings.setSkillEnabled(
          expectNonEmptyString(rawWorkspaceId, "workspaceId"),
          expectNonEmptyString(rawFilePath, "filePath"),
          expectBoolean(rawEnabled, "enabled"),
        ),
      ),
  );
  ipcMain.handle(
    desktopIpc.setExtensionEnabled,
    (event, rawWorkspaceId: unknown, rawFilePath: unknown, rawEnabled: unknown) =>
      run(event, () =>
        owners.settings.setExtensionEnabled(
          expectNonEmptyString(rawWorkspaceId, "workspaceId"),
          expectNonEmptyString(rawFilePath, "filePath"),
          expectBoolean(rawEnabled, "enabled"),
        ),
      ),
  );
  ipcMain.handle(desktopIpc.listMcpServers, (event, rawWorkspaceId: unknown) => {
    windows.windowForSender(event.sender);
    return owners.settings.listMcpServers(expectNonEmptyString(rawWorkspaceId, "workspaceId"));
  });
  ipcMain.handle(desktopIpc.addMcpServer, (event, rawWorkspaceId: unknown, rawServer: unknown) =>
    run(event, () =>
      owners.settings.addMcpServer(
        expectNonEmptyString(rawWorkspaceId, "workspaceId"),
        expectNewMcpServerInput(rawServer),
      ),
    ),
  );
  ipcMain.handle(desktopIpc.removeMcpServer, (event, rawWorkspaceId: unknown, rawName: unknown) =>
    run(event, () =>
      owners.settings.removeMcpServer(
        expectNonEmptyString(rawWorkspaceId, "workspaceId"),
        expectNonEmptyString(rawName, "name"),
      ),
    ),
  );
  ipcMain.handle(
    desktopIpc.setMcpServerEnabled,
    (event, rawWorkspaceId: unknown, rawScope: unknown, rawName: unknown, rawEnabled: unknown) =>
      run(event, () =>
        owners.settings.setMcpServerEnabled(
          expectNonEmptyString(rawWorkspaceId, "workspaceId"),
          expectMcpServerScope(rawScope),
          expectNonEmptyString(rawName, "name"),
          expectBoolean(rawEnabled, "enabled"),
        ),
      ),
  );
  ipcMain.handle(
    desktopIpc.setCodemodeAlwaysOn,
    (event, rawWorkspaceId: unknown, rawAlwaysOn: unknown) =>
      run(event, () =>
        owners.settings.setCodemodeAlwaysOn(
          expectNonEmptyString(rawWorkspaceId, "workspaceId"),
          expectBoolean(rawAlwaysOn, "alwaysOn"),
        ),
      ),
  );
  ipcMain.handle(
    desktopIpc.respondToHostUiRequest,
    (event, rawWorkspaceId: unknown, rawSessionId: unknown, rawResponse: unknown) =>
      immediate(event, () =>
        owners.conversation.respondToHostUiRequest(
          {
            workspaceId: expectNonEmptyString(rawWorkspaceId, "workspaceId"),
            sessionId: expectNonEmptyString(rawSessionId, "sessionId"),
          },
          expectHostUiResponse(rawResponse),
        ),
      ),
  );
  ipcMain.handle(desktopIpc.setNotificationPreferences, (event, rawPreferences: unknown) =>
    run(event, () =>
      owners.settings.setNotificationPreferences(expectNotificationPreferences(rawPreferences)),
    ),
  );
  ipcMain.handle(desktopIpc.setIntegratedTerminalShell, (event, rawShellPath: unknown) =>
    run(event, () =>
      owners.settings.setIntegratedTerminalShell(expectString(rawShellPath, "shellPath")),
    ),
  );
  ipcMain.handle(desktopIpc.setEnableTransparency, async (event, rawEnabled: unknown) => {
    const window = senderWindow(windows, event);
    const enabled = expectBoolean(rawEnabled, "enabled");
    return windows.runUnscopedStateAction(window, async () => {
      const state = await owners.settings.setEnableTransparency(enabled);
      capabilities.setTransparency(enabled);
      return state;
    });
  });

  // A lower level must not wait for what else the app is busy with, such as a new worktree.
  ipcMain.handle(desktopIpc.setPermissionLevel, (event, rawLevel: unknown) =>
    immediate(event, () => owners.settings.setPermissionLevel(expectPermissionLevel(rawLevel))),
  );

  ipcMain.handle(desktopIpc.setScreenModel, (event, rawModel: unknown) =>
    run(event, () => owners.settings.setScreenModel(expectScreenModel(rawModel))),
  );

  registerTerminalIpc(windows, capabilities);

  ipcMain.handle(desktopIpc.getNotificationPermissionStatus, (event) => {
    windows.windowForSender(event.sender);
    return capabilities.notificationPermission()?.refresh() ?? Promise.resolve("unknown");
  });
  ipcMain.handle(desktopIpc.requestNotificationPermission, (event) => {
    windows.windowForSender(event.sender);
    return capabilities.notificationPermission()?.requestPermission() ?? Promise.resolve("unknown");
  });
  ipcMain.handle(desktopIpc.openSystemNotificationSettings, (event) => {
    windows.windowForSender(event.sender);
    return capabilities.notificationPermission()?.openSystemSettings() ?? Promise.resolve();
  });

  ipcMain.handle(desktopIpc.createSession, (event, rawInput: unknown) =>
    run(event, () => owners.conversation.createSession(expectCreateSessionInput(rawInput))),
  );
  ipcMain.handle(desktopIpc.startThread, (event, rawInput: unknown) => {
    const input = expectStartThreadInput(rawInput);
    if (input.attachments?.length) {
      assertComposerAttachmentPixels(input.attachments);
    }
    return owners.conversation.newThreadDrafts.whileStarting(input.draftId, () =>
      run(event, () => owners.conversation.startThread(input)),
    );
  });
  handleMainFrame(
    desktopIpc.takeBackRequest,
    () => undefined,
    (_nothing, { contents }) => waiting.takeBack(contents.id),
  );
  ipcMain.handle(desktopIpc.forkThread, (event, rawInput: unknown) =>
    runUnlessClosed(event, async () =>
      owners.conversation.forkThread(expectForkThreadInput(rawInput)),
    ),
  );
  ipcMain.handle(desktopIpc.sendChildThreadFollowUp, (event, rawInput: unknown) =>
    run(event, () =>
      owners.orchestration.sendChildThreadFollowUp(expectSendChildThreadFollowUpInput(rawInput)),
    ),
  );
  ipcMain.handle(desktopIpc.setChildSupervisionLoop, (event, rawInput: unknown) =>
    run(event, () =>
      owners.orchestration.setChildSupervisionLoop(expectSetChildSupervisionLoopInput(rawInput)),
    ),
  );
  ipcMain.handle(desktopIpc.createScheduledTask, (event, rawInput: unknown) =>
    saveUnlessClosed(event, async () =>
      owners.scheduledTasks.createScheduledTask(expectCreateScheduledTaskInput(rawInput)),
    ),
  );
  ipcMain.handle(desktopIpc.updateScheduledTask, (event, rawId: unknown, rawPatch: unknown) => {
    const id = expectNonEmptyString(rawId, "id");
    const patch = expectUpdateScheduledTaskInput(rawPatch);
    // To pause or resume a task is a choice in its menu, which no window waits for.
    const save = patch.status ? run : saveUnlessClosed;
    return save(event, () => owners.scheduledTasks.updateScheduledTask(id, patch));
  });
  ipcMain.handle(desktopIpc.deleteScheduledTask, (event, rawId: unknown) =>
    run(event, () => owners.scheduledTasks.deleteScheduledTask(expectNonEmptyString(rawId, "id"))),
  );
  ipcMain.handle(desktopIpc.beginScheduledTaskInterview, (event) =>
    run(event, () => owners.scheduledTasks.beginScheduledTaskInterview()),
  );
  ipcMain.handle(
    desktopIpc.openSkillInFinder,
    (event, rawWorkspaceId: unknown, rawFilePath: unknown) => {
      windows.windowForSender(event.sender);
      return openOwnedFileInFinder(
        owners.settings.getSkillFilePath(
          expectNonEmptyString(rawWorkspaceId, "workspaceId"),
          expectNonEmptyString(rawFilePath, "filePath"),
        ),
        expectString(rawFilePath, "filePath"),
        "skill",
      );
    },
  );
  ipcMain.handle(
    desktopIpc.openExtensionInFinder,
    (event, rawWorkspaceId: unknown, rawFilePath: unknown) => {
      windows.windowForSender(event.sender);
      return openOwnedFileInFinder(
        owners.settings.getExtensionFilePath(
          expectNonEmptyString(rawWorkspaceId, "workspaceId"),
          expectNonEmptyString(rawFilePath, "filePath"),
        ),
        expectString(rawFilePath, "filePath"),
        "extension",
      );
    },
  );

  ipcMain.handle(desktopIpc.cancelCurrentRun, (event, rawTarget: unknown) => {
    // What the page showed when Stop was pressed: the window can be at another thread by now.
    const { runId, ...target } = expectRunTarget(rawTarget);
    // A long slash command can still own the serialized action queue.
    // Stop must bypass that queue and cancel the captured target immediately.
    return immediate(event, () =>
      owners.conversation.cancelCurrentRun(target, runId, "Not stopped. Press Stop again."),
    );
  });
  ipcMain.handle(desktopIpc.pickComposerAttachments, (event, rawTarget: unknown) =>
    runCatchingLimits(event, async () => {
      const window = senderWindow(windows, event);
      const target = expectSessionTarget(rawTarget);
      const { composerAttachments: existing } = await owners.state.getStateForView({
        ...windows.viewForSender(event.sender),
        selectedWorkspaceId: target.workspaceId,
        selectedSessionId: target.sessionId,
      });
      const attachments = await capabilities.pickComposerAttachments(window, existing);
      if (!attachments?.length) {
        return windows.stateForWindow(window);
      }
      assertComposerAttachmentPixels(attachments);
      return windows.runStateAction(window, () =>
        owners.conversation.addComposerAttachments(target, attachments),
      );
    }),
  );
  ipcMain.on(desktopIpc.readClipboardImage, (event) => {
    windows.windowForSender(event.sender);
    event.returnValue = capabilities.readClipboardImage();
  });
  ipcMain.handle(
    desktopIpc.addComposerAttachments,
    (event, rawTarget: unknown, rawAttachments: unknown) =>
      runCatchingLimits(event, () => {
        const target = expectSessionTarget(rawTarget);
        const attachments = capabilities.validateComposerAttachments(
          expectComposerAttachments(rawAttachments),
        );
        assertComposerAttachmentPixels(attachments);
        return run(event, () => owners.conversation.addComposerAttachments(target, attachments));
      }),
  );
  ipcMain.handle(
    desktopIpc.removeComposerAttachment,
    (event, rawTarget: unknown, rawAttachmentId: unknown) => {
      const target = expectSessionTarget(rawTarget);
      return run(event, () =>
        owners.conversation.removeComposerAttachment(
          target,
          expectNonEmptyString(rawAttachmentId, "attachmentId"),
        ),
      );
    },
  );
  ipcMain.handle(
    desktopIpc.editQueuedComposerMessage,
    (event, rawTarget: unknown, rawMessageId: unknown) => {
      const target = expectSessionTarget(rawTarget);
      return run(event, () =>
        owners.conversation.editQueuedComposerMessage(
          target,
          expectNonEmptyString(rawMessageId, "messageId"),
        ),
      );
    },
  );
  ipcMain.handle(desktopIpc.cancelQueuedComposerEdit, (event, rawTarget: unknown) => {
    const target = expectSessionTarget(rawTarget);
    return run(event, () => owners.conversation.cancelQueuedComposerEdit(target));
  });
  ipcMain.handle(
    desktopIpc.removeQueuedComposerMessage,
    (event, rawTarget: unknown, rawMessageId: unknown) => {
      const target = expectSessionTarget(rawTarget);
      return run(event, () =>
        owners.conversation.removeQueuedComposerMessage(
          target,
          expectNonEmptyString(rawMessageId, "messageId"),
        ),
      );
    },
  );
  ipcMain.handle(
    desktopIpc.steerQueuedComposerMessage,
    (event, rawTarget: unknown, rawMessageId: unknown) => {
      const target = expectSessionTarget(rawTarget);
      return run(event, () =>
        owners.conversation.steerQueuedComposerMessage(
          target,
          expectNonEmptyString(rawMessageId, "messageId"),
        ),
      );
    },
  );
  handleMainFrame(
    desktopIpc.persistComposerDraft,
    (raw) => {
      const input = expectRecord(raw, "composer draft");
      return {
        target: expectDraftTarget(input.target),
        draft: expectString(input.draft, "draft"),
      };
    },
    async ({ target, draft }, { event, window }) => {
      const state = await owners.state.getStateForView(windows.viewForWindow(window));
      if (
        !state.workspaces.some(
          (workspace) =>
            workspace.id === target.workspaceId &&
            workspace.sessions.some((session) => session.id === target.sessionId),
        )
      ) {
        throw new Error("The draft's task is unavailable");
      }
      await windows.withComposerDraftPersistOrigin(event.sender, () =>
        owners.conversation.updateComposerDraft(target, draft, target.seen),
      );
    },
  );
  handleMainFrame(desktopIpc.saveNewThreadDraft, expectNewThreadDraft, (draft, { contents }) =>
    owners.conversation.newThreadDrafts.save(draft, contents.id),
  );
  handleMainFrame(
    desktopIpc.takeNewThreadDraft,
    (raw) => {
      const from = expectRecord(raw, "from");
      return {
        rootWorkspaceId: expectOptionalString(from.rootWorkspaceId, "from.rootWorkspaceId"),
        onlyThere: expectBoolean(from.onlyThere, "from.onlyThere"),
      };
    },
    (from, { contents }) =>
      owners.conversation.newThreadDrafts.take(from, contents.id, (id) =>
        windows.allWindows().some((open) => !open.isDestroyed() && open.webContents.id === id),
      ),
  );
  handleMainFrame(
    desktopIpc.pendingComposerDraftFlushed,
    (raw) => {
      if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1)
        throw new TypeError("requestId must be a positive integer");
      return raw;
    },
    (requestId, { contents }) => owners.composerDraftFlush.acknowledge(contents, requestId),
  );
  ipcMain.handle(desktopIpc.updateComposerDraft, (event, rawDraft: unknown, rawTarget: unknown) => {
    // A debounced write can arrive after the window selected another task, so it names its own.
    const target = expectDraftTarget(rawTarget);
    const draft = expectString(rawDraft, "composerDraft");
    return run(event, () =>
      windows.withComposerDraftPersistOrigin(event.sender, () =>
        owners.conversation.updateComposerDraft(target, draft, target.seen),
      ),
    );
  });
  ipcMain.handle(
    desktopIpc.submitComposer,
    (event, rawTarget: unknown, rawText: unknown, rawOptions: unknown) => {
      const target = expectSessionTarget(rawTarget);
      const text = expectString(rawText, "text");
      const options = expectSubmitOptions(rawOptions);
      // Ordinary prompts, skills and prompt templates target a captured session and may await
      // the entire turn. Keep that wait outside the window queue so selection and other windows
      // stay usable. Local and extension commands can change selection (for example an
      // extension creating a child session), so retain their serialized sender-view context.
      const dispatch = owners.conversation.composerSubmitNeedsSenderView(target, text)
        ? run
        : immediate;
      return dispatch(event, () => owners.conversation.submitComposer(target, text, options));
    },
  );
  // Card buttons carry extension-authored data, so only the app's own frame may send them.
  handleMainFrame(
    desktopIpc.runExtensionAction,
    expectExtensionActionRequest,
    async ({ target, action }, { event }) => {
      // Main may have switched threads before the renderer redrew; never act on another one.
      const requireCardThread = () => {
        const selected = windows.targetForSender(event.sender);
        if (
          selected?.workspaceId !== target.workspaceId ||
          selected.sessionId !== target.sessionId
        ) {
          throw new Error("Return to the card's thread to use its buttons");
        }
      };
      requireCardThread();
      // A switch drops the composer's debounced draft, so save it first. Outside the queue:
      // the save itself goes through it.
      const saveDraftBeforeSwitch = () =>
        owners.composerDraftFlush.flush([senderWindow(windows, event)]);
      const host: AppOperationHost = {
        workspacePath: (workspaceId) => owners.workspace.getWorkspacePath(workspaceId),
        openExternal: capabilities.openExternal,
        // Like a typed extension command, it may change selection, so it keeps the window's queue,
        // and checks the thread again once its turn in that queue comes.
        runExtensionCommand: async (sessionRef, command) => {
          await saveDraftBeforeSwitch();
          await run(event, async () => {
            requireCardThread();
            return owners.conversation.runExtensionCommand(sessionRef, command);
          });
        },
        workspaces: () => owners.workspace.getWorkspaceRecords(),
        selectThread: async (resolve) => {
          await saveDraftBeforeSwitch();
          const state = await run(event, async () => {
            requireCardThread();
            return owners.conversation.selectSession(resolve());
          });
          if (state.lastError) throw new Error(state.lastError);
        },
      };
      try {
        return (await runExtensionAction(host, target, action)) ?? null;
      } catch (error) {
        await run(event, async () =>
          owners.conversation.reportExtensionActionFailure(target, error),
        );
        return null;
      }
    },
  );

  ipcMain.handle(desktopIpc.getSessionTree, (event, rawTarget: unknown) => {
    windows.windowForSender(event.sender);
    return owners.conversation.getSessionTree(expectSessionTarget(rawTarget));
  });
  ipcMain.handle(
    desktopIpc.navigateSessionTree,
    (event, rawTarget: unknown, rawTargetId: unknown, rawOptions: unknown) => {
      const window = senderWindow(windows, event);
      const target = expectSessionTarget(rawTarget);
      const targetId = expectNonEmptyString(rawTargetId, "targetId");
      const options = expectNavigateSessionTreeOptions(rawOptions);
      return waiting.add(
        event.sender.id,
        // What it waited for can have brought the window to another thread.
        () => windows.windowsShowing(target).includes(window),
        (begin) =>
          windows.runStateResultAction(window, async () => {
            begin();
            return owners.conversation.navigateSessionTree(target, targetId, options);
          }),
      );
    },
  );

  registerWorkspaceFileIpc(windows, owners.workspace, capabilities);
  ipcMain.handle(desktopIpc.toggleWindowMaximize, (event) => {
    const window = senderWindow(windows, event);
    if (window.isMaximized()) {
      window.unmaximize();
    } else {
      window.maximize();
    }
  });
  ipcMain.on(desktopIpc.minimizeWindow, (event) => {
    senderWindow(windows, event).minimize();
  });
  ipcMain.on(desktopIpc.closeWindow, (event) => {
    senderWindow(windows, event).close();
  });
  // A bar can be a window of its own, which is none of `windows`. The bar itself checks that the
  // window still is the one the page shows.
  ipcMain.handle(desktopIpc.getScreenBar, (event) =>
    capabilities.screenBar.stateFor(BrowserWindow.fromWebContents(event.sender)),
  );
  ipcMain.on(desktopIpc.leaveScreenBar, (event, id: unknown) => {
    capabilities.screenBar.leave(BrowserWindow.fromWebContents(event.sender), id);
  });
  ipcMain.handle(desktopIpc.stopScreenBar, (event, id: unknown) =>
    capabilities.screenBar.stop(BrowserWindow.fromWebContents(event.sender), id),
  );
  ipcMain.on(desktopIpc.setShownStop, (event, rawRun: unknown) => {
    capabilities.screenBar.stopShown(
      BrowserWindow.fromWebContents(event.sender),
      rawRun === null ? null : expectRunTarget(rawRun, "run"),
    );
  });
  ipcMain.handle(desktopIpc.getStoppedScreenStep, (event) => {
    windows.windowForSender(event.sender);
    return capabilities.stoppedScreen.callId();
  });
  ipcMain.handle(desktopIpc.reopenStoppedScreen, (event) => {
    windows.windowForSender(event.sender);
    return capabilities.stoppedScreen.reopen();
  });
  ipcMain.handle(desktopIpc.getLostScreen, (event) => {
    windows.windowForSender(event.sender);
    return capabilities.lostScreen.current();
  });
}

function registerTerminalIpc(windows: WindowOwner, capabilities: DesktopIpcCapabilities): void {
  ipcMain.handle(
    desktopIpc.terminalEnsurePanel,
    (event, rawWorkspaceId: unknown, rawScopeId: unknown, rawSize: unknown) =>
      capabilities
        .terminal()
        .ensurePanel(
          windows.windowForSender(event.sender).webContents,
          expectNonEmptyString(rawWorkspaceId, "workspaceId"),
          expectNonEmptyString(rawScopeId, "terminalScopeId"),
          expectTerminalSize(rawSize),
        ),
  );
  ipcMain.handle(
    desktopIpc.terminalCreateSession,
    (event, rawWorkspaceId: unknown, rawScopeId: unknown, rawSize: unknown) =>
      capabilities
        .terminal()
        .createSession(
          windows.windowForSender(event.sender).webContents,
          expectNonEmptyString(rawWorkspaceId, "workspaceId"),
          expectNonEmptyString(rawScopeId, "terminalScopeId"),
          expectTerminalSize(rawSize),
        ),
  );
  ipcMain.handle(
    desktopIpc.terminalSetActiveSession,
    (event, rawWorkspaceId: unknown, rawScopeId: unknown, rawTerminalId: unknown) =>
      capabilities
        .terminal()
        .setActiveSession(
          windows.windowForSender(event.sender).webContents,
          expectNonEmptyString(rawWorkspaceId, "workspaceId"),
          expectNonEmptyString(rawScopeId, "terminalScopeId"),
          expectNonEmptyString(rawTerminalId, "terminalId"),
        ),
  );
  ipcMain.handle(desktopIpc.terminalWrite, (event, rawTerminalId: unknown, rawData: unknown) => {
    capabilities
      .optionalTerminal()
      ?.write(
        windows.windowForSender(event.sender).webContents,
        expectNonEmptyString(rawTerminalId, "terminalId"),
        expectString(rawData, "data"),
      );
  });
  ipcMain.handle(desktopIpc.terminalResize, (event, rawTerminalId: unknown, rawSize: unknown) => {
    capabilities
      .optionalTerminal()
      ?.resize(
        windows.windowForSender(event.sender).webContents,
        expectNonEmptyString(rawTerminalId, "terminalId"),
        expectTerminalSize(rawSize),
      );
  });
  ipcMain.handle(
    desktopIpc.terminalRestartSession,
    (event, rawTerminalId: unknown, rawSize: unknown) =>
      capabilities
        .terminal()
        .restart(
          windows.windowForSender(event.sender).webContents,
          expectNonEmptyString(rawTerminalId, "terminalId"),
          expectTerminalSize(rawSize),
        ),
  );
  ipcMain.handle(desktopIpc.terminalCloseSession, (event, rawTerminalId: unknown) =>
    capabilities
      .terminal()
      .close(
        windows.windowForSender(event.sender).webContents,
        expectNonEmptyString(rawTerminalId, "terminalId"),
      ),
  );
  ipcMain.handle(
    desktopIpc.terminalSetTitle,
    (event, rawTerminalId: unknown, rawTitle: unknown) => {
      capabilities
        .optionalTerminal()
        ?.setTitle(
          windows.windowForSender(event.sender).webContents,
          expectNonEmptyString(rawTerminalId, "terminalId"),
          expectString(rawTitle, "title"),
        );
    },
  );
  ipcMain.on(desktopIpc.terminalSetFocused, (event, rawFocused: unknown) => {
    const page = windows.pageOf(event.sender);
    if (page) capabilities.setTerminalFocused(page, expectBoolean(rawFocused, "focused"));
  });
  ipcMain.on(desktopIpc.sidePanelSetFocused, (event, rawFocused: unknown) => {
    const page = windows.pageOf(event.sender);
    if (page) capabilities.setSidePanelFocused(page, expectBoolean(rawFocused, "focused"));
  });
}

function registerWorkspaceFileIpc(
  windows: WindowOwner,
  workspace: WorkspaceOwner,
  capabilities: DesktopIpcCapabilities,
): void {
  ipcMain.handle(
    desktopIpc.listWorkspaceFiles,
    async (event, rawWorkspaceId: unknown, rawOptions: unknown) => {
      windows.windowForSender(event.sender);
      const workspacePath = workspace.getWorkspacePath(
        expectNonEmptyString(rawWorkspaceId, "workspaceId"),
      );
      if (!workspacePath) {
        return [];
      }
      const options = expectWorkspaceFileListOptions(rawOptions);
      return capabilities.listWorkspaceFiles(workspacePath, options);
    },
  );
  ipcMain.handle(
    desktopIpc.readWorkspaceFile,
    async (event, rawWorkspaceId: unknown, rawFilePath: unknown) => {
      windows.windowForSender(event.sender);
      const workspaceId = expectNonEmptyString(rawWorkspaceId, "workspaceId");
      const workspacePath = workspace.getWorkspacePath(workspaceId);
      if (!workspacePath) {
        throw new Error(`Unknown workspace: ${workspaceId}`);
      }
      return capabilities.readWorkspaceFile(workspacePath, expectString(rawFilePath, "filePath"));
    },
  );
  ipcMain.handle(
    desktopIpc.revealWorkspaceFile,
    async (event, rawWorkspaceId: unknown, rawFilePath: unknown) => {
      windows.windowForSender(event.sender);
      const workspaceId = expectNonEmptyString(rawWorkspaceId, "workspaceId");
      const workspacePath = workspace.getWorkspacePath(workspaceId);
      if (!workspacePath) {
        throw new Error(`Unknown workspace: ${workspaceId}`);
      }
      await capabilities.revealWorkspaceFile(workspacePath, expectString(rawFilePath, "filePath"));
    },
  );
  ipcMain.handle(desktopIpc.getChangedFiles, async (event, rawWorkspaceId: unknown) => {
    windows.windowForSender(event.sender);
    const workspacePath = workspace.getWorkspacePath(
      expectNonEmptyString(rawWorkspaceId, "workspaceId"),
    );
    if (!workspacePath) {
      return {
        state: "unavailable",
        error: {
          code: "workspace-unavailable",
          message: "Changed files are unavailable because this workspace could not be found.",
        },
      } satisfies ChangedFilesResult;
    }
    return capabilities.getChangedFiles(workspacePath);
  });
  ipcMain.handle(
    desktopIpc.getFileDiff,
    async (event, rawWorkspaceId: unknown, rawFilePath: unknown) => {
      windows.windowForSender(event.sender);
      const workspacePath = workspace.getWorkspacePath(
        expectNonEmptyString(rawWorkspaceId, "workspaceId"),
      );
      return workspacePath
        ? capabilities.getFileDiff(workspacePath, expectString(rawFilePath, "filePath"))
        : "";
    },
  );
  ipcMain.handle(
    desktopIpc.stageFile,
    async (event, rawWorkspaceId: unknown, rawFilePath: unknown, rawStagingSourcePath: unknown) => {
      windows.windowForSender(event.sender);
      const workspaceId = expectNonEmptyString(rawWorkspaceId, "workspaceId");
      const workspacePath = workspace.getWorkspacePath(workspaceId);
      if (!workspacePath) {
        throw new Error(`Unknown workspace: ${workspaceId}`);
      }
      await capabilities.stageFile(workspacePath, expectString(rawFilePath, "filePath"), {
        sourcePath: expectOptionalString(rawStagingSourcePath, "stagingSourcePath"),
      });
    },
  );
}

async function openOwnedFileInFinder(
  resolvedPath: string | undefined,
  requestedPath: string,
  kind: "skill" | "extension",
): Promise<void> {
  if (!resolvedPath) {
    throw new Error(`Unknown ${kind}: ${requestedPath}`);
  }
  await shell.openPath(path.dirname(resolvedPath));
}
