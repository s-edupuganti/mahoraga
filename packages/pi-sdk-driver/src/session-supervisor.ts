import { access, realpath, stat, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import {
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  type AgentSessionRuntime,
  type AgentSession,
  type AgentSessionEvent,
  type CreateAgentSessionOptions,
  type InlineExtension,
  type ExtensionCommandContextActions,
  type ExtensionUIDialogOptions,
  type ExtensionUIContext,
  type ExtensionWidgetOptions,
  type SessionInfo,
} from "@earendil-works/pi-coding-agent";
import type { SessionCatalogSnapshot, WorkspaceCatalogSnapshot } from "@pi-gui/catalogs";
import type {
  NavigateSessionTreeOptions,
  NavigateSessionTreeResult,
  SessionMessageDeliveryMode,
  SessionMessageInput,
  SessionQueuedMessage,
  SessionTreeNodeSnapshot,
  SessionTreeSnapshot,
} from "@pi-gui/session-driver/types";
import type {
  CreateSessionOptions,
  ExtensionFlagValues,
  ForkSessionOptions,
  ForkSessionResult,
  HostUiRequest,
  HostUiResponse,
  SessionConfig,
  SessionDriverEvent,
  SessionEventListener,
  SessionModelSelection,
  SessionRef,
  SessionRunOutcome,
  SessionPlanLimits,
  SessionSnapshot,
  SessionUsageSnapshot,
  SessionSchemaInfo,
  SessionStatus,
  SessionTranscriptCustomMessage,
  SessionTranscriptItem,
  SessionTranscriptMessage,
  Unsubscribe,
  WorkspaceId,
  WorkspaceRef,
} from "@pi-gui/session-driver";
import type { RuntimeCommandRecord } from "@pi-gui/session-driver/runtime-types";
import { isMissingFileError, JsonCatalogStore } from "@pi-gui/catalogs/node";
import type { SessionFileCatalogStorage } from "@pi-gui/catalogs";
import { sessionKey } from "@pi-gui/session-driver";
import { describeModelRefusal } from "./account-models.js";
import {
  buildSessionSchemaInfo,
  readSessionFileId,
  readSessionFileSchemaVersion,
} from "./session-schema.js";
import {
  gatedBuiltinExtensions,
  type BuiltinExtension,
  type BuiltinExtensionEnabled,
} from "./builtin-extensions.js";
import { piAddonExtensions } from "./pi-addon-extensions.js";
import {
  acquireLeaseFile,
  currentLeaseIdentity,
  defaultIsPidAlive,
  DEFAULT_LEASE_HEARTBEAT_MS,
  DEFAULT_LEASE_TTL_MS,
  type LeaseIdentity,
  type LeaseStalenessOptions,
  isSameHolder,
  readLeaseSnapshot,
  refreshLeaseFile,
  releaseLeaseFile,
  sessionLeasePath,
  SessionLeasedError,
} from "./session-lease.js";
import { currentMachineId } from "./machine-id.js";
import {
  applyHostUiRequestToExtensionUiState,
  createEmptyExtensionUiState,
  type ExtensionUiState,
} from "./extension-ui-state.js";
import {
  createUnsupportedHostUiError,
  parseUnsupportedHostUiErrorMessage,
} from "./unsupported-host-ui.js";
import { normalizeRuntimeCommandName, skillCommandName } from "./runtime-command-utils.js";
import {
  buildSnapshot,
  chainRecoveringEventQueue,
  createWorkspaceRef,
  deriveSessionConfig,
  deriveWorkspaceTitle,
  determineRunOutcome,
  displayMessagesFromSession,
  extractPreview,
  injectFileAttachmentPreamble,
  isExtensionCardEntry,
  isExtensionPinEntry,
  messageText,
  nowIso,
  persistedToolOutput,
  previewFromSessionInfo,
  shouldPersistSnapshotForAgentEvent,
  shouldTailFromDisk,
  singleFlight,
  titleFromSessionInfo,
  toSessionErrorInfo,
  transcriptFromMessages,
  transcriptFromSession as buildTranscript,
  transcriptItemFromCardEntry,
  transcriptItemFromPinEntry,
  customMessageTranscriptItem,
  isHiddenCustomMessage,
  lastRunOutcome,
  sessionRunOutcome,
  newestReplyEntryId,
  truncate,
  workspaceToRef,
  type RunOutcome,
} from "./session-supervisor-utils.js";
import { forcePersistPiSession } from "./compat/pi-session-persistence.js";
import { createTurnCaptureExtension } from "./turn-capture.js";
import { createTranscriptIdentityExtension } from "./transcript-identity.js";
import { createPlanLimitsExtension, readSessionUsage } from "./session-usage.js";
import {
  createDesktopExtensionBridge,
  type PiDesktopExtensionObserver,
} from "./desktop-extension-bridge.js";
import {
  createAgentSessionRuntimeWithNpmFallback,
  type PiCreateAgentSessionOptions,
  type PiModelInfo,
} from "./npm-package-fallback.js";

type RuntimeModel = NonNullable<ReturnType<ModelRuntime["getModel"]>>;

function requireModel(modelRuntime: ModelRuntime, provider: string, modelId: string): RuntimeModel {
  const model = modelRuntime.getModel(provider, modelId);
  if (!model) {
    throw new Error(`Unknown model ${provider}:${modelId}`);
  }
  return model;
}

function requireSelectedModel(registry: ModelRuntime, model: { provider: string; id: string }) {
  const selected = requireModel(registry, model.provider, model.id);
  if (!registry.hasConfiguredAuth(model.provider))
    throw new Error("The selected model requires authentication.");
  return selected;
}

/**
 * Resolve a model against a live session's runtime.
 *
 * The runtime was built when the session was created, so a provider added since
 * then — a custom provider set up in Settings, say — is not in it yet. Refreshing
 * on a miss reloads `models.json` and reapplies the session's own extension
 * registrations, which is what makes a freshly added model selectable without
 * reopening the session.
 */
async function requireSessionModel(
  modelRuntime: ModelRuntime,
  provider: string,
  modelId: string,
): Promise<RuntimeModel> {
  const model = modelRuntime.getModel(provider, modelId);
  if (model) {
    return model;
  }
  await modelRuntime.refresh({ allowNetwork: false });
  return requireModel(modelRuntime, provider, modelId);
}

export interface PiSdkDriverOptions {
  readonly catalogFilePath?: string;
  /** Existing owner for catalog state. Takes precedence over catalogFilePath when provided. */
  readonly catalogStorage?: SessionFileCatalogStorage;
  readonly createAgentSessionRuntimeImpl?: (
    options?: PiCreateAgentSessionOptions,
  ) => Promise<AgentSessionRuntime>;
  readonly agentDir?: string;
  readonly readMachineId?: () => Promise<string | undefined>;
  readonly builtinExtensions?: readonly BuiltinExtension[];
  /** Opens MCP sign-in pages; pi opens the platform browser when omitted. */
  readonly openUrl?: (url: string) => void;
  /** Read each time a session loads or reloads its extensions; defaults to enabled. */
  readonly isBuiltinExtensionEnabled?: BuiltinExtensionEnabled;
  /**
   * Flag values a session started with, re-applied whenever its closed pi session
   * reopens, since pi reads flags only when it loads extensions.
   */
  readonly extensionFlagValuesForSession?: (
    sessionRef: SessionRef,
  ) => ExtensionFlagValues | undefined;
  readonly desktopExtensions?: PiDesktopExtensionObserver;
  readonly onTurnCaptureBoundary?: import("@pi-gui/session-driver").TurnCaptureObserver;
  readonly turnCaptureTimeoutMs?: number;
  readonly generateThreadTitleOverride?: (
    workspace: WorkspaceRef,
    options: import("./thread-title-generator.js").GenerateThreadTitleOptions,
  ) => Promise<string | null | undefined>;
}

export interface SyncWorkspaceResult {
  readonly workspace: WorkspaceRef;
  readonly sessions: SessionCatalogSnapshot["sessions"];
}

/** A send as the supervisor runs it; only a direct send revives an archived thread. */
type SendInput = SessionMessageInput & { readonly revivesArchived?: boolean };

interface ArchiveIntent {
  readonly workspaceId: WorkspaceId;
  readonly archivedAt: string | undefined;
  // An open can publish the requested state before the catalog answers.
  adopted?: {
    // A replacement needs rollback too, but never inherits the old shutdown.
    replacement: boolean;
    session: AgentSession;
    sessionFile: string;
    previous: string | undefined;
    metadataOnly: boolean;
  };
}

interface RetiredModelChoice extends SessionModelSelection {
  checkFile(manager: SessionManager): Promise<void>;
}

interface ManagedSessionRecord {
  ref: SessionRef;
  workspace: WorkspaceRef;
  title: string;
  runtime: AgentSessionRuntime | undefined;
  session: AgentSession | undefined;
  sessionFile: string | undefined;
  /** An existing catalog file. Replaced on write so delayed archive reads cannot win. */
  catalogBinding?: { file: string; allowIndex?: boolean } | undefined;
  /** Ordinary metadata writes must not supersede an explicit archive or restore. */
  archiveWrite?: { before: string | undefined };
  /** A second guarded archive must never save a tentative timestamp for rollback. */
  idleArchivePending?: boolean;
  status: SessionStatus;
  updatedAt: string;
  archivedAt: string | undefined;
  preview: string | undefined;
  config: SessionConfig | undefined;
  runningRunId: string | undefined;
  cancellationRequested: boolean;
  /** Changes before awaiting Pi's abort, including when Stop races a queued write. */
  queueStop?: { pending: Set<symbol> };
  /** A prompt is in Pi's pre-run steps (input handlers, auth, before_agent_start). */
  promptStarting: boolean;
  /**
   * Stop arrived before Pi started its run (input handlers, auth), where Pi's abort is a
   * no-op; abort at agent_start. From before_agent_start on, Pi handles the abort itself.
   */
  abortOnRunStart: boolean;
  pendingRunOutcome: RunOutcome | undefined;
  /**
   * The newest reply entry when pi settled a run it reports aborted; cleared when the next
   * run starts. Saved in the session catalog so it survives a restart.
   */
  stoppedReplyId: string | undefined;
  /**
   * pi started a run (agent_start) and has not published agent_settled yet. A Stop can end
   * the visible run first, while extension agent_settled handlers still run.
   */
  runAwaitingSettle: boolean;
  /** The user stopped the run in runAwaitingSettle; only its agent_settled clears this. */
  stopBeforeSettle: boolean;
  queuedMessages: SessionQueuedMessage[];
  /** Taken off the queue to start a turn; shown in the transcript when pi starts it. */
  startingQueuedMessage: SessionQueuedMessage | undefined;
  queuedStartScheduled: boolean;
  /** The latest rebuild of pi's queue from queuedMessages (see changeQueue). */
  piQueueSync: Promise<void>;
  /** An idle point arrived while a start was scheduled; check again when it finishes. */
  queuedStartRecheck: boolean;
  /** Sends accepted but still awaiting reload settlement, before promptStarting is set. */
  sendsSettling: number;
  /** Queue changes accepted but not yet applied (see queueStep). */
  queueStepsPending: number;
  /**
   * Queued messages that already started. The app's list can still hold one for a moment, and a
   * queue change sent from it must not queue it again.
   */
  startedQueuedMessageIds: Set<string>;
  /** Every queued message id this record accepted, so a late edit is not taken for a send. */
  acceptedQueuedMessageIds: Set<string>;
  /** Starting a queued message failed; it waits for the person's next send or queue change. */
  queuedStartFailed: boolean;
  closed: boolean;
  manualClose?: number;
  metadataOnly?: boolean;
  archiveShutdown?: Promise<void>;
  retiredOutcome?: SessionRunOutcome | undefined;
  retiredSelection?: {
    legacyArchive: boolean;
    catalogRead?: object;
    model?: { provider: string; id: string };
    thinkingLevel: AgentSession["thinkingLevel"];
    tools: ReadonlySet<string>;
    leaf: string | null;
    branch?: string | null;
  };
  runtimeMutations: number;
  listeners: Set<SessionEventListener>;
  eventQueue: Promise<void>;
  eventSnapshotWrite?: Promise<void>;
  unsubscribeAgent: (() => void) | undefined;
  pendingHostUiRequests: Map<
    string,
    {
      resolve: (response: HostUiResponse) => void;
      reject: (error: Error) => void;
    }
  >;
  extensionUiState: ExtensionUiState;
  /** Load diagnostics reported before anyone subscribed; the first subscriber receives them. */
  undeliveredLoadNotices: NotifyHostUiRequest[];
  bindingExtensions: boolean;
  sessionCommands: RuntimeCommandRecord[];
  /** Context, cache and usage read from pi at the last turn boundary. */
  usage: SessionUsageSnapshot | undefined;
  /** Path of the lease file this record currently holds, if any. */
  leasePath: string | undefined;
  /** mtime (epoch ms) of the JSONL last reconciled into the served transcript. */
  transcriptDiskMtimeMs: number | undefined;
  /** Custom message entries already sent as live transcript items. */
  appendedCustomEntryIds: Set<string>;
  /** A reload asked for while a turn or compaction ran; it runs once the session is idle. */
  reloadPending: boolean;
  /** The reload running now, and any queued behind it; reloads of one session never overlap. */
  reloadInFlight: Promise<void> | undefined;
  /** Extension commands (such as `/mcp login`) still running; a reload would end them. */
  extensionCommandsRunning: number;
}

type NotifyHostUiRequest = Extract<
  Extract<SessionDriverEvent, { type: "hostUiRequest" }>["request"],
  { kind: "notify" }
>;

interface RegisteredCommandAdapter {
  readonly name: string;
  readonly invocationName?: string;
  readonly description?: string;
  readonly sourceInfo?: RuntimeCommandRecord["sourceInfo"];
  readonly extensionPath?: string;
}

interface PromptTemplateAdapter {
  readonly name: string;
  readonly description?: string;
  readonly sourceInfo?: RuntimeCommandRecord["sourceInfo"];
  readonly filePath?: string;
}

const NEW_THREAD_PLACEHOLDER_TITLE = "New thread";

interface SkillAdapter {
  readonly name: string;
  readonly description: string;
  readonly sourceInfo?: RuntimeCommandRecord["sourceInfo"];
  readonly filePath?: string;
  readonly source?: string;
}

export class SessionSupervisor {
  /**
   * Sessions whose last stopped-run mark write failed: the catalog may be missing a Stop,
   * so the guarded archive refuses them until a later write for the session succeeds.
   */
  private readonly failedStopMarkWrites = new Set<string>();
  /** Each session's latest stopped-run mark write still in flight; the archive waits on it. */
  private readonly stopMarkWrites = new Map<string, Promise<void>>();
  private readonly catalogs: SessionFileCatalogStorage;
  private readonly createAgentSessionRuntimeImpl: (
    options?: PiCreateAgentSessionOptions,
  ) => Promise<AgentSessionRuntime>;
  private readonly agentDir: string | undefined;
  private readonly builtinExtensions: readonly InlineExtension[];
  private readonly piAddons: readonly InlineExtension[];
  private readonly desktopExtensions: PiDesktopExtensionObserver | undefined;
  private readonly extensionFlagValuesForSession: PiSdkDriverOptions["extensionFlagValuesForSession"];
  private readonly onTurnCaptureBoundary: PiSdkDriverOptions["onTurnCaptureBoundary"];
  private readonly turnCaptureTimeoutMs: number | undefined;
  private readonly records = new Map<string, ManagedSessionRecord>();
  /** Latest plan limits a provider reported, shared by every session on that provider. */
  private readonly planLimitsByProvider = new Map<string, SessionPlanLimits>();
  private readonly workspaceRuntimeWork = new Map<WorkspaceId, Set<Promise<void>>>();
  // A shutdown hook may outlive the record's presence in the catalog.
  // Keep the original file locked until the actual runtime has finished.
  private readonly retiring = new Set<ManagedSessionRecord>();
  // Only the runtime which saw this archive may retire after the last write.
  private readonly deferredRetirements = new WeakMap<
    AgentSession,
    { archivedAt: string; reason: "archive" | "metadata" }
  >();
  // The catalog commit is shorter than removal. During its reversible drain
  // a new question still belongs to the user and can prevent removal.
  private readonly deletingWorkspaces = new Map<WorkspaceId, Promise<void>>();
  private readonly workspaceRemovals = new Map<WorkspaceId, Promise<void>>();
  private readonly resolvingWorkspacePaths = new Set<Set<WorkspaceId>>();
  /** An explicit restore (undefined) also overrides a stale catalog read. */
  private readonly openingArchiveStates = new Map<string, ArchiveIntent | undefined>();
  /** A value copied into memory on cold open is not yet a committed write. */
  private readonly coldArchiveWrites = new Map<string, ArchiveIntent>();
  private readonly ensureRecordInFlight = new Map<string, Promise<ManagedSessionRecord>>();
  private readonly switchingRetired = new Map<ManagedSessionRecord, number>();
  // An explicit replacement model is private to the operation selecting it.
  private readonly choosingRetiredModel = new Set<string>();
  /** Preserve invocation order so stale touches cannot undo a later rename or removal. */
  private readonly workspaceMutationQueues = new Map<WorkspaceId, Promise<void>>();
  private readonly readMachineId: () => Promise<string | undefined>;
  private leaseIdentity: Promise<LeaseIdentity> | undefined;
  private readonly heldLeasePaths = new Set<string>();
  private readonly leaseWork = new Set<Promise<unknown>>();
  private leasesClosed = false;
  private readonly leaseTtlMs = DEFAULT_LEASE_TTL_MS;
  private readonly isPidAlive = defaultIsPidAlive;
  private leaseHeartbeat: ReturnType<typeof setInterval> | undefined;

  constructor(options: PiSdkDriverOptions = {}) {
    this.catalogs =
      options.catalogStorage ??
      (options.catalogFilePath
        ? new JsonCatalogStore({ catalogFilePath: options.catalogFilePath })
        : new JsonCatalogStore());
    this.createAgentSessionRuntimeImpl =
      options.createAgentSessionRuntimeImpl ?? createAgentSessionRuntimeWithNpmFallback;
    this.builtinExtensions = gatedBuiltinExtensions(
      options.builtinExtensions ?? [],
      options.isBuiltinExtensionEnabled ?? (() => true),
    );
    this.piAddons = piAddonExtensions(options.openUrl ? { openUrl: options.openUrl } : {});
    this.desktopExtensions = options.desktopExtensions;
    this.extensionFlagValuesForSession = options.extensionFlagValuesForSession;
    this.onTurnCaptureBoundary = options.onTurnCaptureBoundary;
    this.turnCaptureTimeoutMs = options.turnCaptureTimeoutMs;
    this.agentDir = options.agentDir;
    this.readMachineId = options.readMachineId ?? currentMachineId;
  }

  /**
   * Options every session creation shares.
   *
   * Deliberately no `modelRuntime`: letting `createAgentSessionServices` build
   * one per session keeps it cwd-bound, so it holds exactly the extension
   * providers registered for this workspace and cannot pick up another open
   * workspace's endpoint or credentials for the same provider id.
   */
  private baseCreateOptions(
    workspace: WorkspaceRef,
    sessionManager: SessionManager,
    extensionFlagValues: ExtensionFlagValues | undefined,
  ): PiCreateAgentSessionOptions {
    const createOptions: PiCreateAgentSessionOptions = {
      cwd: workspace.path,
      sessionManager,
      prepareResume: async (manager, registry) => {
        const file = manager.getSessionFile();
        if (!file) throw new Error("Cannot switch to a thread without a session file.");
        const target = this.switchTarget(workspace.workspaceId, file, manager.getSessionId());
        if (!target) return;
        await this.checkRetiredSwitch(target, file, manager);
        const initial = reopenSelection(manager, target.retiredSelection);
        if (!initial) return { rejectFallback: true };
        if (initial.model)
          return {
            model: requireSelectedModel(registry, initial.model),
            thinkingLevel: initial.thinkingLevel,
          };
      },
      ...(extensionFlagValues && Object.keys(extensionFlagValues).length > 0
        ? { extensionFlagValues: new Map(Object.entries(extensionFlagValues)) }
        : {}),
      resourceLoaderOptions: {
        extensionFactories: [
          ...this.piAddons,
          ...this.builtinExtensions,
          {
            name: "pi-gui-plan-limits",
            hidden: true,
            factory: createPlanLimitsExtension({
              onPlanLimits: (limits) => this.planLimitsByProvider.set(limits.provider, limits),
            }),
          },
          {
            name: "pi-gui-transcript-identity",
            hidden: true,
            factory: createTranscriptIdentityExtension({
              workspace,
              onPersisted: (sessionRef, sourceMessageId) => {
                const record = this.records.get(sessionKey(sessionRef));
                if (!record) return;
                this.queueDriverEvents(
                  record,
                  [
                    {
                      type: "assistantMessagePersisted",
                      sessionRef,
                      timestamp: nowIso(),
                      sourceMessageId,
                      ...(record.runningRunId ? { runId: record.runningRunId } : {}),
                    },
                  ],
                  { persistSnapshot: false },
                );
              },
            }),
          },
          ...(this.onTurnCaptureBoundary
            ? [
                {
                  name: "pi-gui-turn-capture",
                  hidden: true,
                  factory: createTurnCaptureExtension({
                    workspace,
                    observer: this.onTurnCaptureBoundary,
                    timeoutMs: this.turnCaptureTimeoutMs,
                    getRunId: (sessionId) => {
                      const record = this.records.get(
                        sessionKey({ workspaceId: workspace.workspaceId, sessionId }),
                      );
                      return record
                        ? (record.runningRunId ??= crypto.randomUUID())
                        : crypto.randomUUID();
                    },
                    isCancelled: (sessionId) =>
                      this.records.get(
                        sessionKey({ workspaceId: workspace.workspaceId, sessionId }),
                      )?.cancellationRequested ?? false,
                    isInterrupted: (sessionId) =>
                      this.records.get(
                        sessionKey({ workspaceId: workspace.workspaceId, sessionId }),
                      )?.closed ?? true,
                  }),
                },
              ]
            : []),
        ],
      },
      ...(this.agentDir ? { agentDir: this.agentDir } : {}),
    };
    if (!this.desktopExtensions) return createOptions;
    return {
      ...createOptions,
      resourceLoaderOptions: createDesktopExtensionBridge({
        workspace,
        observer: this.desktopExtensions,
      }).mergeResourceLoaderOptions(createOptions.resourceLoaderOptions ?? {}),
    };
  }

  listWorkspaces(): Promise<WorkspaceCatalogSnapshot> {
    return this.catalogs.workspaces.listWorkspaces();
  }

  async listSessions(workspaceId?: WorkspaceId): Promise<SessionCatalogSnapshot> {
    // Another supervisor can restore a thread whose subscription survived
    // retirement. Only the latest listing for this retirement can refresh
    // its archive flag. Listing alone must never start tools.
    const read = {};
    for (const [key, record] of this.records) {
      if (
        record.retiredSelection &&
        record.closed &&
        (!workspaceId || record.ref.workspaceId === workspaceId) &&
        !this.coldArchiveWrites.has(key)
      )
        record.retiredSelection.catalogRead = read;
    }
    const snapshot = await this.catalogs.sessions.listSessions(workspaceId);
    for (const row of snapshot.sessions) {
      const record = this.records.get(sessionKey(row.sessionRef));
      if (
        record?.retiredSelection?.catalogRead === read &&
        record.closed &&
        row.sessionFilePath &&
        record.sessionFile === row.sessionFilePath
      )
        record.archivedAt = row.archivedAt;
    }
    return snapshot;
  }

  async registerWorkspace(path: string, displayName?: string): Promise<WorkspaceRef> {
    return this.withRegisteredWorkspace(path, displayName, (workspace) => workspace);
  }

  async syncWorkspace(path: string, displayName?: string): Promise<SyncWorkspaceResult> {
    return this.withRegisteredWorkspace(path, displayName, (workspace) =>
      this.syncWorkspaceNow(workspace),
    );
  }

  private async withRegisteredWorkspace<T>(
    path: string,
    displayName: string | undefined,
    registered: (workspace: WorkspaceRef) => T | Promise<T>,
  ): Promise<T> {
    // Aliases hide the workspace ID until realpath returns. Remember only removals
    // overlapping this lookup, then enqueue registration before dropping the guard.
    const removals = new Set(this.workspaceRemovals.keys());
    this.resolvingWorkspacePaths.add(removals);
    try {
      const workspace = await createCanonicalWorkspaceRef(path, displayName);
      this.assertWorkspaceAvailable(workspace.workspaceId, removals);
      return this.runWorkspaceMutation(workspace.workspaceId, async () => {
        await this.registerWorkspaceRefNow(workspace);
        return registered(workspace);
      });
    } finally {
      this.resolvingWorkspacePaths.delete(removals);
    }
  }

  private async syncWorkspaceNow(workspace: WorkspaceRef): Promise<SyncWorkspaceResult> {
    const infos = await SessionManager.list(workspace.path);
    const existingSessions = (await this.catalogs.sessions.listSessions(workspace.workspaceId))
      .sessions;
    // A bulk refresh would publish an open's provisional archive choice or
    // overwrite the eventual answer with the old one. Serve the committed
    // list for this refresh without waiting on a possibly reentrant writer.
    for (const intent of this.coldArchiveWrites.values()) {
      if (intent.workspaceId === workspace.workspaceId && intent.adopted)
        return { workspace, sessions: existingSessions };
    }
    const existingByKey = new Map(
      existingSessions.map((session) => [sessionKey(session.sessionRef), session]),
    );
    const nextEntries = infos.map((info) =>
      this.sessionEntryFromInfo(
        workspace,
        info,
        this.records.get(sessionKey({ workspaceId: workspace.workspaceId, sessionId: info.id })),
        existingByKey.get(sessionKey({ workspaceId: workspace.workspaceId, sessionId: info.id })),
      ),
    );
    const discoveredKeys = new Set(nextEntries.map((entry) => sessionKey(entry.sessionRef)));
    const preservedEntries = (
      await Promise.all(
        existingSessions.map(async (session) => {
          const key = sessionKey(session.sessionRef);
          if (discoveredKeys.has(key)) {
            return undefined;
          }

          const sessionFilePath =
            session.sessionFilePath ?? (await this.catalogs.getSessionFile(session.sessionRef));
          if (!sessionFilePath) {
            return undefined;
          }

          try {
            await access(sessionFilePath);
          } catch (error) {
            // Only a confirmed missing file may drop a session. Transient
            // failures (unmounted volume, permissions) must not delete state.
            if (isMissingFileError(error)) {
              return undefined;
            }
          }

          const record = this.records.get(key);
          const runtimeSnapshot =
            record && record.session && !record.closed ? buildSnapshot(record) : undefined;
          return {
            ...session,
            sessionFilePath,
            status: runtimeSnapshot?.status ?? ("idle" as const),
          };
        }),
      )
    ).filter((session): session is NonNullable<typeof session> => Boolean(session));
    const preservedKeys = new Set(preservedEntries.map((entry) => sessionKey(entry.sessionRef)));
    const mergedEntries = [...nextEntries, ...preservedEntries];
    const nextSessionFiles = Object.fromEntries<string>([
      ...nextEntries.map((entry, index): [string, string] => [
        sessionKey(entry.sessionRef),
        infos[index]?.path ?? "",
      ]),
      ...preservedEntries.map((entry): [string, string] => [
        sessionKey(entry.sessionRef),
        entry.sessionFilePath ?? "",
      ]),
    ]);

    await this.catalogs.replaceWorkspaceSessions(
      workspace.workspaceId,
      mergedEntries,
      nextSessionFiles,
    );
    for (const session of existingSessions) {
      const key = sessionKey(session.sessionRef);
      if (discoveredKeys.has(key) || preservedKeys.has(key)) {
        continue;
      }

      await this.catalogs.sessions.deleteSession(session.sessionRef);
      const record = this.records.get(key);
      if (!record) {
        continue;
      }

      record.unsubscribeAgent?.();
      record.unsubscribeAgent = undefined;
      record.listeners.clear();
      await this.disposeRecordRuntimeSafely(record);
      this.records.delete(key);
    }

    return {
      workspace,
      sessions: (await this.catalogs.sessions.listSessions(workspace.workspaceId)).sessions,
    };
  }

  /**
   * Re-scan a workspace's pi session directory from disk and reconcile the
   * catalog. Thin wrapper over syncWorkspace keyed by workspaceId, for
   * window-focus / external-change reconcile. Returns undefined if the
   * workspace is no longer tracked.
   */
  async reconcileWorkspace(workspaceId: WorkspaceId): Promise<SyncWorkspaceResult | undefined> {
    this.assertWorkspaceAvailable(workspaceId);
    return this.runWorkspaceMutation(workspaceId, async () => {
      const workspace = await this.touchWorkspaceNow(workspaceId);
      return workspace ? this.syncWorkspaceNow(workspaceToRef(workspace)) : undefined;
    });
  }

  /**
   * Best-effort absolute path of a session's pi `.jsonl` file. Used by the app
   * layer to stat the selected session on window focus and only reload the
   * transcript when the on-disk file actually changed.
   */
  getSessionFilePath(sessionRef: SessionRef): Promise<string | undefined> {
    return this.resolveSessionFilePath(sessionRef);
  }

  async renameWorkspace(workspaceId: WorkspaceId, displayName: string): Promise<void> {
    this.assertWorkspaceAvailable(workspaceId);
    await this.runWorkspaceMutation(workspaceId, async () => {
      const existing = await this.catalogs.workspaces.getWorkspace(workspaceId);
      if (!existing) {
        throw new Error(`Unknown workspace: ${workspaceId}`);
      }

      const nextWorkspace = await createCanonicalWorkspaceRef(
        existing.path,
        displayName.trim() || undefined,
      );
      await this.registerWorkspaceRefNow(nextWorkspace);

      for (const record of this.records.values()) {
        if (record.workspace.workspaceId === workspaceId) {
          record.workspace = nextWorkspace;
        }
      }
    });
  }

  // Check public entry points, not the mutation queue. Loads accepted before
  // removal still need that queue to finish their own registration and touches.
  private assertWorkspaceAvailable(
    workspaceId: WorkspaceId,
    removalsDuringLookup?: ReadonlySet<WorkspaceId>,
  ): void {
    if (this.workspaceRemovals.has(workspaceId) || removalsDuringLookup?.has(workspaceId)) {
      throw new Error(`Workspace ${workspaceId} is being removed.`);
    }
  }

  private async trackRuntimeWork<T>(workspaceId: WorkspaceId, load: () => Promise<T>): Promise<T> {
    this.assertWorkspaceAvailable(workspaceId);
    const loads = this.workspaceRuntimeWork.get(workspaceId) ?? new Set<Promise<void>>();
    this.workspaceRuntimeWork.set(workspaceId, loads);
    // A synchronous loader callback may itself start removal. Register the drain
    // first, then start the operation immediately to keep workspace queue order.
    let finish!: () => void;
    const loading = new Promise<void>((resolve) => {
      finish = resolve;
    });
    loads.add(loading);
    try {
      return await load();
    } finally {
      finish();
      loads.delete(loading);
      if (!loads.size) this.workspaceRuntimeWork.delete(workspaceId);
    }
  }

  async removeWorkspace(workspaceId: WorkspaceId): Promise<void> {
    return singleFlight(this.workspaceRemovals, workspaceId, async () => {
      for (const removals of this.resolvingWorkspacePaths) removals.add(workspaceId);
      // A load can still need the workspace queue to register or touch the folder.
      // Drain outside that queue, with new loads barred, including uncatalogued creates.
      const checkQuestions = () => {
        for (const record of this.records.values()) {
          if (record.ref.workspaceId === workspaceId && record.pendingHostUiRequests.size > 0)
            throw new Error("Finish the open question before removing this folder.");
        }
      };
      checkQuestions();
      const loads = this.workspaceRuntimeWork.get(workspaceId);
      // Only bound the wait before committing. A timed-out removal must never
      // later delete a workspace, or untrack the original startup operation.
      if (loads)
        await waitForShutdown(Promise.all(loads), "The folder is still busy. Try again shortly.");
      await this.runWorkspaceMutation(workspaceId, async () => {
        checkQuestions();
        const deleting = Promise.resolve().then(() =>
          this.catalogs.workspaces.deleteWorkspace(workspaceId),
        );
        this.deletingWorkspaces.set(workspaceId, deleting);
        try {
          await deleting;
        } finally {
          this.deletingWorkspaces.delete(workspaceId);
        }
        // Only a committed deletion can supersede a pending archive or restore.
        for (const [key, intent] of this.coldArchiveWrites) {
          if (intent.workspaceId === workspaceId) this.coldArchiveWrites.delete(key);
        }
        const removed: ManagedSessionRecord[] = [];
        for (const [key, record] of this.records) {
          if (record.ref.workspaceId !== workspaceId) continue;
          record.closed = true;
          record.unsubscribeAgent?.();
          record.unsubscribeAgent = undefined;
          record.listeners.clear();
          this.records.delete(key);
          removed.push(record);
        }
        await Promise.all(removed.map((record) => this.disposeRecordRuntimeSafely(record)));
      });
    });
  }

  async getTranscript(sessionRef: SessionRef): Promise<SessionTranscriptItem[]> {
    const key = sessionKey(sessionRef);
    const record = this.records.get(key);
    if (record && record.session && !record.closed) {
      const { session, sessionFile } = record;
      const diskMtimeMs = session.isStreaming ? undefined : await this.statMtimeMs(sessionFile);
      // The stat may outlive the runtime (archive) or even its record (rebind).
      if (
        record.closed ||
        record.session !== session ||
        record.sessionFile !== sessionFile ||
        this.records.get(key) !== record
      ) {
        return this.readTranscriptFromDisk(sessionRef);
      }
      const tail = shouldTailFromDisk({
        isStreaming: session.isStreaming,
        diskMtimeMs,
        baselineMtimeMs: record.transcriptDiskMtimeMs,
      });
      if (tail) {
        record.transcriptDiskMtimeMs = diskMtimeMs;
        return this.readTranscriptFromDisk(sessionRef);
      }
      return buildTranscript(session.sessionManager, record.updatedAt);
    }
    return this.readTranscriptFromDisk(sessionRef);
  }

  /**
   * Build a transcript straight from the session's JSONL file without binding
   * an agent runtime. Pi's file is the source of truth for closed sessions, so
   * this can never serve a stale view.
   */
  private async readTranscriptFromDisk(sessionRef: SessionRef): Promise<SessionTranscriptItem[]> {
    // Opening can consume the retired selection during either lookup. Pin
    // only an explicit branch, leaving ordinary live disk-tail reads alone.
    const record = this.records.get(sessionKey(sessionRef));
    const selection = record?.retiredSelection;
    const retainedFile = record?.sessionFile;
    const sessionEntry = await this.catalogs.sessions.getSession(sessionRef);
    const sessionFile = await this.resolveSessionFilePath(sessionRef, sessionEntry);
    if (selection && sessionFile) {
      if (sessionFile !== retainedFile)
        throw new Error("The archived thread changed in the catalog.");
      await verifyRetiredFile(sessionRef, sessionFile);
    }
    const transcriptFromSession = (manager: SessionManager, updatedAt?: string) => {
      if (selection) this.restoreSelection(sessionRef, manager, selection);
      return buildTranscript(manager, updatedAt);
    };
    if (!sessionFile) {
      throw new Error(`Session ${sessionKey(sessionRef)} has no tracked session file.`);
    }

    const sessionManager = SessionManager.open(sessionFile);
    return transcriptFromSession(sessionManager, sessionEntry?.updatedAt);
  }

  private restoreSelection(
    ref: SessionRef,
    manager: SessionManager,
    selection: NonNullable<ManagedSessionRecord["retiredSelection"]>,
  ): void {
    if (manager.getSessionId() !== ref.sessionId)
      throw new Error("The archived thread is missing or has changed on disk.");
    if (selection.branch !== undefined) this.restoreBranch(ref, manager, selection.branch);
  }

  private prepareReopen(
    options: PiCreateAgentSessionOptions,
    ref: SessionRef,
    selection: ManagedSessionRecord["retiredSelection"],
  ) {
    const { sessionManager } = options;
    if (!sessionManager) throw new Error("Cannot reopen a thread without a session manager.");
    if (selection) this.restoreSelection(ref, sessionManager, selection);
    return { ...options, sessionManager };
  }

  // Pi opens at the last appended entry. Merely navigating to an earlier
  // branch doesn't append anything, so restore that pointer before building context.
  private restoreBranch(
    ref: SessionRef,
    manager: SessionManager,
    branch = this.records.get(sessionKey(ref))?.retiredSelection?.branch,
  ): void {
    if (branch === null) manager.resetLeaf();
    else if (branch !== undefined) manager.branch(branch);
  }

  private async resolveSessionFilePath(
    sessionRef: SessionRef,
    sessionEntry?: SessionCatalogSnapshot["sessions"][number],
  ): Promise<string | undefined> {
    const entry = sessionEntry ?? (await this.catalogs.sessions.getSession(sessionRef));
    return (
      entry?.sessionFilePath ??
      (await this.catalogs.getSessionFile(sessionRef)) ??
      (await this.findSessionFileOnDisk(sessionRef))
    );
  }

  /**
   * Report whether a session file was written by a newer pi than the bundled
   * runtime (which would silently drop content the runtime can't parse). Cheap:
   * live sessions read the already-parsed header; closed sessions read only the
   * file's first line. Additive and read-only — no behavior change for
   * current/older sessions. See {@link SessionSchemaInfo} for field names.
   */
  async getSessionSchemaInfo(sessionRef: SessionRef): Promise<SessionSchemaInfo> {
    const record = this.records.get(sessionKey(sessionRef));
    if (record?.session && !record.closed) {
      const version = record.session.sessionManager.getHeader()?.version;
      return buildSessionSchemaInfo(typeof version === "number" ? version : undefined);
    }

    const sessionFile = await this.resolveSessionFilePath(sessionRef);
    if (!sessionFile) {
      return buildSessionSchemaInfo(undefined);
    }
    return buildSessionSchemaInfo(await readSessionFileSchemaVersion(sessionFile));
  }

  private async findSessionFileOnDisk(sessionRef: SessionRef): Promise<string | undefined> {
    const workspace = await this.catalogs.workspaces.getWorkspace(sessionRef.workspaceId);
    if (!workspace) {
      return undefined;
    }
    const infos = await SessionManager.list(workspace.path);
    return infos.find((info) => info.id === sessionRef.sessionId)?.path;
  }

  needsReopenAfterRestore(sessionRef: SessionRef): boolean {
    const record = this.records.get(sessionKey(sessionRef));
    return !!record?.retiredSelection && !record.archivedAt && record.closed && !record.session;
  }

  async getSessionCommands(sessionRef: SessionRef): Promise<readonly RuntimeCommandRecord[]> {
    // Both archive and restore notify subscribers. Neither selects the thread.
    const cached = this.records.get(sessionKey(sessionRef));
    if ((cached?.archivedAt || cached?.retiredSelection) && !cached.session)
      return cached.sessionCommands;
    const record = await this.ensureRecord(sessionRef);
    return record.sessionCommands;
  }

  async respondToHostUiRequest(sessionRef: SessionRef, response: HostUiResponse): Promise<void> {
    // Only the live runtime that asked can consume a reply. A late reply must
    // never reopen tools or wait for a shutdown hook to complete.
    const record = this.records.get(sessionKey(sessionRef));
    if (!record || record.closed) return;
    const pending = record.pendingHostUiRequests.get(response.requestId);
    if (!pending) {
      return;
    }

    record.pendingHostUiRequests.delete(response.requestId);
    pending.resolve(response);
  }

  async createSession(
    workspace: WorkspaceRef,
    options?: CreateSessionOptions,
  ): Promise<SessionSnapshot> {
    const record = await this.trackRuntimeWork(workspace.workspaceId, () =>
      this.createWorkspaceSession(workspace, options),
    );
    return this.emitOpened(record);
  }

  private async createWorkspaceSession(
    workspace: WorkspaceRef,
    options?: CreateSessionOptions,
  ): Promise<ManagedSessionRecord> {
    await this.registerWorkspaceRef(workspace);

    const initialModel = options?.initialModel;
    const createOptions: PiCreateAgentSessionOptions = {
      ...this.baseCreateOptions(
        workspace,
        SessionManager.create(workspace.path),
        options?.extensionFlagValues,
      ),
      ...(initialModel
        ? {
            resolveInitialModel: (modelRuntime: ModelRuntime) =>
              requireModel(modelRuntime, initialModel.provider, initialModel.modelId),
          }
        : {}),
      ...(options?.initialThinkingLevel
        ? {
            thinkingLevel: options.initialThinkingLevel as NonNullable<
              CreateAgentSessionOptions["thinkingLevel"]
            >,
          }
        : {}),
    };

    const runtime = await this.createAgentSessionRuntimeImpl(createOptions);
    const session = runtime.session;

    const record = this.createRecord(
      workspace,
      runtime,
      options?.title ?? deriveWorkspaceTitle(workspace),
    );
    session.sessionManager.appendSessionInfo(record.title);
    forcePersistPiSession(session.sessionManager);
    record.config = deriveSessionConfig(session.sessionManager);
    const sessionFile = record.sessionFile ?? session.sessionManager.getSessionFile();
    if (sessionFile) {
      record.sessionFile = sessionFile;
      await this.catalogs.setSessionFile(record.ref, sessionFile);
    }

    this.records.set(sessionKey(record.ref), record);
    await this.bindSessionRuntimeOrDispose(record, { initialSnapshot: true });
    return record;
  }

  async validateForkSession(sourceRef: SessionRef, options: ForkSessionOptions): Promise<void> {
    await this.resolveForkSource(sourceRef, options);
  }

  async forkSession(
    sourceRef: SessionRef,
    options: ForkSessionOptions,
  ): Promise<ForkSessionResult> {
    const { record, selectedText } = await this.trackRuntimeWork(
      options.targetWorkspace.workspaceId,
      () => this.forkWorkspaceSession(sourceRef, options),
    );
    const snapshot = await this.emitOpened(record);
    return selectedText === undefined ? { snapshot } : { snapshot, selectedText };
  }

  private async forkWorkspaceSession(sourceRef: SessionRef, options: ForkSessionOptions) {
    const { sourceRecord, sourceFile, branch, selectedEntry } = await this.resolveForkSource(
      sourceRef,
      options,
    );

    const position = options.position ?? "before";
    let targetLeafId: string | undefined;
    let selectedText: string | undefined;
    if (position === "after") {
      const selectedIndex = branch.findIndex((entry) => entry.id === selectedEntry.id);
      if (selectedEntry.message.role === "assistant") {
        // Assistant entries can be followed by tool-result entries that belong
        // to the same visible response. Include those, but stop before the next
        // assistant/user message so forking an earlier response does not keep a
        // later response from the same user turn.
        const nextMessageIndex = branch.findIndex(
          (entry, index) =>
            index > selectedIndex &&
            entry.type === "message" &&
            (entry.message.role === "user" || entry.message.role === "assistant"),
        );
        targetLeafId =
          nextMessageIndex > selectedIndex
            ? (branch[nextMessageIndex - 1]?.id ?? selectedEntry.id)
            : (branch[branch.length - 1]?.id ?? selectedEntry.id);
      } else {
        const nextUserIndex = branch.findIndex(
          (entry, index) =>
            index > selectedIndex && entry.type === "message" && entry.message.role === "user",
        );
        targetLeafId =
          nextUserIndex > selectedIndex
            ? (branch[nextUserIndex - 1]?.id ?? selectedEntry.id)
            : (branch[branch.length - 1]?.id ?? selectedEntry.id);
      }
    } else if (position === "at") {
      targetLeafId = selectedEntry.id;
    } else {
      targetLeafId = selectedEntry.parentId ?? undefined;
      selectedText =
        messageText(selectedEntry.message as unknown as Record<string, unknown>) || undefined;
    }

    const targetWorkspace = options.targetWorkspace;
    await this.registerWorkspaceRef(targetWorkspace);
    const sameWorkspace = resolve(targetWorkspace.path) === resolve(sourceRecord.workspace.path);

    // Build a branched SessionManager containing only the history up to the fork point.
    let branchedManager: SessionManager;
    if (!targetLeafId) {
      // Forking before the first user message: start a fresh empty session in the target.
      branchedManager = SessionManager.create(targetWorkspace.path);
      branchedManager.newSession({ parentSession: sourceFile });
    } else if (sameWorkspace) {
      const opened = SessionManager.open(sourceFile);
      const forkedPath = opened.createBranchedSession(targetLeafId);
      if (!forkedPath) {
        throw new Error(`Failed to create forked session from ${sessionKey(sourceRef)}.`);
      }
      branchedManager = opened;
    } else {
      const forked = SessionManager.forkFrom(sourceFile, targetWorkspace.path);
      const fullForkPath = forked.getSessionFile();
      let forkedPath: string | undefined;
      try {
        forkedPath = forked.createBranchedSession(targetLeafId);
        if (!forkedPath) {
          throw new Error(`Failed to create forked session from ${sessionKey(sourceRef)}.`);
        }
      } catch (error) {
        await removeIntermediateForkSession(fullForkPath, undefined);
        throw error;
      }
      await removeIntermediateForkSession(fullForkPath, forkedPath);
      branchedManager = forked;
    }

    const forkConfig = deriveSessionConfig(branchedManager);
    const forkProvider = forkConfig?.provider;
    const forkModelId = forkConfig?.modelId;
    const createOptions: PiCreateAgentSessionOptions = {
      ...this.baseCreateOptions(targetWorkspace, branchedManager, options.extensionFlagValues),
      ...(forkProvider && forkModelId
        ? {
            // A model the source session used may not exist in the target
            // workspace; fall back to the runtime default rather than failing.
            resolveInitialModel: (modelRuntime: ModelRuntime) =>
              modelRuntime.getModel(forkProvider, forkModelId),
          }
        : {}),
      ...(forkConfig?.thinkingLevel
        ? {
            thinkingLevel: forkConfig.thinkingLevel as NonNullable<
              CreateAgentSessionOptions["thinkingLevel"]
            >,
          }
        : {}),
    };

    const runtime = await this.createAgentSessionRuntimeImpl(createOptions);
    const session = runtime.session;

    const title = options.title ?? sourceRecord.title;
    const record = this.createRecord(targetWorkspace, runtime, title);
    forcePersistPiSession(session.sessionManager);
    record.config = deriveSessionConfig(session.sessionManager);
    const sessionFile = record.sessionFile ?? session.sessionManager.getSessionFile();
    if (sessionFile) {
      record.sessionFile = sessionFile;
      await this.catalogs.setSessionFile(record.ref, sessionFile);
    }

    this.records.set(sessionKey(record.ref), record);
    await this.bindSessionRuntimeOrDispose(record, { initialSnapshot: true });
    return { record, selectedText };
  }

  private async resolveForkSource(
    sourceRef: SessionRef,
    options: ForkSessionOptions,
  ): Promise<{
    readonly sourceRecord: ManagedSessionRecord;
    readonly sourceFile: string;
    readonly branch: readonly SessionBranchEntry[];
    readonly selectedEntry: SessionMessageBranchEntry;
  }> {
    return this.withSessionMetadata(sourceRef, (sourceRecord, sourceManager) => {
      const sourceFile = sourceRecord.sessionFile ?? sourceManager.getSessionFile();
      if (!sourceFile) {
        throw new Error(
          `Session ${sessionKey(sourceRef)} cannot be forked because no session file is tracked.`,
        );
      }

      const branch = sourceManager.getBranch();
      const selectedEntry = resolveForkSourceEntry(
        branch,
        displayMessagesFromSession(sourceManager),
        options,
      );
      if (!selectedEntry) {
        const selector =
          options.sourceMessageId !== undefined
            ? `message ${options.sourceMessageId}`
            : options.sourceMessageIndex !== undefined
              ? `rendered message index ${options.sourceMessageIndex}`
              : `user message index ${options.userMessageIndex}`;
        throw new Error(`Cannot fork session ${sessionKey(sourceRef)}: no ${selector}.`);
      }

      return { sourceRecord, sourceFile, branch, selectedEntry };
    });
  }

  async openSession(sessionRef: SessionRef): Promise<SessionSnapshot> {
    const record = await this.ensureRecord(sessionRef);
    delete record.metadataOnly;
    await this.touchWorkspace(record.workspace.workspaceId);
    return this.emitOpened(record);
  }

  private async emitOpened(record: ManagedSessionRecord): Promise<SessionSnapshot> {
    const snapshot = buildSnapshot(record);
    await this.emit(record, {
      type: "sessionOpened",
      sessionRef: record.ref,
      timestamp: nowIso(),
      snapshot,
    });
    return snapshot;
  }

  async archiveSession(sessionRef: SessionRef): Promise<void> {
    await this.updateArchivedState(sessionRef, nowIso());
  }

  /**
   * Archives only a session with nothing in flight: no run, queue, pending start,
   * or open host dialog. It never stops or drains work. The caller decides whether
   * the session's work is finished; this guard only makes the write atomic.
   */
  async archiveSessionIfIdle(
    sessionRef: SessionRef,
    expect: { readonly lastRunOutcome?: SessionRunOutcome } = {},
  ): Promise<void> {
    return this.withArchiveBorrow(sessionRef, (record, session) =>
      this.archiveIdleRecord(record, session, expect),
    );
  }

  private async archiveIdleRecord(
    record: ManagedSessionRecord,
    session: AgentSession,
    expect: { readonly lastRunOutcome?: SessionRunOutcome },
  ): Promise<void> {
    // Every Stop mark write on its way, including one queued while waiting, must land (or
    // fail) before the checks below; nothing awaits between the last one and the checks.
    for (let write; (write = this.stopMarkWrites.get(sessionKey(record.ref)));) await write;
    if (
      record.session !== session ||
      record.closed ||
      record.runtimeMutations > 0 ||
      hasArchiveWork(record, session)
    ) {
      throw new Error(
        "The thread is running, waiting, or has queued messages; it was not archived.",
      );
    }
    const changed = new Error(
      "The thread's last run changed since it was checked; it was not archived.",
    );
    // The caller judged the work from facts it saw earlier; refuse if they changed since, or
    // if a Stop may be missing from the catalog because saving it failed.
    if (
      record.idleArchivePending ||
      (record.catalogBinding && record.catalogBinding.file !== record.sessionFile) ||
      (expect.lastRunOutcome !== undefined &&
        lastRunOutcome(session.messages) !== expect.lastRunOutcome) ||
      this.failedStopMarkWrites.has(sessionKey(record.ref))
    ) {
      throw changed;
    }
    // Set before the first await, so a new prompt cannot slip between the busy check and the
    // write (a send in the meantime revives the thread). The catalog reads the stopped-run
    // mark and writes archivedAt in one serialized step: a completed reply a Stop marked is
    // refused, and no other copy of the mark decides.
    const archivedAt = nowIso();
    const previous = record.archivedAt;
    const { ref, sessionFile } = record;
    this.coldArchiveWrites.delete(sessionKey(record.ref));
    record.archivedAt = archivedAt;
    record.idleArchivePending = true;
    let archived = false;
    try {
      archived = await this.catalogs.sessions.archiveSessionUnlessStopped(
        ref,
        archivedAt,
        expect.lastRunOutcome === "completed"
          ? newestReplyEntryId(session.sessionManager.getBranch())
          : undefined,
        {
          ...(record.catalogBinding ?? { file: sessionFile }),
          ...(sessionFile && this.catalogs.sessions.updateSessionKeepingArchive
            ? { snapshot: catalogMetadata(record) }
            : {}),
        },
      );
    } catch {
      // No acknowledgement is a refusal, never a reason to write a snapshot.
    } finally {
      delete record.idleArchivePending;
    }
    if (
      record.session !== session ||
      record.ref !== ref ||
      record.sessionFile !== sessionFile ||
      record.closed
    )
      throw changed;
    if (!archived) {
      if (record.archivedAt === archivedAt) record.archivedAt = previous;
      throw changed;
    }
    // A successful archive promoted the old index to a file on the row.
    // Do not let a replacement row inherit ownership through that index.
    if (sessionFile && this.catalogs.sessions.updateSessionKeepingArchive) {
      record.catalogBinding = { file: sessionFile };
      // The guard already committed the archive. A second metadata write could
      // fail independently, leaving a hidden thread with its tools running.
      // Still reject a confirmed rebind. A failed refresh, however, does not
      // undo the store's earlier acknowledgement or cancel retirement.
      const current = await this.catalogs.sessions.getSession(ref).catch(() => null);
      if (current !== null) {
        if (current?.sessionFilePath !== sessionFile) throw changed;
        if (record.archivedAt === archivedAt) record.archivedAt = current.archivedAt;
      }
    } else if (!this.catalogs.sessions.updateSessionKeepingArchive) {
      await this.persistSnapshot(record);
    }
    await this.emit(record, sessionUpdatedEvent(record));
    await this.retireArchivedRuntime(record, session, archivedAt);
  }

  async unarchiveSession(sessionRef: SessionRef): Promise<void> {
    await this.updateArchivedState(sessionRef, undefined);
  }

  // A startup hook can re-enter the driver. Never wait for that hook from
  // inside itself or dispatch to tools before their final restrictions apply.
  private checkInputReady(record: ManagedSessionRecord): void {
    if (record.bindingExtensions || this.ensureRecordInFlight.has(sessionKey(record.ref)))
      throw new Error("The thread is still opening. Try sending again shortly.");
  }

  async sendUserMessage(sessionRef: SessionRef, input: SessionMessageInput): Promise<void> {
    const key = sessionKey(sessionRef);
    const manualClose = this.records.get(key)?.manualClose;
    const stop = this.records.get(key)?.queueStop;
    if (input.deliverAs && stop?.pending.size) throw new Error("The thread is stopping.");
    const record = await this.ensureRecord(sessionRef);
    const checkOwner = () => {
      this.assertWorkspaceAvailable(sessionRef.workspaceId);
      if (
        this.records.get(key) !== record ||
        sessionKey(record.ref) !== key ||
        record.manualClose !== manualClose ||
        (input.deliverAs && (record.queueStop !== stop || stop?.pending.size))
      ) {
        throw new Error("The thread was closed or changed before sending.");
      }
    };
    checkOwner();
    // An idle archive can detach the very record that ensureRecord just
    // returned. Reacquire once, before reserving or dispatching any input.
    if (record.closed && record.retiredSelection) {
      await this.ensureRecord(sessionRef);
      checkOwner();
    }
    if (record.closed) throw new Error("The thread was closed before sending.");
    this.checkInputReady(record);
    // Counted until the send marks the session busy, so an idle-only archive cannot
    // slip in while it waits for reloads to settle.
    record.sendsSettling += 1;
    let sending: Promise<void>;
    try {
      await this.settleReloadsBeforeSend(record);
      checkOwner();
      record.queuedStartFailed = false;
      sending = this.sendReadyMessage(record, { ...input, revivesArchived: true });
    } finally {
      record.sendsSettling -= 1;
    }
    return sending;
  }

  /** Synchronous until the session counts as busy (promptStarting, or a command running). */
  private async sendReadyMessage(record: ManagedSessionRecord, input: SendInput): Promise<void> {
    this.checkInputReady(record);
    const session = this.requireSession(record);
    const isExtensionCommand = this.isExtensionCommand(session, input.text);
    if (input.extensionCommandOnly && !isExtensionCommand) {
      throw new Error(`${input.text.trim().split(/\s/, 1)[0]} is not an extension command`);
    }
    if (session.isStreaming && !isExtensionCommand && !input.deliverAs) {
      throw new Error(
        "Session is already streaming. Specify deliverAs ('steer' or 'followUp') to queue the message.",
      );
    }

    // A command can wait on the person (a sign-in dialog), so a reload waits for it. Counted
    // from here so a pending reload cannot start during the awaits before pi runs it.
    if (isExtensionCommand) record.extensionCommandsRunning += 1;
    try {
      await this.sendCheckedMessage(record, session, input, isExtensionCommand);
    } finally {
      if (isExtensionCommand) {
        record.extensionCommandsRunning -= 1;
        this.whenIdle(record);
      }
    }
  }

  private async sendCheckedMessage(
    record: ManagedSessionRecord,
    session: AgentSession,
    input: SendInput,
    isExtensionCommand: boolean,
  ): Promise<void> {
    const isQueuedMessage = session.isStreaming && !isExtensionCommand && Boolean(input.deliverAs);
    const stop = record.queueStop;
    const runId = isQueuedMessage || isExtensionCommand ? undefined : crypto.randomUUID();
    const before = {
      status: record.status,
      runningRunId: record.runningRunId,
      preview: record.preview,
    };
    if (!isQueuedMessage && !isExtensionCommand) {
      // A new turn can start and settle before an old abort returns.
      // Never supersede the cleanup of old input, even if Pi's queue
      // is briefly empty while a queue write is still in flight.
      if (stop?.pending.size) {
        if (record.queueStepsPending || record.queuedMessages.length || session.pendingMessageCount)
          throw new Error("The thread is stopping.");
        record.queueStop = { pending: stop.pending };
      }
      record.cancellationRequested = false;
      record.abortOnRunStart = false;
      // Stop can arrive from here on, before Pi has a run to abort.
      record.promptStarting = true;
    }
    record.runningRunId = runId ?? record.runningRunId;
    record.status = isQueuedMessage || isExtensionCommand ? record.status : "running";
    record.updatedAt = nowIso();
    // A prompt sent to a thread brings it back from the archive, as the app already does
    // before a send. This also undoes an agent archive that landed while the caller was
    // still preparing the send. A queued message starting does not: the user may have
    // archived the thread while it ran.
    const archive =
      input.revivesArchived && !isExtensionCommand
        ? this.beginArchiveWrite(record, undefined)
        : undefined;
    record.config = deriveSessionConfig(session.sessionManager);
    // A card button's command is not something the user said, so it leaves the preview.
    if (!input.extensionCommandOnly) record.preview = truncate(input.text);
    try {
      await this.persistSnapshot(record, archive);
      await this.emit(record, sessionUpdatedEvent(record));
    } catch (error) {
      record.promptStarting = false;
      if (runId && record.runningRunId === runId && record.session === session) {
        Object.assign(record, before);
        // A deferred reload cannot rely on a superseded Stop or a turn
        // that failed before Pi could send its settled event.
        this.runPendingReload(record);
      }
      throw error;
    }

    // An extension reload during the awaits above can unregister the command, and pi would
    // then send the text to the model. Refuse outside the try so the thread is left alone.
    if (input.extensionCommandOnly && !this.isExtensionCommand(session, input.text)) {
      throw new Error(`${input.text.trim().split(/\s/, 1)[0]} is no longer an extension command`);
    }

    try {
      const images = input.attachments?.flatMap(
        (attachment: NonNullable<SessionMessageInput["attachments"]>[number]) =>
          attachment.kind === "image"
            ? [
                {
                  type: "image" as const,
                  data: attachment.data,
                  mimeType: attachment.mimeType,
                },
              ]
            : [],
      );
      const promptText = injectFileAttachmentPreamble(input.text, input.attachments);
      if (isQueuedMessage) {
        // The queued-vs-prompt decision was made before the persistSnapshot/emit
        // awaits above; the agent may have finished its turn in that window. A
        // steer/follow-up now would attach to nothing and be silently dropped,
        // so re-check the live streaming state and surface a retryable error
        // instead. The catch below rolls back the optimistic queued entry.
        const finished = () =>
          new Error(
            "Session finished streaming before the queued message could be delivered. Retry to send it as a new turn.",
          );
        if (!session.isStreaming) throw finished();
        // Added to pi's queue as it is, in a queue step so it can't interleave with a change.
        const entry = queuedMessageFromInput(input, record.updatedAt);
        let queued = false;
        await this.queueStep(record, async (current) => {
          if (record.queueStop !== stop || stop?.pending.size)
            throw new Error("The thread stopped before sending.");
          if (!current.isStreaming) throw finished();
          record.queuedMessages = [...record.queuedMessages, entry];
          try {
            await this.queuePrompt(current, promptText, input.deliverAs!, images);
            record.acceptedQueuedMessageIds.add(entry.id);
          } catch (error) {
            record.queuedMessages = record.queuedMessages.filter((message) => message !== entry);
            throw error;
          }
          queued = true;
        });
        // The step is skipped when the session closed while it waited.
        if (!queued) throw finished();
        record.updatedAt = nowIso();
        // The message is queued now, so a failure to save or announce it is not a failed send.
        try {
          await this.persistSnapshot(record);
          await this.emit(record, sessionUpdatedEvent(record));
        } catch (error) {
          console.warn(
            `[pi-sdk-driver] could not save a queued message for ${sessionKey(record.ref)}:`,
            error,
          );
        }
      } else if (isExtensionCommand) {
        await session.prompt(promptText, {
          ...(images && images.length > 0 ? { images } : {}),
          source: "interactive",
        });
      } else {
        try {
          await session.prompt(promptText, {
            ...(images && images.length > 0 ? { images } : {}),
            source: "interactive",
          });
        } finally {
          record.promptStarting = false;
          if (record.abortOnRunStart) {
            // Pi never started a run for this prompt, so nothing is left to stop.
            record.abortOnRunStart = false;
            record.cancellationRequested = false;
          }
          // pi's agent_settled arrives inside prompt(), while the send still counted as busy.
          this.whenIdle(record);
        }
      }

      if (isExtensionCommand) {
        await this.syncRecordAfterSessionMutation(record, { emitUpdate: true });
      }
    } catch (error) {
      // A card button's command failing says nothing about the thread, which may be mid-run:
      // leave its state alone and let the app report the failure.
      if (input.extensionCommandOnly) throw error;
      if (!isQueuedMessage) {
        record.runningRunId = undefined;
      }
      if (!isQueuedMessage && !isExtensionCommand) {
        record.promptStarting = false;
        // A prompt that failed before a run started has no turn end to run the reload.
        this.whenIdle(record);
      }
      if (isQueuedMessage) {
        // The run may have settled while the message waited to be queued.
        if (record.session?.isStreaming || isRecordBusy(record)) record.status = "running";
      } else {
        record.status = isExtensionCommand ? "idle" : "failed";
      }
      record.updatedAt = nowIso();
      record.preview = error instanceof Error ? error.message : String(error);
      await this.persistSnapshot(record);
      await this.emit(record, {
        type: "runFailed",
        sessionRef: record.ref,
        timestamp: nowIso(),
        error: toSessionErrorInfo(error, "SEND_FAILED"),
        ...(runId ? { runId } : {}),
      });
      await this.emit(record, sessionUpdatedEvent(record));
      throw error;
    }
  }

  /**
   * A reload swaps the session's extensions and tools, so a message goes to the reloaded ones.
   * It waits for reloads in flight (looping, as one can queue behind another) and, when a turn
   * just ended with a reload pending that has not started yet (its run waits for the event
   * queue), starts that reload now rather than letting a new turn slip in with the old tools.
   */
  private async settleReloadsBeforeSend(record: ManagedSessionRecord): Promise<void> {
    for (;;) {
      if (record.reloadInFlight) {
        await record.reloadInFlight.catch(() => undefined);
      } else if (record.reloadPending && !record.closed && !isRecordBusy(record)) {
        await this.runReload(record).catch((error: unknown) => {
          console.warn(
            `[pi-sdk-driver] pending reload failed for ${sessionKey(record.ref)}:`,
            error,
          );
        });
      } else {
        return;
      }
    }
  }

  async replaceQueuedMessages(
    sessionRef: SessionRef,
    messages: readonly SessionQueuedMessage[],
  ): Promise<void> {
    const stop = this.records.get(sessionKey(sessionRef))?.queueStop;
    if (stop?.pending.size) throw new Error("The thread is stopping.");
    const record = await this.ensureRecord(sessionRef);
    this.checkInputReady(record);
    this.requireSession(record);
    let accepted = false;
    await this.queueStep(record, async (session) => {
      if (stop !== record.queueStop || stop?.pending.size)
        throw new Error("The thread stopped before sending.");
      // The app's list can still hold messages pi has delivered; they must not go back to pi.
      forgetDeliveredQueuedMessages(record, session);
      const next = messages
        .filter((message) => !record.startedQueuedMessageIds.has(message.id))
        .map((message) => cloneQueuedMessage(message));
      // Withdraw removed or edited messages before any catalog I/O. Only
      // newly submitted IDs revive a thread, and Pi must not see them yet.
      session.clearQueue();
      record.updatedAt = nowIso();
      const retained = next.filter((message) => record.acceptedQueuedMessageIds.has(message.id));
      accepted = retained.length !== next.length;
      if (accepted) {
        record.queuedMessages = retained;
        const current = () =>
          record.queueStop === stop &&
          record.session === session &&
          !record.closed &&
          record.queuedMessages === retained;
        try {
          await this.persistSnapshot(record, this.beginArchiveWrite(record, undefined));
        } catch (error) {
          // Keep the previous queue, minus cancellations. Stop supersedes it.
          if (current()) await this.queueWithPi(record, session, retained);
          throw error;
        }
        if (!current()) throw new Error("The thread stopped or changed before sending.");
      }
      record.queuedMessages = next;
      record.queuedStartFailed = false;
      for (const message of record.queuedMessages) record.acceptedQueuedMessageIds.add(message.id);
      await this.queueWithPi(record, session, record.queuedMessages);
    });

    if (!accepted) await this.persistSnapshot(record);
    await this.emit(record, sessionUpdatedEvent(record));
    // The app queues while it believes a turn is running, but pi may have settled already.
    this.startQueuedMessageWhenIdle(record);
  }

  /**
   * Every change to the queue is one step, run one at a time: `update` changes queuedMessages
   * while pi's queue still matches the list as the last step left it, then pi's queue is rebuilt
   * from the new list. An older rebuild can then never add back what a newer list dropped.
   */
  private changeQueue(
    record: ManagedSessionRecord,
    update: (session: AgentSession) => boolean | void = () => undefined,
  ): Promise<void> {
    return this.queueStep(record, async (session) => {
      // An update that changed nothing returns false, and pi's queue is left as it is.
      if (update(session) === false) return;
      session.clearQueue();
      await this.queueWithPi(record, session, record.queuedMessages);
    });
  }

  /** Runs `step` after every earlier queue step (see changeQueue). */
  private queueStep(
    record: ManagedSessionRecord,
    step: (session: AgentSession) => Promise<void>,
  ): Promise<void> {
    record.queueStepsPending += 1;
    const run = record.piQueueSync
      .catch(() => undefined)
      .then(async () => {
        const session = record.session;
        if (!session || record.closed) return;
        await step(session);
      })
      .finally(() => {
        record.queueStepsPending -= 1;
      });
    record.piQueueSync = run;
    return run;
  }

  private async queueWithPi(
    record: ManagedSessionRecord,
    session: AgentSession,
    messages: readonly SessionQueuedMessage[],
  ): Promise<void> {
    const stop = record.queueStop;
    for (const message of messages) {
      if (
        record.queueStop !== stop ||
        stop?.pending.size ||
        record.session !== session ||
        record.closed
      )
        throw new Error("The thread stopped or changed before sending.");
      const images = message.attachments?.flatMap(
        (attachment: NonNullable<SessionQueuedMessage["attachments"]>[number]) =>
          attachment.kind === "image"
            ? [
                {
                  type: "image" as const,
                  data: attachment.data,
                  mimeType: attachment.mimeType,
                },
              ]
            : [],
      );
      const promptText = injectFileAttachmentPreamble(message.text, message.attachments);
      await this.queuePrompt(session, promptText, message.mode, images);
    }
  }

  /**
   * pi reads its queue only during a turn and empties it before the turn settles, so a message
   * queued after that (the app still showed the turn running) waits for a turn nobody starts.
   * Once the session is idle and its events are delivered, the first queued message starts the
   * next turn and the rest stay queued behind it. A start that fails puts the message back and
   * waits for the person's next send or queue change, rather than retrying on its own.
   */
  private startQueuedMessageWhenIdle(record: ManagedSessionRecord): void {
    if (record.queuedMessages.length === 0) return;
    if (record.queuedStartScheduled) {
      record.queuedStartRecheck = true;
      return;
    }
    // Held until the started turn ends, so idle points inside it don't start another.
    record.queuedStartScheduled = true;
    const stop = record.queueStop;
    record.queuedStartRecheck = false;
    let started = false;
    record.eventQueue
      .then(async () => {
        await this.settleReloadsBeforeSend(record);
        let first: SessionQueuedMessage | undefined;
        let sent: Promise<void> | undefined;
        await this.changeQueue(record, (session) => {
          if (
            record.queueStop !== stop ||
            stop?.pending.size ||
            record.queuedStartFailed ||
            isRecordBusy(record)
          )
            return false;
          if (record.reloadPending || record.reloadInFlight) {
            record.queuedStartRecheck = true;
            return false;
          }
          const pending = forgetDeliveredQueuedMessages(record, session);
          // pi delivers steering before follow-ups, so a steer goes first.
          first = pending.find((message) => message.mode === "steer") ?? pending[0];
          if (!first) return false;
          const starting = first;
          record.queuedMessages = pending.filter((message) => message !== starting);
          // Shown in the transcript when pi starts it (see takeStartingQueuedMessage).
          record.startingQueuedMessage = starting;
          record.startedQueuedMessageIds.add(starting.id);
          started = true;
          // pi's queue is cleared before the prompt reads it. sendReadyMessage marks the session
          // busy before its first await, so nothing else starts a turn in between.
          session.clearQueue();
          sent = this.sendReadyMessage(record, {
            text: starting.text,
            ...(starting.attachments ? { attachments: starting.attachments } : {}),
          });
          sent.catch(() => undefined);
        });
        if (!first || !sent) return;
        const starting = first;
        try {
          await sent;
        } catch (error) {
          const neverStarted = record.startingQueuedMessage === starting;
          if (neverStarted && !record.closed && record.queueStop === stop) {
            // pi never took it: back to the front, and no more starts until the person acts.
            await this.changeQueue(record, () => {
              if (record.queueStop !== stop) return false;
              record.startedQueuedMessageIds.delete(starting.id);
              record.queuedStartFailed = true;
              record.queuedMessages = [starting, ...record.queuedMessages];
            });
            record.updatedAt = nowIso();
            await this.persistSnapshot(record);
            await this.emit(record, sessionUpdatedEvent(record));
          }
          throw error;
        } finally {
          if (record.startingQueuedMessage === starting) record.startingQueuedMessage = undefined;
        }
      })
      .catch((error: unknown) => {
        console.warn(
          `[pi-sdk-driver] starting a queued message failed for ${sessionKey(record.ref)}:`,
          error,
        );
      })
      .finally(() => {
        record.queuedStartScheduled = false;
        // A message queued as the started turn ended is now the next one's.
        if (started || record.queuedStartRecheck) this.startQueuedMessageWhenIdle(record);
      });
  }

  async cancelCurrentRun(sessionRef: SessionRef): Promise<void> {
    const key = sessionKey(sessionRef);
    const record = this.records.get(key);
    if (!record?.session || record.closed) return;
    const { session, ref, runtime, sessionFile, leasePath, runningRunId } = record;

    // A new Stop supersedes the previous cleanup, but all outstanding
    // aborts still belong to the runtime they started on.
    const stop = { pending: record.queueStop?.pending ?? new Set<symbol>() };
    const token = Symbol();
    stop.pending.add(token);
    record.queueStop = stop;
    const ownsRuntime = () =>
      !record.closed &&
      this.records.get(key) === record &&
      record.ref === ref &&
      record.runtime === runtime &&
      record.session === session &&
      record.sessionFile === sessionFile &&
      record.leasePath === leasePath;
    const current = () =>
      ownsRuntime() &&
      record.queueStop === stop &&
      (record.runningRunId === runningRunId || !record.runningRunId);
    let cleanup: Promise<void> | undefined;
    try {
      record.cancellationRequested = true;
      if (record.runAwaitingSettle) record.stopBeforeSettle = true;
      if (record.promptStarting && !session.isStreaming) record.abortOnRunStart = true;
      try {
        await session.abort();
      } catch (error) {
        // Abort is best-effort. Reset the original turn even if Pi reports failure.
        console.warn(`[pi-sdk-driver] abort failed for ${key}:`, error);
      }
      if (!current()) return;
      session.clearQueue();
      if (!current()) return;
      record.queuedMessages = [];
      // A queue write already in flight may refill Pi after the first clear.
      cleanup = this.changeQueue(record, () => {
        if (!current()) return false;
        record.queuedMessages = [];
      }).catch(() => undefined);
      record.runningRunId = undefined;
      record.status = "idle";
      if (current()) await this.persistSnapshot(record);
      if (current()) await this.emit(record, sessionUpdatedEvent(record));
      if (current()) this.whenIdle(record);
    } finally {
      const finish = () => {
        stop.pending.delete(token);
        if (ownsRuntime()) return this.finishDeferredRetirement(record, session);
      };
      // A queue hook can itself await Stop. Never make it wait on its own step.
      if (cleanup && record.queueStepsPending) {
        cleanup.then(finish).catch(() => console.warn("[pi-sdk-driver] Stop cleanup failed."));
      } else await finish();
    }
  }

  // Pi can await auth or extension hooks before it marks itself busy. Keep its
  // runtime and lease through the write, but never wait for listeners here.
  private async mutateRuntime<T>(
    record: ManagedSessionRecord,
    change: (session: AgentSession, check: () => void) => Promise<T>,
  ): Promise<T> {
    const session = this.requireSession(record);
    const check = () => {
      if (record.closed || session !== record.session) {
        throw new Error("The thread changed during the operation.");
      }
    };
    check();
    record.runtimeMutations++;
    try {
      return await this.trackRuntimeWork(record.ref.workspaceId, () => change(session, check));
    } finally {
      record.runtimeMutations--;
      await this.finishDeferredRetirement(record, session);
    }
  }

  async setSessionModel(sessionRef: SessionRef, selection: SessionModelSelection): Promise<void> {
    const key = sessionKey(sessionRef);
    if (this.records.get(key)?.retiredSelection) {
      if (this.choosingRetiredModel.has(key) || this.ensureRecordInFlight.has(key))
        throw new Error("The thread is still opening. Choose a model again shortly.");
      this.choosingRetiredModel.add(key);
      let reopened: ManagedSessionRecord;
      try {
        reopened = await this.ensureRecord(sessionRef, false, { ...selection });
      } finally {
        this.choosingRetiredModel.delete(key);
      }
      await this.emit(reopened, sessionUpdatedEvent(reopened));
      return;
    }
    const record = await this.ensureRecord(sessionRef);
    await this.mutateRuntime(record, async (session, check) => {
      // The session's own runtime, not a shared one: it holds this workspace's
      // extension providers, so the endpoint and credentials resolved here are the
      // ones this workspace registered even if another workspace claims the id.
      const model = await requireSessionModel(
        session.modelRuntime,
        selection.provider,
        selection.modelId,
      );
      check();
      const registry = new ModelRegistry(session.modelRuntime);
      const auth = await registry.getApiKeyAndHeaders(model);
      if (!auth.ok) {
        throw new Error(auth.error);
      }

      check();
      const previousModel = session.model;
      const previousThinkingLevel = session.supportsThinking()
        ? session.thinkingLevel
        : (session.settingsManager.getDefaultThinkingLevel() ?? DEFAULT_SESSION_THINKING_LEVEL);

      session.agent.state.model = model;
      session.sessionManager.appendModelChange(model.provider, model.id);
      this.applySessionThinkingLevel(session, previousThinkingLevel);
      await this.emitModelSelection(session, model, previousModel);
      check();
      forcePersistPiSession(session.sessionManager);
      record.config = deriveSessionConfig(session.sessionManager);
      this.refreshUsage(record);
      await this.persistSnapshot(record);
    });
    await this.emit(record, sessionUpdatedEvent(record));
  }

  async setSessionThinkingLevel(sessionRef: SessionRef, thinkingLevel: string): Promise<void> {
    const record = await this.ensureRecord(sessionRef);
    const session = this.requireSession(record);
    this.applySessionThinkingLevel(session, thinkingLevel);
    forcePersistPiSession(session.sessionManager);
    record.config = deriveSessionConfig(session.sessionManager);
    await this.persistSnapshot(record);
    await this.emit(record, sessionUpdatedEvent(record));
  }

  // A guard or metadata read may need Pi's live manager and writer lease.
  // Retire only a runtime borrowed for it, never one the user explicitly opened.
  private async withArchiveBorrow<T>(
    ref: SessionRef,
    use: (record: ManagedSessionRecord, session: AgentSession) => Promise<T>,
  ): Promise<T> {
    const record = await this.ensureRecord(ref, true);
    const session = this.requireSession(record);
    try {
      return await use(record, session);
    } finally {
      if (record.metadataOnly && record.archivedAt) {
        await this.retireArchivedRuntime(record, session, record.archivedAt, "metadata");
      }
    }
  }

  private withSessionMetadata<T>(
    ref: SessionRef,
    use: (record: ManagedSessionRecord, manager: SessionManager) => T | Promise<T>,
  ): Promise<T> {
    return this.withArchiveBorrow(ref, (record) =>
      this.mutateRuntime(record, async (session) => use(record, session.sessionManager)),
    );
  }

  async renameSession(sessionRef: SessionRef, title: string): Promise<void> {
    const nextTitle = title.trim();
    if (!nextTitle) throw new Error("Session title cannot be empty.");
    const record = await this.withSessionMetadata(sessionRef, async (source, manager) => {
      manager.appendSessionInfo(nextTitle);
      forcePersistPiSession(manager);
      source.title = nextTitle;
      await this.persistSnapshot(source);
      return source;
    });
    await this.emit(record, sessionUpdatedEvent(record));
  }

  async compactSession(sessionRef: SessionRef, customInstructions?: string): Promise<void> {
    const record = await this.ensureRecord(sessionRef);
    await this.mutateRuntime(record, async (session, check) => {
      await session.compact(customInstructions);
      check();
      record.runningRunId = undefined;
      record.status = "idle";
      record.config = deriveSessionConfig(session.sessionManager);
      record.preview = extractPreview(session.messages) ?? record.preview;
      this.refreshUsage(record);
      await this.persistSnapshot(record);
    });
    await this.emit(record, sessionUpdatedEvent(record));
    this.whenIdle(record);
  }

  /**
   * Reloads now when the session is idle. A reload tears down extensions (and their MCP
   * connections and tools), so, like pi's own /reload, it never interrupts a running turn or a
   * compaction: the reload waits and runs when that ends.
   */
  async reloadSessionWhenIdle(sessionRef: SessionRef): Promise<"reloaded" | "deferred"> {
    // Configuration broadcasts still reach subscribed archives. A fresh runtime
    // will load the new configuration on reopen without starting tools here.
    const cached = this.records.get(sessionKey(sessionRef));
    if ((cached?.archivedAt || cached?.retiredSelection) && !cached.session) return "deferred";
    const record = await this.ensureRecord(sessionRef);
    if (isRecordBusy(record)) {
      record.reloadPending = true;
      return "deferred";
    }
    await this.runReload(record);
    return "reloaded";
  }

  /** The session may have just gone idle: run what waits for that. */
  private whenIdle(record: ManagedSessionRecord): void {
    this.runPendingReload(record);
    this.startQueuedMessageWhenIdle(record);
  }

  /** Runs a deferred reload once the events of the turn that held it are delivered. */
  private runPendingReload(record: ManagedSessionRecord): void {
    if (!record.reloadPending) return;
    record.eventQueue
      .then(async () => {
        if (!record.reloadPending || record.closed || isRecordBusy(record)) return;
        await this.runReload(record);
      })
      .catch((error: unknown) => {
        console.warn(
          `[pi-sdk-driver] deferred reload failed for ${sessionKey(record.ref)}:`,
          error,
        );
      });
  }

  async reloadSession(sessionRef: SessionRef): Promise<void> {
    const record = await this.ensureRecord(sessionRef);
    this.requireSession(record);
    await this.runReload(record);
  }

  /**
   * Every reload of a session goes through here, so they run one at a time. The pending flag is
   * cleared before anything awaits, so a deferred reload asked for twice runs once.
   */
  private runReload(record: ManagedSessionRecord): Promise<void> {
    record.reloadPending = false;
    const session = this.requireSession(record);
    const previous = record.reloadInFlight ?? Promise.resolve();
    const reload = this.trackRuntimeWork(record.ref.workspaceId, async () => {
      await previous.catch(() => undefined);
      if (record.closed || record.session !== session)
        throw new Error("The thread changed before reload.");
      this.resetExtensionUi(record);
      await session.reload();
      await this.syncRecordAfterSessionMutation(record);
    }).finally(() => {
      if (record.reloadInFlight !== reload) return;
      record.reloadInFlight = undefined;
      return this.finishDeferredRetirement(record, session);
    });
    record.reloadInFlight = reload;
    // A listener can await removal, which drains the next reload. Deliver the
    // snapshot outside that drain, just like every other session update.
    return reload.then(() => this.emit(record, sessionUpdatedEvent(record)));
  }

  async getSessionTree(sessionRef: SessionRef): Promise<SessionTreeSnapshot> {
    return this.withSessionMetadata(sessionRef, (_record, manager) => ({
      nodes: toSessionTreeNodeSnapshots(manager.getTree()),
      leafId: manager.getLeafId(),
    }));
  }

  async navigateSessionTree(
    sessionRef: SessionRef,
    targetId: string,
    options: NavigateSessionTreeOptions = {},
  ): Promise<NavigateSessionTreeResult> {
    const record = await this.ensureRecord(sessionRef);
    const result = await this.mutateRuntime(record, async (session, check) => {
      const navigation = await session.navigateTree(targetId, options);
      check();
      if (!navigation.cancelled && !navigation.aborted) {
        record.updatedAt = nowIso();
        await this.syncRecordAfterSessionMutation(record);
      }
      return navigation;
    });
    if (result.cancelled || result.aborted) {
      return {
        cancelled: result.cancelled,
        ...(result.aborted ? { aborted: true } : {}),
        ...(result.editorText ? { editorText: result.editorText } : {}),
        ...(result.summaryEntry ? { summaryCreated: true } : {}),
      };
    }

    await this.emit(record, sessionUpdatedEvent(record));
    return {
      cancelled: false,
      ...(result.editorText ? { editorText: result.editorText } : {}),
      ...(result.summaryEntry ? { summaryCreated: true } : {}),
    };
  }

  subscribe(sessionRef: SessionRef, listener: SessionEventListener): Unsubscribe {
    const record = this.records.get(sessionKey(sessionRef));
    if (!record) {
      throw new Error(`Unknown session ${sessionKey(sessionRef)}.`);
    }

    // A callback can be subscribed again on a new thread. Keep each
    // subscription distinct from queued work belonging to the old one.
    const subscribed: SessionEventListener = (event) => listener(event);
    record.listeners.add(subscribed);
    void Promise.resolve(listener(sessionUpdatedEvent(record))).catch(() => {});
    this.replayExtensionUiState(record, listener);
    for (const request of record.undeliveredLoadNotices.splice(0)) {
      void Promise.resolve(
        listener({ type: "hostUiRequest", sessionRef: record.ref, timestamp: nowIso(), request }),
      ).catch(() => {});
    }

    return () => {
      record.listeners.delete(subscribed);
      for (const currentRecord of this.records.values()) {
        currentRecord.listeners.delete(subscribed);
      }
    };
  }

  async closeSession(sessionRef: SessionRef): Promise<void> {
    const record = this.records.get(sessionKey(sessionRef));
    if (!record) {
      return;
    }

    record.manualClose = (record.manualClose ?? 0) + 1;
    record.closed = true;
    record.runningRunId = undefined;
    record.status = "idle";
    this.clearExtensionUiState(record);
    this.cancelPendingHostUiRequests(record);

    if (record.session) {
      try {
        await record.session.abort();
      } catch {
        // Best effort.
      }
      record.unsubscribeAgent?.();
      record.unsubscribeAgent = undefined;
      // Guard dispose so a failure still lets us persist and emit sessionClosed
      // below — otherwise the UI never learns the session closed.
      await this.disposeRecordRuntimeSafely(record);
    }

    // An archived runtime has already persisted and surrendered its writer
    // lease. A later close must not replace another writer's catalog entry.
    if (!record.retiredSelection) await this.persistSnapshot(record);
    await this.emit(record, {
      type: "sessionClosed",
      sessionRef: record.ref,
      timestamp: nowIso(),
      reason: "manual",
    });
  }

  private async ensureRecord(
    sessionRef: SessionRef,
    metadataOnly = false,
    choice?: SessionModelSelection,
  ): Promise<ManagedSessionRecord> {
    this.assertWorkspaceAvailable(sessionRef.workspaceId);
    const key = sessionKey(sessionRef);
    if (!choice && this.choosingRetiredModel.has(key))
      throw new Error("The thread is still changing models. Try again shortly.");
    const existing = this.records.get(key);
    if (existing && this.switchingRetired.has(existing))
      throw new Error("The thread is still opening. Try again shortly.");
    if (existing && existing.session && !existing.closed) {
      return existing;
    }

    // Dedupe concurrent reopen/create for the same session. Without this, two
    // callers both pass the guard above, both build a runtime across the awaits
    // below, and the second overwrites (and leaks) the first.
    return singleFlight(this.ensureRecordInFlight, key, () =>
      this.trackRuntimeWork(sessionRef.workspaceId, async () => {
        this.openingArchiveStates.set(key, this.coldArchiveWrites.get(key));
        try {
          return await this.createOrReopenRecord(sessionRef, key, metadataOnly, choice);
        } finally {
          this.openingArchiveStates.delete(key);
        }
      }),
    );
  }

  private async createOrReopenRecord(
    sessionRef: SessionRef,
    key: string,
    metadataOnly: boolean,
    choice?: SessionModelSelection,
  ): Promise<ManagedSessionRecord> {
    const existing = this.records.get(key);
    if (existing && existing.session && !existing.closed) {
      return existing;
    }

    const manualClose = existing?.manualClose;
    // Don't reacquire a lease while its previous owner is releasing it.
    if (existing?.archiveShutdown) {
      await waitForShutdown(
        existing.archiveShutdown,
        "The archived thread is still closing. Try again shortly.",
      );
    }
    let sessionEntry = await this.catalogs.sessions.getSession(sessionRef);
    if (!sessionEntry) {
      throw new Error(`Session ${key} is not in the catalog.`);
    }

    const workspace = await this.catalogs.workspaces.getWorkspace(sessionEntry.workspaceId);
    if (!workspace) {
      throw new Error(`Workspace ${sessionEntry.workspaceId} is not in the catalog.`);
    }
    await this.touchWorkspace(workspace.workspaceId);

    const sessionFile =
      existing?.sessionFile ??
      sessionEntry.sessionFilePath ??
      (await this.catalogs.getSessionFile(sessionRef));
    if (!sessionFile) {
      throw new Error(`Session ${key} cannot be reopened because no session file is tracked.`);
    }

    // Claim the lease before opening a writable runtime. A live foreign holder
    // or a lease we cannot write both refuse the reopen, so two pi-gui
    // processes never write the same file.
    const leasePath = await this.claimSessionLease(sessionFile);

    const selection = existing?.retiredSelection;
    let original: Awaited<ReturnType<typeof stat>> | undefined;
    const checkFile = async (manager: SessionManager, purpose: "choose" | "restore" = "choose") => {
      const current = await this.catalogs.sessions.getSession(sessionRef, { fresh: true });
      const id = await readSessionFileId(sessionFile);
      const file = await stat(sessionFile);
      await this.checkWriterLease(leasePath);
      if (
        !original ||
        original.dev !== file.dev ||
        original.ino !== file.ino ||
        id !== sessionRef.sessionId ||
        manager.getSessionId() !== id ||
        manager.getSessionFile() !== sessionFile ||
        current?.sessionFilePath !== sessionFile ||
        !existing ||
        this.records.get(key) !== existing ||
        // A manual close cancels the choice, but not the repair of Pi's
        // provisional seed while this opener still owns the same file.
        (existing.manualClose !== manualClose && purpose !== "restore") ||
        existing.retiredSelection !== selection
      )
        throw new Error("The thread changed while selecting a model.");
    };
    let runtime: AgentSessionRuntime | undefined;
    try {
      if (selection) {
        // The previous writer may have finished after our first catalog read.
        // Only the same file, checked under the lease, can inherit these choices.
        const current = await this.catalogs.sessions.getSession(sessionRef, { fresh: true });
        if (current?.sessionFilePath !== sessionFile)
          throw new Error("The archived thread changed in the catalog.");
        sessionEntry = current;
      }
      if (existing?.manualClose !== manualClose)
        throw new Error("The thread was closed while reopening.");
      if (choice) original = await stat(sessionFile);
      if (selection) await verifyRetiredFile(sessionRef, sessionFile);
      const base = this.prepareReopen(
        this.baseCreateOptions(
          workspace,
          SessionManager.open(sessionFile),
          this.extensionFlagValuesForSession?.(sessionRef),
        ),
        sessionRef,
        selection,
      );
      if (existing?.manualClose !== manualClose)
        throw new Error("The thread was closed while reopening.");
      const manager = base.sessionManager;
      const initial = reopenSelection(manager, selection);
      const model = choice ? { provider: choice.provider, id: choice.modelId } : initial?.model;
      const before = manager.getLeafId();
      const options: PiCreateAgentSessionOptions = {
        ...base,
        ...(model
          ? {
              // Resolve only an explicit selection against this workspace.
              // Pi can append the initial choice to a blank file on creation.
              resolveInitialModel: async (registry: ModelRuntime) => {
                const requested = requireSelectedModel(registry, model);
                if (choice) {
                  const auth = await new ModelRegistry(registry).getApiKeyAndHeaders(requested);
                  if (!auth.ok) throw new Error(auth.error);
                  await checkFile(manager);
                }
                return requested;
              },
              ...(initial ? { thinkingLevel: initial.thinkingLevel } : {}),
            }
          : {}),
      };
      try {
        runtime = await this.createAgentSessionRuntimeImpl(options);
      } finally {
        // On a blank branch Pi seeds its initial choice on disk before
        // startup can fail. Re-anchor the saved branch without rewriting
        // history. Only the successful bind below commits the new choice.
        if (choice && manager.getLeafId() !== before) {
          await checkFile(manager, "restore");
          this.restoreBranch(sessionRef, manager, before);
          const previous = manager.buildSessionContext();
          if (previous.model)
            manager.appendModelChange(previous.model.provider, previous.model.modelId);
          else manager.appendThinkingLevelChange(previous.thinkingLevel);
        }
      }
      // Pi resolves virtual selections itself, but may substitute a default
      // provider. Never bind or publish that substitute for a changed branch.
      if (
        (selection && !initial && runtime.modelFallbackMessage !== undefined) ||
        (choice &&
          (runtime.session.model?.provider !== choice.provider ||
            runtime.session.model.id !== choice.modelId))
      ) {
        throw new Error(
          "The selected model is unavailable. Check its provider and authentication.",
        );
      }
    } catch (error) {
      try {
        await runtime?.dispose();
      } finally {
        await this.releaseLeasePath(leasePath);
      }
      throw error;
    }
    if (existing?.manualClose !== manualClose) {
      try {
        await runtime.dispose();
      } finally {
        await this.releaseLeasePath(leasePath);
      }
      throw new Error("The thread was closed while reopening.");
    }
    const session = runtime.session;

    const record =
      existing ?? this.createRecord(workspaceToRef(workspace), runtime, sessionEntry.title);
    record.runtime = runtime;
    record.session = session;
    record.sessionFile = sessionFile;
    record.catalogBinding = sessionEntry.sessionFilePath
      ? { file: sessionEntry.sessionFilePath }
      : { file: sessionFile, allowIndex: true };
    applyCatalogFields(record, sessionEntry);
    // Archive changes can arrive during catalog, lease or runtime I/O, even
    // before a cold open publishes a record.
    const change = this.openingArchiveStates.get(key);
    if (change && this.coldArchiveWrites.get(key) === change)
      change.adopted = {
        replacement: Boolean(change.adopted),
        session,
        sessionFile,
        previous: sessionEntry.archivedAt,
        metadataOnly,
      };
    record.archivedAt = change ? change.archivedAt : sessionEntry.archivedAt;
    record.metadataOnly = metadataOnly && Boolean(record.archivedAt);
    record.config = deriveSessionConfig(session.sessionManager);
    record.closed = false;
    record.leasePath = leasePath;

    this.records.set(key, record);
    this.syncLeaseHeartbeat();
    await this.bindSessionRuntimeOrDispose(
      record,
      choice ? { choice: { ...choice, checkFile } } : undefined,
    );
    // An archive can retire this runtime during the final baseline read.
    // Only consume the retirement we reopened, never its successor.
    if (record.closed || record.runtime !== runtime || record.retiredSelection !== selection) {
      throw new Error("The thread was closed while reopening.");
    }
    delete record.retiredOutcome;
    delete record.retiredSelection;
    this.reportLoadDiagnostics(record, runtime);
    return record;
  }

  private createRecord(
    workspace: WorkspaceRef,
    runtime: AgentSessionRuntime,
    title: string,
  ): ManagedSessionRecord {
    const session = runtime.session;
    const ref = {
      workspaceId: workspace.workspaceId,
      sessionId: session.sessionId,
    };

    const record: ManagedSessionRecord = {
      ref,
      workspace: { ...workspace },
      title,
      runtime,
      session,
      sessionFile: session.sessionFile ?? session.sessionManager.getSessionFile(),
      status: "idle",
      updatedAt: nowIso(),
      archivedAt: undefined,
      preview: undefined,
      config: deriveSessionConfig(session.sessionManager),
      runningRunId: undefined,
      cancellationRequested: false,
      promptStarting: false,
      abortOnRunStart: false,
      pendingRunOutcome: undefined,
      stoppedReplyId: undefined,
      runAwaitingSettle: false,
      stopBeforeSettle: false,
      queuedMessages: [],
      startingQueuedMessage: undefined,
      queuedStartScheduled: false,
      piQueueSync: Promise.resolve(),
      queuedStartRecheck: false,
      sendsSettling: 0,
      queueStepsPending: 0,
      startedQueuedMessageIds: new Set(),
      acceptedQueuedMessageIds: new Set(),
      queuedStartFailed: false,
      closed: false,
      runtimeMutations: 0,
      listeners: new Set<SessionEventListener>(),
      eventQueue: Promise.resolve(),
      unsubscribeAgent: undefined,
      pendingHostUiRequests: new Map(),
      extensionUiState: createEmptyExtensionUiState(),
      undeliveredLoadNotices: [],
      bindingExtensions: false,
      sessionCommands: [],
      usage: undefined,
      leasePath: undefined,
      transcriptDiskMtimeMs: undefined,
      appendedCustomEntryIds: new Set(),
      reloadPending: false,
      reloadInFlight: undefined,
      extensionCommandsRunning: 0,
    };
    return record;
  }

  private requireSession(record: ManagedSessionRecord): AgentSession {
    if (!record.session) {
      throw new Error(`Session ${sessionKey(record.ref)} is not active.`);
    }
    return record.session;
  }

  private requireRuntime(record: ManagedSessionRecord): AgentSessionRuntime {
    if (!record.runtime) {
      throw new Error(`Session ${sessionKey(record.ref)} runtime is not active.`);
    }
    return record.runtime;
  }

  private async disposeRecordRuntime(record: ManagedSessionRecord): Promise<void> {
    const runtime = record.runtime;
    const session = record.session;
    record.runtime = undefined;
    record.session = undefined;
    if (record.queueStop) record.queueStop = { pending: new Set() };
    record.sessionCommands = [];
    if (this.retiring.has(record)) return; // The archived runtime owns its lease.
    // Release the lease before disposing so another writer can take
    // over promptly. Runs on every teardown path (close/remove/sync/rebind).
    await this.releaseSessionLease(record);
    if (runtime) {
      await runtime.dispose();
      return;
    }
    session?.dispose();
  }

  /**
   * Dispose without letting a failure abort the caller. Used by bulk teardown
   * loops (workspace removal/sync) and closeSession, where one runtime failing
   * to dispose must not skip disposing the rest or skip the sessionClosed emit.
   */
  private async disposeRecordRuntimeSafely(record: ManagedSessionRecord): Promise<void> {
    try {
      await this.disposeRecordRuntime(record);
    } catch (error) {
      console.warn(
        `[pi-sdk-driver] failed to dispose runtime for ${sessionKey(record.ref)}:`,
        error,
      );
    }
  }

  private getLeaseIdentity(): Promise<LeaseIdentity> {
    return (this.leaseIdentity ??= this.readMachineId().then(currentLeaseIdentity));
  }

  // The heartbeat can lag a takeover during authentication or a model hook.
  // A lease we just acquired must still carry our token, even on the same host.
  private async checkWriterLease(path: string) {
    const self = await this.getLeaseIdentity();
    const owner = await readLeaseSnapshot(path);
    if (
      !this.heldLeasePaths.has(path) ||
      !owner ||
      owner.info.token !== self.token ||
      !isSameHolder(owner.info, self)
    )
      throw new Error("The archived thread lost its writer lease.");
  }

  private async leaseStaleness(): Promise<LeaseStalenessOptions> {
    const self = await this.getLeaseIdentity();
    return {
      now: Date.now(),
      ttlMs: this.leaseTtlMs,
      self,
      isPidAlive: this.isPidAlive,
    };
  }

  /** Claim the lease for `sessionFile` or throw. Returns the lease path now held. */
  private async claimSessionLease(sessionFile: string): Promise<string> {
    if (this.leasesClosed) {
      throw new Error(`Cannot open session file ${sessionFile}: the app is quitting.`);
    }
    return this.trackLeaseWork(async () => {
      const leasePath = sessionLeasePath(sessionFile);
      for (const record of this.retiring) {
        if (record.sessionFile && sessionLeasePath(record.sessionFile) === leasePath)
          throw new Error("The archived thread is still closing. Try again shortly.");
      }
      const staleness = await this.leaseStaleness();
      const result = await acquireLeaseFile(leasePath, staleness);
      if (result.status === "held") {
        throw new SessionLeasedError(sessionFile, result.holder, staleness.self);
      }
      this.heldLeasePaths.add(leasePath);
      return leasePath;
    });
  }

  private async trackLeaseWork<T>(run: () => Promise<T>): Promise<T> {
    const work = run();
    this.leaseWork.add(work);
    try {
      return await work;
    } finally {
      this.leaseWork.delete(work);
    }
  }

  async releaseSessionLeases(): Promise<void> {
    this.leasesClosed = true;
    await Promise.allSettled(this.leaseWork);
    // A detached shutdown owns its lease through the last snapshot write.
    // Release unrelated files in parallel under the desktop's quit deadline.
    const shutdowns = [...this.retiring];
    const protectedPaths = new Set(shutdowns.map((record) => record.leasePath));
    for (const record of this.records.values()) {
      if (!this.retiring.has(record)) record.leasePath = undefined;
    }
    this.syncLeaseHeartbeat();
    await Promise.all([
      ...shutdowns.map((record) => record.archiveShutdown),
      ...[...this.heldLeasePaths]
        .filter((path) => !protectedPaths.has(path))
        .map((path) => this.releaseLeasePath(path)),
    ]);
  }

  /**
   * Hold the lease for the record's current session file, moving it if a
   * rebind (fork/newSession/switch) changed the file. Freshly created files
   * cannot be contested, so a failure here is logged rather than thrown; the
   * reopen path, where a foreign writer can exist, claims before binding.
   */
  private async acquireSessionLease(record: ManagedSessionRecord): Promise<void> {
    const sessionFile = record.sessionFile;
    if (!sessionFile) {
      return;
    }
    const nextLeasePath = sessionLeasePath(sessionFile);
    if (record.leasePath === nextLeasePath) {
      return; // Already held; the heartbeat keeps it fresh.
    }
    if (record.leasePath) {
      await this.releaseSessionLease(record);
    }
    try {
      record.leasePath = await this.claimSessionLease(sessionFile);
      this.syncLeaseHeartbeat();
    } catch (error) {
      console.warn(
        `[pi-sdk-driver] failed to claim session lease for ${sessionKey(record.ref)}:`,
        error,
      );
    }
  }

  private async releaseSessionLease(record: ManagedSessionRecord): Promise<void> {
    const leasePath = record.leasePath;
    if (!leasePath) {
      return;
    }
    record.leasePath = undefined;
    this.syncLeaseHeartbeat();
    await this.releaseLeasePath(leasePath);
  }

  private async releaseLeasePath(leasePath: string): Promise<void> {
    this.heldLeasePaths.delete(leasePath);
    try {
      await this.trackLeaseWork(async () =>
        releaseLeaseFile(leasePath, await this.getLeaseIdentity()),
      );
    } catch (error) {
      console.warn(`[pi-sdk-driver] failed to release session lease ${leasePath}:`, error);
    }
  }

  /** Run the heartbeat only while this process holds at least one lease. */
  private syncLeaseHeartbeat(): void {
    const holdsLease = [...this.records.values(), ...this.retiring].some(
      (record) => record.leasePath,
    );
    if (holdsLease && !this.leaseHeartbeat) {
      this.leaseHeartbeat = setInterval(() => {
        this.refreshHeldLeases().catch((error: unknown) => {
          console.warn("[pi-sdk-driver] session lease heartbeat failed:", error);
        });
      }, DEFAULT_LEASE_HEARTBEAT_MS);
      // Never keep the process alive just to refresh leases.
      this.leaseHeartbeat.unref?.();
    } else if (!holdsLease && this.leaseHeartbeat) {
      clearInterval(this.leaseHeartbeat);
      this.leaseHeartbeat = undefined;
    }
  }

  private async refreshHeldLeases(): Promise<void> {
    for (const record of new Set([...this.records.values(), ...this.retiring])) {
      const leasePath = record.leasePath;
      if (!leasePath) {
        continue;
      }
      try {
        const result = await refreshLeaseFile(leasePath, await this.getLeaseIdentity(), Date.now());
        if (result === "lost" && record.leasePath === leasePath) {
          // Only possible if this process stopped refreshing for a whole TTL
          // (e.g. it was suspended) and another writer took the file over.
          // Stop writing it: close the runtime so a later open has to claim
          // the lease again and reports who holds it.
          console.warn(
            `[pi-sdk-driver] lost session lease for ${sessionKey(record.ref)} to another writer; closing it.`,
          );
          record.leasePath = undefined;
          this.heldLeasePaths.delete(leasePath);
          if (!this.retiring.has(record)) await this.closeSession(record.ref);
        }
      } catch (error) {
        console.warn(
          `[pi-sdk-driver] failed to refresh session lease for ${sessionKey(record.ref)}:`,
          error,
        );
      }
    }
    this.syncLeaseHeartbeat();
  }

  private async rebindRuntimeSession(
    record: ManagedSessionRecord,
    session: AgentSession,
  ): Promise<void> {
    const previousKey = sessionKey(record.ref);
    const nextRef = {
      workspaceId: record.workspace.workspaceId,
      sessionId: session.sessionId,
    } satisfies SessionRef;
    const nextKey = sessionKey(nextRef);

    // Capture the destination's restrictions before replacing its record.
    const existingTarget = previousKey === nextKey ? record : this.records.get(nextKey);
    const allowed = existingTarget?.retiredSelection?.tools;
    if (previousKey !== nextKey) {
      const target = await this.catalogs.sessions.getSession(nextRef);
      if (existingTarget && existingTarget !== record) {
        // As on ordinary reopen, undo Pi's provisional seed on blank branches.
        if (existingTarget.retiredSelection && existingTarget.sessionFile)
          await this.checkRetiredSwitch(
            existingTarget,
            existingTarget.sessionFile,
            session.sessionManager,
          );
        existingTarget.unsubscribeAgent?.();
        existingTarget.unsubscribeAgent = undefined;
        this.cancelPendingHostUiRequests(existingTarget);
        await this.disposeRecordRuntime(existingTarget);
        if (allowed) this.checkSwitchOwner(existingTarget);
        for (const listener of existingTarget.listeners) {
          record.listeners.add(listener);
        }
      }
      this.records.delete(previousKey);
      record.ref = nextRef;
      record.stoppedReplyId = target?.stoppedReplyId;
      record.archivedAt = target?.archivedAt;
      record.catalogBinding = target?.sessionFilePath
        ? { file: target.sessionFilePath }
        : undefined;
      this.records.set(nextKey, record);
    }

    if (record.queueStop && (record.session !== session || previousKey !== nextKey))
      record.queueStop = { pending: new Set() };
    record.session = session;
    // The old session's agent_settled will not reach this record any more.
    record.runAwaitingSettle = session.isStreaming;
    record.stopBeforeSettle = false;
    record.sessionFile = session.sessionFile ?? session.sessionManager.getSessionFile();
    record.unsubscribeAgent?.();
    record.unsubscribeAgent = session.subscribe((event) => {
      this.handleAgentEvent(record, event);
    });
    // A restored session may only narrow the new loadout. In particular a
    // session_start hook can disable additional tools during the bind.
    const restrictTools = () => {
      if (!allowed) return;
      const active = session.getActiveToolNames();
      const retained = active.filter((name) => allowed.has(name));
      if (retained.length !== active.length) session.setActiveToolsByName(retained);
    };
    record.bindingExtensions = true;
    try {
      restrictTools();
      await session.bindExtensions({
        uiContext: this.createExtensionUiContext(record),
        // Tells extensions a host UI is attached (terminal pi says "tui"; the default is "print").
        mode: "rpc",
        abortHandler: () => {
          if (session.isStreaming) record.cancellationRequested = true;
          void session.abort().catch((error: unknown) => {
            console.warn("[pi-sdk-driver] extension abort failed", error);
          });
        },
        commandContextActions: this.createCommandContextActions(record),
        onError: (error) => {
          const unsupportedIssue = parseUnsupportedHostUiErrorMessage(error.error);
          if (unsupportedIssue) {
            this.emitExtensionCompatibilityIssue(record, {
              ...unsupportedIssue,
              ...(error.extensionPath ? { extensionPath: error.extensionPath } : {}),
              ...(error.event ? { eventName: error.event } : {}),
            });
            return;
          }
          this.emitExtensionError(record, error.extensionPath, error.event, error.error);
        },
      });
      restrictTools();
    } finally {
      record.bindingExtensions = false;
    }
    record.sessionCommands = this.collectSessionCommands(session);
    this.refreshUsage(record);
  }

  /**
   * Bind a freshly opened runtime; if binding fails, dispose it (releasing its
   * lease) so a half-bound record never keeps holding the session.
   */
  private async bindSessionRuntimeOrDispose(
    record: ManagedSessionRecord,
    options?: { initialSnapshot?: boolean; choice?: RetiredModelChoice },
  ): Promise<void> {
    const runtime = this.requireRuntime(record);
    // An archive during session_start must wait for the lease, disk baseline
    // and (for new threads) initial snapshot before it can detach the tools.
    const bind = async (
      session: AgentSession,
      initialSnapshot = false,
      choice?: RetiredModelChoice,
    ) => {
      record.runtimeMutations++;
      try {
        await this.rebindRuntimeSession(record, session);
        if (record.closed || record.session !== session)
          throw new Error("The thread changed during startup.");
        await this.refreshLeaseAndTranscriptBaseline(record);
        if (choice) {
          const check = () => {
            const model = session.model;
            if (
              record.closed ||
              record.session !== session ||
              model?.provider !== choice.provider ||
              model.id !== choice.modelId
            )
              throw new Error("The thread or selected model changed during startup.");
            return model;
          };
          const old = record.retiredSelection?.model;
          // Model and thinking level live in Pi's file. Check ownership on
          // both sides of the hook, never upsert a row that may have moved.
          await choice.checkFile(session.sessionManager);
          await this.emitModelSelection(
            session,
            check(),
            old ? session.modelRuntime.getModel(old.provider, old.id) : undefined,
          );
          await choice.checkFile(session.sessionManager);
          check();
          session.sessionManager.appendModelChange(choice.provider, choice.modelId);
          if (session.sessionManager.buildSessionContext().thinkingLevel !== session.thinkingLevel)
            session.sessionManager.appendThinkingLevelChange(session.thinkingLevel);
          record.config = deriveSessionConfig(session.sessionManager);
        }
        if (initialSnapshot) {
          this.reportLoadDiagnostics(record, runtime);
          await this.persistSnapshot(record);
        }
      } finally {
        record.runtimeMutations--;
      }
      // A failed bind must take the disposal path, never cache partial choices.
      await this.finishDeferredRetirement(record, session);
    };
    try {
      // Pi seeds fresh defaults on an empty branch during construction.
      if (record.retiredSelection)
        this.restoreBranch(record.ref, this.requireSession(record).sessionManager);
      runtime.setRebindSession(async (session) => {
        this.clearExtensionUiState(record);
        this.cancelPendingHostUiRequests(record);
        await bind(session);
      });
      await bind(runtime.session, options?.initialSnapshot, options?.choice);
    } catch (error) {
      if (record.runtime === runtime) {
        if (record.retiredSelection) {
          // The failed reopen is losing its lease. Restore the retired
          // ownership checks before a catalog operation can run again.
          record.closed = true;
          record.unsubscribeAgent?.();
          record.unsubscribeAgent = undefined;
        }
        await this.disposeRecordRuntimeSafely(record);
      }
      throw error;
    }
  }

  /** Claim the lease and capture the disk-tail baseline for the record's current file. */
  private async refreshLeaseAndTranscriptBaseline(record: ManagedSessionRecord): Promise<void> {
    const [, mtimeMs] = await Promise.all([
      this.acquireSessionLease(record),
      this.statMtimeMs(record.sessionFile),
    ]);
    record.transcriptDiskMtimeMs = mtimeMs;
  }

  private async statMtimeMs(filePath: string | undefined): Promise<number | undefined> {
    if (!filePath) {
      return undefined;
    }
    try {
      return (await stat(filePath)).mtimeMs;
    } catch {
      return undefined;
    }
  }

  private switchTarget(workspaceId: WorkspaceId, file: string, sessionId: string | undefined) {
    const target = sessionId && this.records.get(sessionKey({ workspaceId, sessionId }));
    if (target && target.retiredSelection) {
      if (target.sessionFile !== file) throw new Error("The archived thread changed files.");
      return target;
    }
    // A valid replacement header at a known path must not bypass this guard.
    for (const record of this.records.values()) {
      if (record.retiredSelection && record.sessionFile === file)
        throw new Error("The archived thread changed on disk.");
    }
  }

  private checkSwitchOwner(target: ManagedSessionRecord) {
    // A second close keeps a retired record closed but cancels this switch.
    if (
      this.switchingRetired.get(target) !== (target.manualClose ?? 0) ||
      this.records.get(sessionKey(target.ref)) !== target
    )
      throw new Error("The archived thread changed during the switch.");
  }

  private async checkRetiredSwitch(
    target: ManagedSessionRecord,
    file: string,
    manager?: SessionManager,
  ) {
    const current = await this.catalogs.sessions.getSession(target.ref, { fresh: true });
    await verifyRetiredFile(target.ref, file);
    await this.checkWriterLease(sessionLeasePath(file));
    this.checkSwitchOwner(target);
    if (
      !target.closed ||
      !target.retiredSelection ||
      target.sessionFile !== file ||
      current?.sessionFilePath !== file ||
      (manager && manager.getSessionFile() !== file)
    )
      throw new Error("The archived thread changed during the switch.");
    if (manager) this.restoreSelection(target.ref, manager, target.retiredSelection);
  }

  private createCommandContextActions(
    record: ManagedSessionRecord,
  ): ExtensionCommandContextActions {
    return {
      waitForIdle: () => this.requireSession(record).waitForIdle(),
      newSession: async (options) => {
        const { cancelled } = await this.requireRuntime(record).newSession(options);
        await this.syncRecordAfterSessionMutation(record, { emitUpdate: true });
        return { cancelled };
      },
      fork: async (entryId, options) => {
        const result = await this.requireRuntime(record).fork(entryId, options);
        await this.syncRecordAfterSessionMutation(record, { emitUpdate: true });
        return { cancelled: result.cancelled };
      },
      navigateTree: async (targetId, options) => {
        const result = await this.requireSession(record).navigateTree(targetId, options);
        await this.syncRecordAfterSessionMutation(record, { emitUpdate: true });
        return { cancelled: result.cancelled };
      },
      switchSession: async (sessionPath, options) => {
        // switchSession adopts an arbitrary existing JSONL. Claim it before the
        // runtime opens it, mirroring the reopen path, so this seam can't fork
        // a session another process holds. The rebind then moves our lease.
        const target = this.switchTarget(
          record.workspace.workspaceId,
          sessionPath,
          await readSessionFileId(sessionPath),
        );
        if (target) {
          if (
            this.switchingRetired.has(target) ||
            this.ensureRecordInFlight.has(sessionKey(target.ref))
          )
            throw new Error("The thread is still opening. Try again shortly.");
          this.switchingRetired.set(target, target.manualClose ?? 0);
        }
        let claimedPath: string | undefined;
        let cancelled: boolean;
        try {
          claimedPath = await this.claimSessionLease(sessionPath);
          if (target) await this.checkRetiredSwitch(target, sessionPath);
          ({ cancelled } = await this.requireRuntime(record).switchSession(sessionPath, options));
        } finally {
          // A cancelled or failed switch never adopted this lease. Release
          // it before another opener can claim it using our process identity.
          if (claimedPath && record.leasePath !== claimedPath)
            await this.releaseLeasePath(claimedPath);
          if (target) this.switchingRetired.delete(target);
        }
        await this.syncRecordAfterSessionMutation(record, { emitUpdate: true });
        return { cancelled };
      },
      reload: () => this.runReload(record),
    };
  }

  private createExtensionUiContext(record: ManagedSessionRecord): ExtensionUIContext {
    const noOpTheme = extensionUiThemeStub;

    const createDialogPromise = <T>(
      opts: ExtensionUIDialogOptions | undefined,
      defaultValue: T,
      createRequest: (requestId: string) => HostUiRequest,
      parseResponse: (response: HostUiResponse) => T,
    ): Promise<T> => {
      // Shutdown hooks must not wait for a reply after this runtime retires.
      if (record.closed || !record.session || opts?.signal?.aborted) {
        return Promise.resolve(defaultValue);
      }
      const deleting = this.deletingWorkspaces.get(record.ref.workspaceId);
      if (deleting) {
        // On failure keep the original question. On success the record has
        // been closed, so the extension gets its normal shutdown response.
        return deleting.then(
          () => defaultValue,
          () => createDialogPromise(opts, defaultValue, createRequest, parseResponse),
        );
      }
      if (record.bindingExtensions && opts?.timeout === undefined) {
        return Promise.resolve(defaultValue);
      }

      const requestId = crypto.randomUUID();
      return new Promise((resolve, reject) => {
        let timeoutId: ReturnType<typeof setTimeout> | undefined;

        const cleanup = () => {
          if (timeoutId) {
            clearTimeout(timeoutId);
          }
          opts?.signal?.removeEventListener("abort", onAbort);
          record.pendingHostUiRequests.delete(requestId);
        };

        const onAbort = () => {
          cleanup();
          resolve(defaultValue);
          // pi closed the dialog itself (MCP sign-in aborts its "paste the URL" input once the
          // browser callback arrives), so the host has to take it down too.
          this.emitHostUiRequest(record, { kind: "dismiss", requestId });
        };

        opts?.signal?.addEventListener("abort", onAbort, { once: true });

        const timeoutMs = opts?.timeout;
        if (timeoutMs !== undefined) {
          timeoutId = setTimeout(() => {
            cleanup();
            resolve(defaultValue);
          }, timeoutMs);
        }

        record.pendingHostUiRequests.set(requestId, {
          resolve: (response) => {
            cleanup();
            resolve(parseResponse(response));
          },
          reject,
        });

        this.emitHostUiRequest(record, createRequest(requestId));
      });
    };

    return {
      select: (title, options, opts) =>
        createDialogPromise(
          opts,
          undefined,
          (requestId) => ({
            kind: "select",
            requestId,
            title,
            options,
            ...(opts?.timeout ? { timeoutMs: opts.timeout } : {}),
          }),
          (response) =>
            "cancelled" in response && response.cancelled
              ? undefined
              : "value" in response
                ? response.value
                : undefined,
        ),
      confirm: (title, message, opts) =>
        createDialogPromise(
          opts,
          false,
          (requestId) => ({
            kind: "confirm",
            requestId,
            title,
            message,
            ...(opts?.timeout ? { timeoutMs: opts.timeout } : {}),
          }),
          (response) =>
            "cancelled" in response && response.cancelled
              ? false
              : "confirmed" in response
                ? response.confirmed
                : false,
        ),
      input: (title, placeholder, opts) =>
        createDialogPromise(
          opts,
          undefined,
          (requestId) => ({
            kind: "input",
            requestId,
            title,
            ...(placeholder ? { placeholder } : {}),
            ...(opts?.timeout ? { timeoutMs: opts.timeout } : {}),
          }),
          (response) =>
            "cancelled" in response && response.cancelled
              ? undefined
              : "value" in response
                ? response.value
                : undefined,
        ),
      notify: (message, level) => {
        this.emitHostUiRequest(record, {
          kind: "notify",
          requestId: crypto.randomUUID(),
          message,
          ...(level ? { level } : {}),
        });
      },
      onTerminalInput: () => () => {},
      setStatus: (key, text) => {
        this.emitHostUiRequest(record, {
          kind: "status",
          requestId: crypto.randomUUID(),
          key,
          ...(text ? { text } : {}),
        });
      },
      setWorkingMessage: () => {},
      setWorkingVisible: () => {},
      setWorkingIndicator: () => {},
      setHiddenThinkingLabel: () => {},
      setWidget: (key, content: unknown, options?: ExtensionWidgetOptions) => {
        if (content === undefined || Array.isArray(content)) {
          const lines = content as readonly string[] | undefined;
          this.emitHostUiRequest(record, {
            kind: "widget",
            requestId: crypto.randomUUID(),
            key,
            ...(lines ? { lines } : {}),
            placement: options?.placement === "belowEditor" ? "belowComposer" : "aboveComposer",
          });
        }
      },
      setFooter: () => {},
      setHeader: () => {},
      setTitle: (title) => {
        this.emitHostUiRequest(record, {
          kind: "title",
          requestId: crypto.randomUUID(),
          title,
        });
      },
      // pi-gui does not render arbitrary TUI custom components. Throwing a
      // typed unsupported-host error allows extensions to catch and degrade,
      // while uncaught command paths fail fast and are surfaced cleanly by
      // the desktop host.
      custom: async () => {
        throw createUnsupportedHostUiError("custom");
      },
      pasteToEditor: (text) => {
        this.emitHostUiRequest(record, {
          kind: "editorText",
          requestId: crypto.randomUUID(),
          text,
        });
      },
      setEditorText: (text) => {
        this.emitHostUiRequest(record, {
          kind: "editorText",
          requestId: crypto.randomUUID(),
          text,
        });
      },
      getEditorText: () => record.extensionUiState.editorText ?? "",
      editor: (title, initialValue) =>
        createDialogPromise(
          undefined,
          undefined,
          (requestId) => ({
            kind: "editor",
            requestId,
            title,
            ...(initialValue ? { initialValue } : {}),
          }),
          (response) =>
            "cancelled" in response && response.cancelled
              ? undefined
              : "value" in response
                ? response.value
                : undefined,
        ),
      setEditorComponent: () => {},
      getEditorComponent: () => undefined,
      addAutocompleteProvider: () => {},
      get theme() {
        return noOpTheme;
      },
      getAllThemes: () => [],
      getTheme: () => undefined,
      setTheme: () => ({
        success: false,
        error: "Theme switching not supported in Mahoraga host UI",
      }),
      getToolsExpanded: () => false,
      setToolsExpanded: () => {},
    };
  }

  private isExtensionCommand(session: AgentSession, text: string): boolean {
    if (!text.trimStart().startsWith("/")) {
      return false;
    }
    const trimmed = text.trimStart();
    const spaceIndex = trimmed.indexOf(" ");
    const commandName = spaceIndex === -1 ? trimmed.slice(1) : trimmed.slice(1, spaceIndex);
    return Boolean(session.extensionRunner?.getCommand(commandName));
  }

  private async queuePrompt(
    session: AgentSession,
    text: string,
    deliverAs: SessionMessageDeliveryMode,
    images?: readonly {
      readonly type: "image";
      readonly data: string;
      readonly mimeType: string;
    }[],
  ): Promise<void> {
    if (deliverAs === "steer") {
      await session.steer(text, images ? [...images] : undefined);
      return;
    }
    await session.followUp(text, images ? [...images] : undefined);
  }

  private applySessionThinkingLevel(session: AgentSession, thinkingLevel: string): void {
    const availableLevels = session.getAvailableThinkingLevels();
    const effectiveLevel = clampThinkingLevel(
      thinkingLevel,
      availableLevels,
    ) as AgentSession["thinkingLevel"];
    if (effectiveLevel !== session.agent.state.thinkingLevel) {
      session.agent.state.thinkingLevel = effectiveLevel;
      session.sessionManager.appendThinkingLevelChange(effectiveLevel);
      return;
    }
    session.agent.state.thinkingLevel = effectiveLevel;
  }

  private async emitModelSelection(
    session: AgentSession,
    model: PiModelInfo,
    previousModel: AgentSession["model"],
  ): Promise<void> {
    const emitModelSelect = (
      session as unknown as {
        _emitModelSelect?: (
          nextModel: unknown,
          previousModel: unknown,
          source: string,
        ) => Promise<void>;
      }
    )._emitModelSelect;
    if (!emitModelSelect) {
      return;
    }
    await emitModelSelect.call(session, model, previousModel, "set");
  }

  private emitHostUiRequest(
    record: ManagedSessionRecord,
    request: Extract<SessionDriverEvent, { type: "hostUiRequest" }>["request"],
  ): void {
    this.applyExtensionUiRequest(record, request);
    this.queueDriverEvents(
      record,
      [
        {
          type: "hostUiRequest",
          sessionRef: record.ref,
          timestamp: nowIso(),
          request,
        },
      ],
      { persistSnapshot: false },
    );
  }

  /**
   * pi returns what went wrong while loading a session (an unknown or valueless
   * extension flag, a provider an extension failed to register) instead of
   * throwing; terminal pi prints these at startup, so show them as extension errors.
   */
  private reportLoadDiagnostics(record: ManagedSessionRecord, runtime: AgentSessionRuntime): void {
    for (const diagnostic of runtime.diagnostics) {
      const request: NotifyHostUiRequest = {
        kind: "notify",
        requestId: crypto.randomUUID(),
        level: diagnostic.type,
        message: diagnostic.message,
      };
      if (record.listeners.size > 0) this.emitHostUiRequest(record, request);
      else record.undeliveredLoadNotices.push(request);
    }
  }

  private emitExtensionError(
    record: ManagedSessionRecord,
    extensionPath: string,
    eventName: string,
    error: string,
  ): void {
    this.emitHostUiRequest(record, {
      kind: "notify",
      requestId: crypto.randomUUID(),
      level: "error",
      message: `[${extensionPath}] ${eventName}: ${error}`,
    });
  }

  private emitExtensionCompatibilityIssue(
    record: ManagedSessionRecord,
    issue: Extract<SessionDriverEvent, { type: "extensionCompatibilityIssue" }>["issue"],
  ): void {
    this.queueDriverEvents(
      record,
      [
        {
          type: "extensionCompatibilityIssue",
          sessionRef: record.ref,
          timestamp: nowIso(),
          issue,
        },
      ],
      { persistSnapshot: false },
    );
  }

  private applyExtensionUiRequest(
    record: ManagedSessionRecord,
    request: Extract<SessionDriverEvent, { type: "hostUiRequest" }>["request"],
  ): void {
    applyHostUiRequestToExtensionUiState(record.extensionUiState, request);
  }

  private clearExtensionUiState(record: ManagedSessionRecord): void {
    record.extensionUiState.statuses.clear();
    record.extensionUiState.widgets.clear();
    record.extensionUiState.title = undefined;
    record.extensionUiState.editorText = undefined;
  }

  private resetExtensionUi(record: ManagedSessionRecord): void {
    this.emitHostUiRequest(record, {
      kind: "reset",
      requestId: crypto.randomUUID(),
    });
    this.clearExtensionUiState(record);
    this.cancelPendingHostUiRequests(record);
  }

  private cancelPendingHostUiRequests(record: ManagedSessionRecord): void {
    for (const [requestId, pending] of [...record.pendingHostUiRequests.entries()]) {
      record.pendingHostUiRequests.delete(requestId);
      pending.resolve({ requestId, cancelled: true });
    }
  }

  private replayExtensionUiState(
    record: ManagedSessionRecord,
    listener: SessionEventListener,
  ): void {
    const timestamp = nowIso();

    for (const [key, text] of record.extensionUiState.statuses) {
      void Promise.resolve(
        listener({
          type: "hostUiRequest",
          sessionRef: record.ref,
          timestamp,
          request: {
            kind: "status",
            requestId: `replay:status:${key}`,
            key,
            text,
          },
        }),
      ).catch(() => {});
    }

    for (const widget of record.extensionUiState.widgets.values()) {
      void Promise.resolve(
        listener({
          type: "hostUiRequest",
          sessionRef: record.ref,
          timestamp,
          request: {
            kind: "widget",
            requestId: `replay:widget:${widget.key}`,
            key: widget.key,
            ...(widget.lines ? { lines: widget.lines } : {}),
            placement: widget.placement,
          },
        }),
      ).catch(() => {});
    }

    if (record.extensionUiState.title) {
      void Promise.resolve(
        listener({
          type: "hostUiRequest",
          sessionRef: record.ref,
          timestamp,
          request: {
            kind: "title",
            requestId: "replay:title",
            title: record.extensionUiState.title,
          },
        }),
      ).catch(() => {});
    }

    if (record.extensionUiState.editorText) {
      void Promise.resolve(
        listener({
          type: "hostUiRequest",
          sessionRef: record.ref,
          timestamp,
          request: {
            kind: "editorText",
            requestId: "replay:editorText",
            text: record.extensionUiState.editorText,
          },
        }),
      ).catch(() => {});
    }
  }

  private async syncRecordAfterSessionMutation(
    record: ManagedSessionRecord,
    options: { emitUpdate?: boolean } = {},
  ): Promise<void> {
    const session = this.requireSession(record);
    const previousKey = sessionKey(record.ref);
    const nextRef = {
      workspaceId: record.workspace.workspaceId,
      sessionId: session.sessionId,
    } satisfies SessionRef;
    const nextKey = sessionKey(nextRef);

    if (previousKey !== nextKey) {
      this.records.delete(previousKey);
      record.ref = nextRef;
      this.records.set(nextKey, record);
    }

    record.sessionFile = session.sessionFile ?? session.sessionManager.getSessionFile();
    record.title =
      session.sessionName?.trim() || record.title || deriveWorkspaceTitle(record.workspace);
    record.status = session.isStreaming ? "running" : "idle";
    record.runningRunId = session.isStreaming
      ? (record.runningRunId ?? crypto.randomUUID())
      : undefined;
    record.config = deriveSessionConfig(session.sessionManager);
    const displayMessages = displayMessagesFromSession(session.sessionManager);
    record.preview = extractPreview(
      displayMessages.filter((message) => !isHiddenCustomMessage(message)).at(-1),
    );
    record.sessionCommands = this.collectSessionCommands(session);
    // Tree navigation and reloads change which branch pi counts.
    this.refreshUsage(record);
    await this.persistSnapshot(record);
    if (options.emitUpdate) {
      await this.emit(record, sessionUpdatedEvent(record));
    }
  }

  private queueDriverEvents(
    record: ManagedSessionRecord,
    events: readonly SessionDriverEvent[],
    options?: {
      readonly persistSnapshot?: boolean;
    },
  ): void {
    if (events.length === 0) {
      return;
    }

    // A slow subscriber can hold this queue across retirement and even a
    // reopen of the same record. Deliver events in order, but only the
    // runtime that queued them may persist a snapshot.
    const { session, sessionFile, ref } = record;
    const listeners = [...record.listeners];
    const reportError = (error: unknown) => {
      console.warn(`[pi-sdk-driver] event queue work failed for ${sessionKey(ref)}:`, error);
    };
    record.eventQueue = chainRecoveringEventQueue(
      record.eventQueue,
      async () => {
        if (
          options?.persistSnapshot !== false &&
          session &&
          record.session === session &&
          !record.closed &&
          record.sessionFile === sessionFile &&
          this.records.get(sessionKey(ref)) === record
        ) {
          record.eventSnapshotWrite = this.persistSnapshot(record);
          try {
            await record.eventSnapshotWrite;
          } catch (error) {
            // Losing the catalog row must not swallow an already completed run.
            // emit still checks the original listeners and runtime file below.
            reportError(error);
          } finally {
            delete record.eventSnapshotWrite;
          }
        }
        for (const event of events) {
          await this.emit(record, event, { session, sessionFile, listeners });
        }
      },
      reportError,
    );
  }

  /**
   * Saves which reply a stopped run left newest, straight to the catalog for the session the
   * run belonged to: a queued snapshot write could land after a session switch re-keys the
   * record. The record keeps a copy for snapshots only; the guarded archive reads the catalog.
   */
  private markStoppedReply(record: ManagedSessionRecord, replyId: string | undefined): void {
    record.stoppedReplyId = replyId;
    const ref = { ...record.ref };
    const key = sessionKey(ref);
    const settled = () => {
      if (this.stopMarkWrites.get(key) === write) this.stopMarkWrites.delete(key);
    };
    const write: Promise<void> = this.catalogs.sessions.setStoppedReplyId(ref, replyId).then(
      () => {
        this.failedStopMarkWrites.delete(key);
        settled();
      },
      (error: unknown) => {
        this.failedStopMarkWrites.add(key);
        settled();
        console.warn(`[pi-sdk-driver] saving the stopped run for ${key} failed:`, error);
      },
    );
    this.stopMarkWrites.set(key, write);
  }

  private handleAgentEvent(record: ManagedSessionRecord, event: AgentSessionEvent): void {
    const mapped = this.mapAgentEvent(record, event);
    if (mapped.length === 0) {
      if (event.type === "agent_settled" || event.type === "compaction_end") {
        this.whenIdle(record);
      }
      return;
    }

    this.queueDriverEvents(record, mapped, {
      persistSnapshot: shouldPersistSnapshotForAgentEvent(event.type),
    });
    if (event.type === "agent_settled" || event.type === "compaction_end") {
      this.whenIdle(record);
    }
  }

  private mapAgentEvent(
    record: ManagedSessionRecord,
    event: AgentSessionEvent,
  ): SessionDriverEvent[] {
    const timestamp = nowIso();

    switch (event.type) {
      case "agent_start":
        if (record.abortOnRunStart && record.session) {
          record.abortOnRunStart = false;
          record.session.abort().catch((error: unknown) => {
            console.warn("[pi-sdk-driver] deferred abort failed", error);
          });
        }
        record.runningRunId ??= crypto.randomUUID();
        record.pendingRunOutcome = undefined;
        this.markStoppedReply(record, undefined);
        record.runAwaitingSettle = true;
        record.status = "running";
        return [sessionUpdatedEvent(record)];
      case "turn_start":
        record.status = "running";
        return [sessionUpdatedEvent(record)];
      case "message_start":
      case "message_end":
        // pi emits both for a user message; only the start may match, or a second queued
        // message with the same text would count as started too.
        if (event.type === "message_start" && event.message.role === "user") {
          const queuedMessage =
            takeStartingQueuedMessage(record, timestamp) ??
            reconcileQueuedMessagesForStartedUserMessage(record, event.message, timestamp);
          if (queuedMessage) {
            record.startedQueuedMessageIds.add(queuedMessage.id);
            this.updatePreviewFromMessage(record, event.message);
            return [
              {
                type: "queuedMessageStarted" as const,
                sessionRef: record.ref,
                timestamp,
                message: queuedMessage,
              },
              sessionUpdatedEvent(record),
            ];
          }
        }
        this.updatePreviewFromMessage(record, event.message);
        if (event.type === "message_end" && event.message.role === "custom") {
          this.appendCustomMessageItem(record, event.message);
        }
        if (event.type === "message_end" && event.message.role === "assistant") {
          return toDriverEvents(
            { type: "assistantMessageEnded", sessionRef: record.ref, timestamp },
            record,
          );
        }
        return [sessionUpdatedEvent(record)];
      case "message_update":
        this.updatePreviewFromMessage(record, event.message);
        if (
          event.message.role === "assistant" &&
          event.assistantMessageEvent.type === "text_delta"
        ) {
          return toDriverEvents(
            {
              type: "assistantDelta" as const,
              sessionRef: record.ref,
              timestamp,
              text: event.assistantMessageEvent.delta ?? "",
            },
            record,
          );
        }
        return [sessionUpdatedEvent(record)];
      case "tool_execution_start":
        record.status = "running";
        return toDriverEvents(
          {
            type: "toolStarted" as const,
            sessionRef: record.ref,
            timestamp,
            toolName: event.toolName,
            callId: event.toolCallId,
            ...(event.parentToolCallId ? { parentCallId: event.parentToolCallId } : {}),
            input: event.args,
          },
          record,
        );
      case "tool_execution_update":
        return toDriverEvents(
          {
            type: "toolUpdated" as const,
            sessionRef: record.ref,
            timestamp,
            callId: event.toolCallId,
            ...(typeof event.partialResult === "string" ? { text: event.partialResult } : {}),
            ...(typeof event.partialResult === "number" ? { progress: event.partialResult } : {}),
          },
          record,
        );
      case "tool_execution_end":
        return toDriverEvents(
          {
            type: "toolFinished" as const,
            sessionRef: record.ref,
            timestamp,
            callId: event.toolCallId,
            success: !event.isError,
            // Match the saved tool result. Pi 0.99 results can also carry structuredContent
            // (up to 1 MiB of bash output) that Pi never saves.
            output: persistedToolOutput(event.result),
          },
          record,
        );
      case "turn_end":
        // The reply is persisted by turn_end, so pi's context count includes it.
        this.refreshUsage(record);
        return [sessionUpdatedEvent(record)];
      case "compaction_end":
        this.refreshUsage(record);
        return [sessionUpdatedEvent(record)];
      case "entry_appended":
        if (isExtensionCardEntry(event.entry) || isExtensionPinEntry(event.entry)) {
          return [
            {
              type: "transcriptItemAppended" as const,
              sessionRef: record.ref,
              timestamp,
              item: isExtensionPinEntry(event.entry)
                ? transcriptItemFromPinEntry(event.entry)
                : transcriptItemFromCardEntry(event.entry),
              ...(record.runningRunId ? { runId: record.runningRunId } : {}),
            },
          ];
        }
        // Custom messages an extension returns from a turn or settle boundary.
        if (event.entry.type === "custom_message") {
          const item = customMessageTranscriptItem(
            { ...event.entry, role: "custom" },
            event.entry.id,
            event.entry.timestamp,
          );
          return item ? this.customMessageItemEvents(record, item) : [];
        }
        // Cache-warming refreshes land as usage entries. pi announces them
        // before rescheduling the next refresh, so read once it has.
        if (event.entry.type !== "usage") return [];
        queueMicrotask(() => {
          if (record.closed) return;
          this.refreshUsage(record);
          this.queueDriverEvents(record, [sessionUpdatedEvent(record)], { persistSnapshot: false });
        });
        return [];
      case "agent_end": {
        // Pi can retry or continue from agent_before_settle after agent_end.
        // Keep one desktop run alive until Pi publishes its settled boundary.
        const outcome = determineRunOutcome(event.messages, record.cancellationRequested);
        record.pendingRunOutcome =
          outcome.status === "failed" && record.session
            ? {
                status: "failed",
                error: describeModelRefusal(
                  outcome.error,
                  record.session.model,
                  record.session.modelRuntime,
                ),
              }
            : outcome;
        return [sessionUpdatedEvent(record)];
      }
      case "agent_settled": {
        const outcome = record.cancellationRequested
          ? { status: "cancelled" as const }
          : record.pendingRunOutcome;
        record.pendingRunOutcome = undefined;
        // pi captures `aborted` before awaiting extension agent_settled handlers, so a Stop
        // the driver accepted during them counts too, even if another prompt came since.
        const stopped = event.aborted || record.stopBeforeSettle;
        record.cancellationRequested = false;
        record.runAwaitingSettle = false;
        record.stopBeforeSettle = false;
        this.markStoppedReply(
          record,
          stopped && record.session
            ? newestReplyEntryId(record.session.sessionManager.getBranch())
            : undefined,
        );
        const runId = record.runningRunId;
        record.runningRunId = undefined;
        record.status = outcome?.status === "failed" ? "failed" : "idle";
        record.updatedAt = timestamp;
        if (outcome?.status === "failed") {
          record.preview = outcome.error.message;
        }
        if (record.session) {
          record.sessionCommands = this.collectSessionCommands(record.session);
        }
        // Cache warming is armed or stopped once the run settles.
        this.refreshUsage(record);

        // User cancellation is neither successful completion nor a runtime
        // failure. Publish idle without triggering completion/failure consumers.
        if (!outcome || outcome.status === "cancelled") return [sessionUpdatedEvent(record)];

        return toDriverEvents(
          outcome.status === "completed"
            ? {
                type: "runCompleted" as const,
                sessionRef: record.ref,
                timestamp,
                snapshot: buildSnapshot(record),
              }
            : {
                type: "runFailed" as const,
                sessionRef: record.ref,
                timestamp,
                error: outcome.error,
              },
          record,
          runId,
        );
      }
      default:
        return [];
    }
  }

  private refreshUsage(record: ManagedSessionRecord): void {
    const session = record.session;
    if (!session) {
      record.usage = undefined;
      return;
    }
    try {
      const provider = session.model?.provider;
      record.usage = readSessionUsage(
        session,
        provider ? this.planLimitsByProvider.get(provider) : undefined,
      );
    } catch (error) {
      console.warn("[pi-sdk-driver] reading session usage failed", error);
    }
  }

  /**
   * Pi persists an idle custom message before its message_end, so its entry is the leaf;
   * a queued or turn-starting one is persisted just after, once this emit returns.
   */
  private appendCustomMessageItem(
    record: ManagedSessionRecord,
    message: Extract<AgentSessionEvent, { type: "message_end" }>["message"],
  ): void {
    const createdAt = nowIso();
    const draft = customMessageTranscriptItem(message as Record<string, unknown>, "", createdAt);
    if (!draft) return;
    const append = (entryId: string) => {
      this.queueDriverEvents(
        record,
        this.customMessageItemEvents(record, { ...draft, id: entryId }),
        {
          persistSnapshot: false,
        },
      );
    };
    const find = (depth: number) => {
      const sessionManager = record.session?.sessionManager;
      return sessionManager
        ? findCustomMessageEntryId(sessionManager, message, record.appendedCustomEntryIds, depth)
        : undefined;
    };
    // Checking the leaf first matters: two idle sends with equal text are both persisted
    // before a microtask runs, and a later scan would hand them each other's ids.
    const leafId = find(1);
    if (leafId) {
      append(leafId);
      return;
    }
    queueMicrotask(() => {
      if (record.closed) return;
      const entryId = find(20);
      if (entryId) append(entryId);
      else
        console.warn(
          `[pi-sdk-driver] custom message entry not found for ${sessionKey(record.ref)}`,
        );
    });
  }

  private customMessageItemEvents(
    record: ManagedSessionRecord,
    item: SessionTranscriptCustomMessage,
  ): SessionDriverEvent[] {
    record.appendedCustomEntryIds.add(item.id);
    return [
      {
        type: "transcriptItemAppended",
        sessionRef: record.ref,
        timestamp: item.createdAt,
        item,
        ...(record.runningRunId ? { runId: record.runningRunId } : {}),
      },
    ];
  }

  private updatePreviewFromMessage(record: ManagedSessionRecord, message: unknown): void {
    const preview = extractPreview(message);
    if (preview) {
      record.preview = preview;
    }
  }

  private async emit(
    record: ManagedSessionRecord,
    event: SessionDriverEvent,
    queued?: Pick<ManagedSessionRecord, "session" | "sessionFile"> & {
      listeners: readonly SessionEventListener[];
    },
  ): Promise<void> {
    const notify = async (listener: SessionEventListener) => {
      try {
        // A previous listener may itself archive, reopen or switch threads.
        // A replacement owns persistence, but the original subscribers still
        // need the run's events. Refresh only from the same conversation.
        if (queued) {
          if (!record.listeners.has(listener)) return;
          const key = sessionKey(event.sessionRef);
          const current = this.records.get(key);
          if (sessionKey(record.ref) !== key) {
            // A switch moves the record and attaches the destination's listeners.
            // Finish the original run, never replay old UI or refresh its new thread.
            if (event.runId && (!current || current.sessionFile === queued.sessionFile))
              await listener(event);
            return;
          }
          if (
            !current ||
            sessionKey(current.ref) !== key ||
            current.sessionFile !== queued.sessionFile ||
            record.sessionFile !== queued.sessionFile
          )
            return;
          if (event.type === "runCompleted") {
            // A later turn owns the current usage, preview and outcome. Keep
            // this run intact, even if a listener reopened the thread.
            const snapshot = {
              ...event.snapshot,
              workspace: { ...current.workspace },
              title: current.title.trim() || deriveWorkspaceTitle(current.workspace),
            };
            if (current.archivedAt === undefined) delete snapshot.archivedAt;
            else snapshot.archivedAt = current.archivedAt;
            await listener({ ...event, snapshot });
            return;
          }
          if (
            event.type === "sessionUpdated" &&
            (current !== record ||
              current.closed ||
              current.session !== queued.session ||
              current.archivedAt !== event.snapshot.archivedAt)
          ) {
            await listener({ ...event, snapshot: sessionUpdatedEvent(current).snapshot });
            return;
          }
        }
        await listener(event);
      } catch (error) {
        // Isolate listeners: one throwing must not skip the remaining ones or
        // reject the caller (which would poison the event queue).
        console.warn(
          `[pi-sdk-driver] session listener failed for ${sessionKey(record.ref)}:`,
          error,
        );
      }
    };
    const listeners = queued?.listeners ?? [...record.listeners];
    if (event.type === "sessionUpdated") {
      // Offer the snapshot to every subscriber before yielding. Waiting between
      // subscribers lets an older update overtake a newer send or reentrant Stop.
      await Promise.all(listeners.map(notify));
    } else {
      for (const listener of listeners) await notify(listener);
    }
  }

  private beginArchiveWrite(record: ManagedSessionRecord, archivedAt: string | undefined) {
    // An accepted send supersedes even a provisional restore with the same value.
    this.coldArchiveWrites.delete(sessionKey(record.ref));
    const write = { before: record.archivedAt };
    record.archivedAt = archivedAt;
    return write;
  }

  private async persistSnapshot(
    record: ManagedSessionRecord,
    archive?: { before: string | undefined },
    refreshed = false,
  ): Promise<void> {
    const key = sessionKey(record.ref);
    const previous = record.catalogBinding;
    const session = record.session;
    if (previous && previous.file !== record.sessionFile) {
      if (archive) record.archivedAt = archive.before;
      throw new Error("The thread changed in the catalog.");
    }
    const snapshot = buildSnapshot(record);
    const entry = catalogMetadata(record, snapshot);
    // A rename or other independent snapshot must not commit an optimistic
    // archive, nor overwrite one that committed while its answer was pending.
    const adopted = this.coldArchiveWrites.get(key)?.adopted;
    if (adopted) {
      if (record.closed || record.session !== adopted.session || this.records.get(key) !== record)
        return;
      if (
        record.sessionFile !== adopted.sessionFile ||
        !(await this.catalogs.sessions.updateSessionKeepingArchive?.(entry))
      )
        throw new Error("The catalog could not update this archived thread safely.");
      return;
    }
    // A different supervisor can restore or archive this file while we hold
    // the runtime lease. Ordinary snapshots must merge into that decision.
    const binding = entry.sessionFilePath ? { file: entry.sessionFilePath } : undefined;
    record.catalogBinding = binding;
    const sessions = this.catalogs.sessions;
    let archivedAt = snapshot.archivedAt;
    let promoted = false;
    if (archive) record.archiveWrite = archive;
    try {
      if (previous) {
        if (archive && sessions.setArchivedAtForFile) {
          const current = await sessions.setArchivedAtForFile(
            entry.sessionRef,
            previous.file,
            archivedAt,
            { ...previous, snapshot: entry },
          );
          if (current?.sessionFilePath !== previous.file)
            throw new Error("The catalog could not update this thread safely.");
          return;
        }
        const atomic = !archive && sessions.updateSessionKeepingArchive;
        if (atomic && !(await atomic.call(sessions, entry, previous)))
          throw new Error("The catalog could not update this thread safely.");
        if (atomic) promoted = true;
        if (!archive && binding !== record.catalogBinding) return;
        const current = await sessions.getSession(
          entry.sessionRef,
          atomic ? undefined : { fresh: true },
        );
        const file =
          current?.sessionFilePath ??
          (current && !promoted && previous.allowIndex
            ? await this.catalogs.getSessionFile(entry.sessionRef)
            : undefined);
        if (binding !== record.catalogBinding) {
          if (!archive || record.archiveWrite !== archive) return;
          // Rebuild the snapshot with a concurrent rename and check its file
          // again. A second overlap cannot be verified by a whole-row store.
          if (
            refreshed ||
            record.closed ||
            record.catalogBinding?.file !== previous.file ||
            record.sessionFile !== previous.file ||
            record.session !== session ||
            sessionKey(record.ref) !== key
          )
            throw new Error("The thread changed in the catalog.");
          return await this.persistSnapshot(record, archive, true);
        }
        if (!current || current.workspaceId !== entry.workspaceId)
          throw new Error("The thread changed in the catalog.");
        if (file !== previous.file) throw new Error("The thread changed in the catalog.");
        if (record.archivedAt !== snapshot.archivedAt || this.coldArchiveWrites.has(key)) return;
        if (!archive) {
          archivedAt = current.archivedAt;
          if (!record.archiveWrite) record.archivedAt = archivedAt;
        }
        if (atomic) return;
      }
      await sessions.upsertSession({
        ...entry,
        ...(archivedAt !== undefined ? { archivedAt } : {}),
      });
    } catch (error) {
      // A rejected promotion still owns the original index. Invalidate
      // delayed readers, but never grant index access to a newer writer.
      if (!promoted && record.catalogBinding === binding && previous?.allowIndex)
        record.catalogBinding = { ...previous };
      if (archive && record.archiveWrite === archive && record.archivedAt === archivedAt)
        record.archivedAt = archive.before;
      throw error;
    } finally {
      if (archive && record.archiveWrite === archive) delete record.archiveWrite;
    }
    // An existing file already owns its index. Writing the index again
    // after the row risks undoing an intervening deletion or rebind.
    if (binding && !previous) await this.catalogs.setSessionFile(entry.sessionRef, binding.file);
  }

  private collectSessionCommands(session: AgentSession): RuntimeCommandRecord[] {
    const commands: RuntimeCommandRecord[] = [];

    for (const command of getRegisteredCommands(session)) {
      commands.push({
        name: normalizeRuntimeCommandName(command.invocationName ?? command.name),
        ...(command.description ? { description: command.description } : {}),
        source: "extension",
        sourceInfo: runtimeSourceInfoFromLoose(command.sourceInfo, {
          path: command.extensionPath ?? `<extension:${command.name}>`,
          source: "extension",
        }),
      });
    }

    for (const template of getPromptTemplates(session)) {
      commands.push({
        name: normalizeRuntimeCommandName(template.name),
        ...(template.description ? { description: template.description } : {}),
        source: "prompt",
        sourceInfo: runtimeSourceInfoFromLoose(template.sourceInfo, {
          path: template.filePath ?? `<prompt:${template.name}>`,
          source: "prompt",
        }),
      });
    }

    for (const skill of getSkills(session)) {
      commands.push({
        name: skillCommandName(skill.name),
        description: skill.description,
        source: "skill",
        sourceInfo: runtimeSourceInfoFromLoose(skill.sourceInfo, {
          path: skill.filePath ?? `<skill:${skill.name}>`,
          source: skill.source ?? "skill",
        }),
      });
    }

    return commands;
  }

  private async deriveWorkspaceSortOrder(workspaceId: string): Promise<number> {
    const current = await this.catalogs.workspaces.getWorkspace(workspaceId);
    if (current) {
      return current.sortOrder;
    }
    const listing = await this.catalogs.workspaces.listWorkspaces();
    return listing.workspaces.length;
  }

  private async touchWorkspace(workspaceId: WorkspaceId): Promise<void> {
    await this.runWorkspaceMutation(workspaceId, () => this.touchWorkspaceNow(workspaceId));
  }

  private async touchWorkspaceNow(
    workspaceId: WorkspaceId,
  ): Promise<WorkspaceCatalogSnapshot["workspaces"][number] | undefined> {
    const current = await this.catalogs.workspaces.getWorkspace(workspaceId);
    if (!current) {
      return undefined;
    }

    const touched = {
      ...current,
      lastOpenedAt: nowIso(),
    };
    await this.catalogs.workspaces.upsertWorkspace(touched);
    return touched;
  }

  private async registerWorkspaceRef(workspace: WorkspaceRef): Promise<void> {
    await this.runWorkspaceMutation(workspace.workspaceId, () =>
      this.registerWorkspaceRefNow(workspace),
    );
  }

  private async registerWorkspaceRefNow(workspace: WorkspaceRef): Promise<void> {
    const current = await this.catalogs.workspaces.getWorkspace(workspace.workspaceId);
    await this.catalogs.workspaces.upsertWorkspace({
      workspaceId: workspace.workspaceId,
      path: workspace.path,
      displayName: workspace.displayName ?? current?.displayName ?? deriveWorkspaceTitle(workspace),
      lastOpenedAt: nowIso(),
      sortOrder: current?.sortOrder ?? (await this.deriveWorkspaceSortOrder(workspace.workspaceId)),
      pinned: current?.pinned ?? false,
    });
  }

  private async runWorkspaceMutation<T>(
    workspaceId: WorkspaceId,
    mutation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.workspaceMutationQueues.get(workspaceId) ?? Promise.resolve();
    const result = previous.catch(() => undefined).then(mutation);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    this.workspaceMutationQueues.set(workspaceId, settled);

    try {
      return await result;
    } finally {
      if (this.workspaceMutationQueues.get(workspaceId) === settled) {
        this.workspaceMutationQueues.delete(workspaceId);
      }
    }
  }

  private sessionEntryFromInfo(
    workspace: WorkspaceRef,
    info: SessionInfo,
    runtimeRecord?: ManagedSessionRecord,
    existingEntry?: SessionCatalogSnapshot["sessions"][number],
  ): SessionCatalogSnapshot["sessions"][number] {
    const runtimeSnapshot =
      runtimeRecord && runtimeRecord.session && !runtimeRecord.closed
        ? buildSnapshot(runtimeRecord)
        : undefined;
    const previewSnippet = runtimeSnapshot?.preview ?? previewFromSessionInfo(info);
    const archivedAt = runtimeSnapshot?.archivedAt ?? existingEntry?.archivedAt;
    const titleFromInfo = titleFromSessionInfo(info);
    const entry: SessionCatalogSnapshot["sessions"][number] = {
      sessionRef: {
        workspaceId: workspace.workspaceId,
        sessionId: info.id,
      },
      workspaceId: workspace.workspaceId,
      title:
        runtimeSnapshot?.title ?? resolvedCatalogSessionTitle(existingEntry?.title, titleFromInfo),
      updatedAt: runtimeSnapshot?.updatedAt ?? info.modified.toISOString(),
      status: runtimeSnapshot?.status ?? "idle",
      sessionFilePath: info.path,
    };
    if (archivedAt) {
      entry.archivedAt = archivedAt;
    }
    if (previewSnippet !== undefined) {
      entry.previewSnippet = previewSnippet;
    }
    return entry;
  }

  private finishDeferredRetirement(record: ManagedSessionRecord, session: AgentSession) {
    const pending = this.deferredRetirements.get(session);
    if (
      !pending ||
      record.runtimeMutations ||
      record.queueStop?.pending.size ||
      record.reloadPending ||
      record.reloadInFlight
    )
      return;
    this.deferredRetirements.delete(session);
    return this.retireArchivedRuntime(record, session, pending.archivedAt, pending.reason);
  }

  // Archiving working threads still only hides them. In particular, never abort a
  // turn or discard a queue, dialog or an accepted send. Recheck after persistence
  // and listeners, which may have revived the thread or replaced its runtime.
  private async retireArchivedRuntime(
    record: ManagedSessionRecord,
    session: AgentSession | undefined,
    archivedAt: string,
    reason: "archive" | "metadata" = "archive",
  ): Promise<void> {
    if (
      !session ||
      (reason === "metadata" && !record.metadataOnly) ||
      record.session !== session ||
      !record.runtime ||
      !record.sessionFile ||
      record.archivedAt !== archivedAt ||
      record.closed
    ) {
      return;
    }
    if (
      record.runtimeMutations > 0 ||
      record.queueStop?.pending.size ||
      record.reloadPending ||
      record.reloadInFlight
    ) {
      // An explicit open cancels a metadata borrow, never an actual archive.
      if (reason === "archive" || !this.deferredRetirements.has(session))
        this.deferredRetirements.set(session, { archivedAt, reason });
      return;
    }
    if (record.bindingExtensions || hasArchiveWork(record, session, true)) return;
    const removing = this.workspaceRemovals.get(record.ref.workspaceId);
    if (removing) {
      // Removal drains runtime work. Never make that work wait on removal.
      // A successful removal owns disposal. On failure recheck the same archive.
      void removing
        .catch(() => this.retireArchivedRuntime(record, session, archivedAt, reason))
        .catch(() => console.warn("[pi-sdk-driver] Could not retire an archived thread."));
      return;
    }
    // Keep only identifiers and display state, never the model object,
    // provider credentials, tool definitions, or the retiring runtime.
    const leaf = session.sessionManager.getLeafId();
    const tip = session.sessionManager.getEntries().at(-1)?.id ?? null;
    // Pi uses an unknown/unknown placeholder when no model has been set.
    const model = session.model;
    record.retiredSelection = {
      legacyArchive: !this.catalogs.sessions.setArchivedAtForFile,
      ...(model &&
      !(model.provider === "unknown" && model.id === "unknown" && model.api === "unknown")
        ? { model: { provider: model.provider, id: model.id } }
        : {}),
      thinkingLevel: session.thinkingLevel,
      tools: new Set(session.getActiveToolNames()),
      leaf,
      ...(leaf !== tip ? { branch: leaf } : {}),
    };
    record.retiredOutcome = sessionRunOutcome({ session, stoppedReplyId: record.stoppedReplyId });
    record.closed = true;
    record.unsubscribeAgent?.();
    record.unsubscribeAgent = undefined;
    const runtime = record.runtime;
    record.runtime = undefined;
    record.session = undefined;
    record.sessionCommands = [];
    this.retiring.add(record);
    // The whole window shares one command queue. Detach here and let only
    // reopening this thread or removing its folder wait for its extensions.
    record.archiveShutdown = this.trackRuntimeWork(record.ref.workspaceId, async () => {
      await Promise.resolve(); // Install the fence before any re-entrant hook.
      try {
        await runtime.dispose();
      } catch {
        console.warn("[pi-sdk-driver] Could not finish shutting down an archived thread.");
      } finally {
        // Only one queued write can be in progress. Its queue handles errors.
        // Never wait for the listeners themselves: they can await a reopen.
        await record.eventSnapshotWrite?.catch(() => undefined);
        await this.releaseSessionLease(record);
        this.retiring.delete(record);
        // Shutdown hooks can write UI too. Clear their final state before reopening.
        try {
          this.resetExtensionUi(record);
        } finally {
          delete record.archiveShutdown;
        }
      }
    }).catch(() => {
      console.warn("[pi-sdk-driver] Could not finish clearing an archived thread.");
    });
  }

  // Older catalogs can write only a whole row. Claim the file just for the
  // fresh read and write, without restarting tools. Use a distinct token so
  // even an opener in this supervisor cannot share or release our lease.
  private async writeLegacyArchive(
    record: ManagedSessionRecord,
    file: string,
    intent: ArchiveIntent,
  ) {
    const ref = record.ref;
    const key = sessionKey(ref);
    const selection = record.retiredSelection;
    if (record.archiveShutdown)
      await waitForShutdown(
        record.archiveShutdown,
        "The archived thread is still closing. Try again shortly.",
      );
    if (this.leasesClosed) throw new Error("Cannot change the archive while quitting.");
    return this.trackRuntimeWork(ref.workspaceId, () =>
      this.trackLeaseWork(async () => {
        const lease = sessionLeasePath(file);
        const staleness = await this.leaseStaleness();
        const self = { ...staleness.self, token: crypto.randomUUID() };
        const result = await acquireLeaseFile(lease, { ...staleness, self });
        if (result.status === "held") throw new SessionLeasedError(file, result.holder, self);
        try {
          await verifyRetiredFile(ref, file);
          const current = await this.catalogs.sessions.getSession(ref, { fresh: true });
          if (
            this.coldArchiveWrites.get(key) !== intent ||
            this.records.get(key) !== record ||
            !record.closed ||
            record.retiredSelection !== selection ||
            current?.sessionFilePath !== file
          )
            return;
          if (current.archivedAt === intent.archivedAt) return current;
          const next = { ...current };
          if (intent.archivedAt === undefined) delete next.archivedAt;
          else next.archivedAt = intent.archivedAt;
          await this.catalogs.sessions.upsertSession(next);
          return next;
        } finally {
          await releaseLeaseFile(lease, self);
        }
      }),
    );
  }

  private async updateArchivedState(
    sessionRef: SessionRef,
    archivedAt: string | undefined,
  ): Promise<void> {
    const key = sessionKey(sessionRef);
    this.assertWorkspaceAvailable(sessionRef.workspaceId);
    const intent: ArchiveIntent = { workspaceId: sessionRef.workspaceId, archivedAt };
    const superseded = this.coldArchiveWrites.delete(key);
    // A completed request during this open outranks its original catalog read.
    // Never roll back to another provisional request we just superseded.
    const previous = superseded ? undefined : this.openingArchiveStates.get(key);
    if (this.openingArchiveStates.has(key)) this.openingArchiveStates.set(key, intent);
    let record = this.records.get(key);
    const retired = record?.closed && !record.session ? record.retiredSelection : undefined;
    if (retired) delete retired.catalogRead;
    if (record && !retired) {
      if (!superseded && record.archivedAt === archivedAt) {
        // A retired supervisor can archive this file even while we own its
        // runtime lease. Restore only that flag, never our stale snapshot.
        const { sessions } = this.catalogs;
        const binding = record.catalogBinding;
        if (
          archivedAt === undefined &&
          record.session &&
          binding?.file &&
          sessions.setArchivedAtForFile
        ) {
          // Invalidate an older read, but keep the index binding until promotion succeeds.
          const pending = { ...binding };
          record.catalogBinding = pending;
          const current = await sessions.setArchivedAtForFile(
            sessionRef,
            binding.file,
            undefined,
            binding,
          );
          if (current?.sessionFilePath !== binding.file)
            throw new Error("The catalog could not update this archived thread safely.");
          if (record.catalogBinding === pending) record.catalogBinding = { file: binding.file };
        }
        return;
      }
    } else {
      this.coldArchiveWrites.set(key, intent);
      try {
        // A cold row may identify its file only through the legacy index.
        // Start both reads from the same catalog generation, before either
        // can yield to a replacement. Only an actual opener can promote it.
        const [entry, index] = await Promise.all([
          this.catalogs.sessions.getSession(sessionRef),
          !retired && this.catalogs.sessions.setArchivedAtForFile
            ? this.catalogs.getSessionFile(sessionRef)
            : undefined,
        ]);
        // Wait only for a delete already committing, never for a startup or
        // shutdown that may itself be waiting for this read.
        const deleting = this.deletingWorkspaces.get(sessionRef.workspaceId);
        if (deleting) await deleting.catch(() => undefined);
        // Only the latest caller owns this write, even when timestamps match.
        if (this.coldArchiveWrites.get(key) !== intent) return;
        record = this.records.get(key);
        // A retired record retains local choices, not ownership of the
        // catalog. Merge only the archive flag into the current entry.
        if (!record || retired) {
          if (!entry) throw new Error(`Session ${key} is not in the catalog.`);
          if (retired && (!entry.sessionFilePath || record?.sessionFile !== entry.sessionFilePath))
            throw new Error("The archived thread changed in the catalog.");
          if (
            record &&
            (record.closed ? record.retiredSelection !== retired : record.archivedAt !== archivedAt)
          )
            return;
          // A never-opened catalog entry may have no file or use a legacy
          // store. A retired runtime must never fall back to a stale upsert.
          let current;
          if (
            retired?.legacyArchive &&
            record &&
            entry.sessionFilePath &&
            !this.catalogs.sessions.setArchivedAtForFile
          ) {
            current = await this.writeLegacyArchive(record, entry.sessionFilePath, intent);
          } else if (!retired && !this.catalogs.sessions.setArchivedAtForFile) {
            if (entry.archivedAt === archivedAt) return;
            current = { ...entry };
            if (archivedAt === undefined) delete current.archivedAt;
            else current.archivedAt = archivedAt;
            await this.catalogs.sessions.upsertSession(current);
          } else {
            current = await this.catalogs.sessions.setArchivedAtForFile?.(
              sessionRef,
              entry.sessionFilePath,
              archivedAt,
              entry.sessionFilePath === undefined ? { expectedIndex: index ?? null } : undefined,
            );
          }
          if (this.coldArchiveWrites.get(key) !== intent) return;
          if (!current)
            throw new Error("The catalog could not update this archived thread safely.");
          record = this.records.get(key);
          if (!record) return;
          if (record.closed) {
            if (!retired || record.retiredSelection !== retired) return;
            // The catalog can carry another writer's reply or Stop, but it
            // cannot tell us that reply's outcome. Let Pi supply it on open.
            if (
              record.updatedAt !== current.updatedAt ||
              record.status !== current.status ||
              record.preview !== current.previewSnippet ||
              record.stoppedReplyId !== current.stoppedReplyId
            )
              delete record.retiredOutcome;
            applyCatalogFields(record, current);
            record.archivedAt = archivedAt;
          } else {
            // A cold open can adopt this request during the catalog write.
            // Retire only that runtime, never a replacement under the same key.
            const adopted = intent.adopted;
            if (
              !adopted ||
              adopted.replacement ||
              record.session !== adopted.session ||
              record.sessionFile !== adopted.sessionFile ||
              record.sessionFile !== current.sessionFilePath
            )
              return;
          }
          if (record.archivedAt === archivedAt) {
            const session = record.session;
            await this.emit(record, sessionUpdatedEvent(record));
            if (archivedAt) await this.retireArchivedRuntime(record, session, archivedAt);
          }
          return;
        }
        // Open already copied this request. Persist the live snapshot unless
        // a later action (e.g. sending a message) changed the archive state.
        if (record.archivedAt !== archivedAt) return;
      } catch (error) {
        if (this.coldArchiveWrites.get(key) === intent) {
          if (this.openingArchiveStates.get(key) === intent)
            this.openingArchiveStates.set(key, previous);
          const live = this.records.get(key);
          const adopted = intent.adopted;
          if (
            adopted &&
            live &&
            !live.closed &&
            live.session === adopted.session &&
            live.sessionFile === adopted.sessionFile &&
            live.archivedAt === archivedAt
          ) {
            live.archivedAt = previous ? previous.archivedAt : adopted.previous;
            if (live.metadataOnly !== undefined)
              live.metadataOnly = adopted.metadataOnly && Boolean(live.archivedAt);
            await this.emit(live, sessionUpdatedEvent(live));
          }
        }
        throw error;
      } finally {
        if (this.coldArchiveWrites.get(key) === intent) this.coldArchiveWrites.delete(key);
      }
    }

    const session = record.session;
    if (session) this.deferredRetirements.delete(session);
    const archive = this.beginArchiveWrite(record, archivedAt);
    await this.persistSnapshot(record, archive);
    await this.emit(record, sessionUpdatedEvent(record));
    if (archivedAt && !intent.adopted?.replacement)
      await this.retireArchivedRuntime(record, session, archivedAt);
  }
}

function catalogMetadata(record: ManagedSessionRecord, snapshot = buildSnapshot(record)) {
  return {
    sessionRef: snapshot.ref,
    workspaceId: snapshot.ref.workspaceId,
    title: snapshot.title,
    updatedAt: snapshot.updatedAt,
    status: snapshot.status,
    ...(snapshot.preview !== undefined ? { previewSnippet: snapshot.preview } : {}),
    ...(record.sessionFile ? { sessionFilePath: record.sessionFile } : {}),
  };
}

function applyCatalogFields(
  record: ManagedSessionRecord,
  entry: SessionCatalogSnapshot["sessions"][number],
): void {
  record.title = entry.title;
  record.status = entry.status;
  record.updatedAt = entry.updatedAt;
  record.stoppedReplyId = entry.stoppedReplyId;
  record.preview = entry.previewSnippet;
}

// A retired runtime surrendered its writer lease. Pi can initialize an
// empty file or migrate it on open, so check before loading and again on
// the actual manager before restoring any branch or starting extensions.
async function verifyRetiredFile(ref: SessionRef, file: string): Promise<void> {
  if ((await readSessionFileId(file)) !== ref.sessionId)
    throw new Error("The archived thread is missing or has changed on disk.");
}

function reopenSelection(
  manager: SessionManager,
  selection: ManagedSessionRecord["retiredSelection"],
) {
  if (!selection || manager.getLeafId() === selection.leaf) return selection;
  // Another writer could change the selection while the lease was released.
  // Only inspect changes on the restored branch, ignoring metadata-only writes.
  const branch = manager.getBranch();
  const start = branch.findIndex((entry) => entry.id === selection.leaf) + 1;
  const changed = branch
    .slice(start)
    .some(
      (entry) =>
        entry.type === "model_change" ||
        entry.type === "thinking_level_change" ||
        (entry.type === "message" && entry.message.role === "assistant"),
    );
  if (!changed) return selection;
  // Pi restores populated branches itself but treats a blank thread as new.
  const context = manager.buildSessionContext();
  if (context.messages.length || !context.model) return undefined;
  return {
    model: { provider: context.model.provider, id: context.model.modelId },
    thinkingLevel: THINKING_LEVEL_ORDER.find((level) => level === context.thinkingLevel) ?? "off",
  };
}

function resolvedCatalogSessionTitle(existingTitle: string | undefined, infoTitle: string): string {
  const trimmedExisting = existingTitle?.trim();
  if (!trimmedExisting) {
    return infoTitle;
  }
  if (
    trimmedExisting === NEW_THREAD_PLACEHOLDER_TITLE &&
    infoTitle !== NEW_THREAD_PLACEHOLDER_TITLE
  ) {
    return infoTitle;
  }
  return trimmedExisting;
}

const DEFAULT_SESSION_THINKING_LEVEL = "medium";
const THINKING_LEVEL_ORDER = ["off", "low", "medium", "high", "xhigh", "max"] as const;
type SessionTreeNodeRecord = ReturnType<SessionManager["getTree"]>[number];
type SessionBranchEntry = ReturnType<SessionManager["getBranch"]>[number];
type SessionMessageBranchEntry = Extract<SessionBranchEntry, { type: "message" }>;

function resolveForkSourceEntry(
  branch: readonly SessionBranchEntry[],
  renderedMessages: readonly unknown[],
  options: ForkSessionOptions,
): SessionMessageBranchEntry | undefined {
  const messageEntries = branch.filter(
    (entry): entry is SessionMessageBranchEntry => entry.type === "message",
  );

  if (options.sourceMessageId) {
    return messageEntries.find((entry) => entry.id === options.sourceMessageId);
  }

  const renderedMessageItems = transcriptFromMessages(renderedMessages).filter(
    (item): item is SessionTranscriptMessage => item.kind === "message",
  );
  if (options.sourceMessageIndex !== undefined) {
    return findBranchEntryForRenderedMessageIndex(
      branch,
      renderedMessageItems,
      options.sourceMessageIndex,
    );
  }

  if (options.userMessageIndex === undefined) {
    return undefined;
  }

  let userMessageIndex = -1;
  const renderedSourceMessageIndex = renderedMessageItems.findIndex((item) => {
    if (item.role !== "user") {
      return false;
    }
    userMessageIndex += 1;
    return userMessageIndex === options.userMessageIndex;
  });
  return renderedSourceMessageIndex === -1
    ? undefined
    : findBranchEntryForRenderedMessageIndex(
        branch,
        renderedMessageItems,
        renderedSourceMessageIndex,
      );
}

function findBranchEntryForRenderedMessageIndex(
  branch: readonly SessionBranchEntry[],
  renderedMessages: readonly SessionTranscriptMessage[],
  targetRenderedIndex: number,
): SessionMessageBranchEntry | undefined {
  if (targetRenderedIndex < 0 || targetRenderedIndex >= renderedMessages.length) {
    return undefined;
  }
  const branchMessages = branch.filter(
    (entry): entry is SessionMessageBranchEntry => entry.type === "message",
  );
  let branchStartIndex = 0;
  for (const [renderedIndex, renderedMessage] of renderedMessages.entries()) {
    if (renderedMessage.role !== "user" && renderedMessage.role !== "assistant") {
      if (renderedIndex === targetRenderedIndex) {
        return undefined;
      }
      continue;
    }
    const branchIndex = branchMessages.findIndex((entry, index) => {
      if (index < branchStartIndex) {
        return false;
      }
      return (
        entry.message.role === renderedMessage.role &&
        messageText(entry.message as unknown as Record<string, unknown>) === renderedMessage.text
      );
    });
    if (branchIndex === -1) {
      return undefined;
    }
    const entry = branchMessages[branchIndex];
    if (renderedIndex === targetRenderedIndex) {
      return entry;
    }
    branchStartIndex = branchIndex + 1;
  }
  return undefined;
}

async function removeIntermediateForkSession(
  sessionFile: string | undefined,
  keepSessionFile: string | undefined,
): Promise<void> {
  if (!sessionFile || (keepSessionFile && resolve(sessionFile) === resolve(keepSessionFile))) {
    return;
  }
  try {
    await unlink(sessionFile);
  } catch (error) {
    if (!isMissingFileError(error)) {
      throw error;
    }
  }
}

function clampThinkingLevel(level: string, availableLevels: readonly string[]): string {
  const available = new Set(availableLevels);
  const requestedIndex = THINKING_LEVEL_ORDER.indexOf(
    level as (typeof THINKING_LEVEL_ORDER)[number],
  );
  if (requestedIndex === -1) {
    return availableLevels[0] ?? "off";
  }
  for (let index = requestedIndex; index < THINKING_LEVEL_ORDER.length; index += 1) {
    const candidate = THINKING_LEVEL_ORDER[index];
    if (candidate && available.has(candidate)) {
      return candidate;
    }
  }
  for (let index = requestedIndex - 1; index >= 0; index -= 1) {
    const candidate = THINKING_LEVEL_ORDER[index];
    if (candidate && available.has(candidate)) {
      return candidate;
    }
  }
  return availableLevels[0] ?? "off";
}

async function createCanonicalWorkspaceRef(
  path: string,
  displayName?: string,
): Promise<WorkspaceRef> {
  const canonicalPath = await canonicalizePath(path);
  return createWorkspaceRef(canonicalPath, displayName);
}

async function canonicalizePath(path: string): Promise<string> {
  const resolvedPath = resolve(path);
  try {
    return await realpath(resolvedPath);
  } catch {
    return resolvedPath;
  }
}

function runtimeSourceInfoFromLoose(
  sourceInfo: RuntimeCommandRecord["sourceInfo"] | undefined,
  fallback: { path: string; source: string },
): RuntimeCommandRecord["sourceInfo"] {
  if (sourceInfo) {
    return sourceInfo;
  }

  return {
    path: fallback.path,
    source: fallback.source,
    scope: "temporary",
    origin: "top-level",
  };
}

function getRegisteredCommands(session: AgentSession): readonly RegisteredCommandAdapter[] {
  return (session.extensionRunner?.getRegisteredCommands() ??
    []) as readonly RegisteredCommandAdapter[];
}

function getPromptTemplates(session: AgentSession): readonly PromptTemplateAdapter[] {
  return session.promptTemplates as readonly PromptTemplateAdapter[];
}

function getSkills(session: AgentSession): readonly SkillAdapter[] {
  return session.resourceLoader.getSkills().skills as readonly SkillAdapter[];
}

interface TreeToolCallRecord {
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

function toSessionTreeNodeSnapshots(
  roots: readonly SessionTreeNodeRecord[],
): SessionTreeNodeSnapshot[] {
  // Iterative on purpose: one path can be thousands of entries deep.
  type Pending = {
    readonly node: SessionTreeNodeRecord;
    readonly toolCalls: ReadonlyMap<string, TreeToolCallRecord>;
  };
  const snapshots: SessionTreeNodeSnapshot[] = [];
  const stack: Pending[] = [...roots].reverse().map((node) => ({ node, toolCalls: new Map() }));
  while (stack.length > 0) {
    const { node, toolCalls } = stack.pop()!;
    snapshots.push(toSessionTreeNodeSnapshot(node, toolCalls));
    const childToolCalls = extendTreeToolCalls(toolCalls, node.entry);
    for (const child of [...node.children].reverse()) {
      stack.push({ node: child, toolCalls: childToolCalls });
    }
  }
  return snapshots;
}

function toSessionTreeNodeSnapshot(
  node: SessionTreeNodeRecord,
  toolCalls: ReadonlyMap<string, TreeToolCallRecord>,
): SessionTreeNodeSnapshot {
  const role = treeNodeRole(node.entry);
  const customType = treeNodeCustomType(node.entry);
  const preview = treeNodePreview(node.entry, toolCalls);
  return {
    id: node.entry.id,
    parentId: node.entry.parentId,
    kind: node.entry.type,
    timestamp: node.entry.timestamp,
    ...(node.label ? { label: node.label } : {}),
    ...(role ? { role } : {}),
    ...(customType ? { customType } : {}),
    title: treeNodeTitle(node.entry),
    ...(preview ? { preview } : {}),
  };
}

function extendTreeToolCalls(
  toolCalls: ReadonlyMap<string, TreeToolCallRecord>,
  entry: SessionTreeNodeRecord["entry"],
): ReadonlyMap<string, TreeToolCallRecord> {
  if (entry.type !== "message" || entry.message.role !== "assistant") {
    return toolCalls;
  }

  const content = entry.message.content;
  if (!Array.isArray(content)) {
    return toolCalls;
  }

  let nextToolCalls: Map<string, TreeToolCallRecord> | undefined;
  for (const block of content) {
    if (
      typeof block !== "object" ||
      block === null ||
      !("type" in block) ||
      block.type !== "toolCall" ||
      !("id" in block) ||
      typeof block.id !== "string" ||
      !("name" in block) ||
      typeof block.name !== "string"
    ) {
      continue;
    }
    nextToolCalls ??= new Map(toolCalls);
    nextToolCalls.set(block.id, {
      name: block.name,
      arguments:
        "arguments" in block && typeof block.arguments === "object" && block.arguments !== null
          ? (block.arguments as Record<string, unknown>)
          : {},
    });
  }

  return nextToolCalls ?? toolCalls;
}

function treeNodeRole(entry: SessionTreeNodeRecord["entry"]): string | undefined {
  if (entry.type !== "message") {
    return undefined;
  }
  return entry.message.role;
}

function treeNodeCustomType(entry: SessionTreeNodeRecord["entry"]): string | undefined {
  if (entry.type === "custom" || entry.type === "custom_message") {
    return entry.customType;
  }
  return undefined;
}

function treeNodeTitle(entry: SessionTreeNodeRecord["entry"]): string {
  switch (entry.type) {
    case "message":
      switch (entry.message.role) {
        case "user":
          return "User";
        case "assistant":
          return "Assistant";
        case "toolResult":
          return "Tool result";
        case "bashExecution":
          return "Shell";
        case "branchSummary":
          return "Branch summary";
        case "compactionSummary":
          return "Compaction";
        default:
          return entry.message.role;
      }
    case "custom_message":
      return entry.customType;
    case "compaction":
      return "Compaction";
    case "branch_summary":
      return "Branch summary";
    case "model_change":
      return "Model";
    case "thinking_level_change":
      return "Thinking";
    case "custom":
      return "Custom";
    case "label":
      return "Label";
    case "session_info":
      return "Title";
    case "context_edit":
      return "Context edit";
    case "usage":
      return "Usage";
  }
  return "Entry";
}

function treeNodePreview(
  entry: SessionTreeNodeRecord["entry"],
  toolCalls: ReadonlyMap<string, TreeToolCallRecord>,
): string | undefined {
  switch (entry.type) {
    case "message":
      return previewForTreeMessage(entry.message as unknown as Record<string, unknown>, toolCalls);
    case "custom_message":
      return previewForTreeContent(entry.content);
    case "compaction":
      return `${Math.max(1, Math.round(entry.tokensBefore / 1000))}k token summary`;
    case "branch_summary":
      return truncate(entry.summary);
    case "model_change":
      return `${entry.provider}:${entry.modelId}`;
    case "thinking_level_change":
      return entry.thinkingLevel;
    case "custom":
      return entry.customType;
    case "label":
      return entry.label ?? "(cleared)";
    case "session_info":
      return entry.name || "(empty)";
    case "context_edit":
      return `${entry.replacement === null ? "Omit" : "Replace"} ${entry.targetId} in model context`;
    case "usage":
      return entry.note ?? `${entry.kind}: ${entry.provider}:${entry.model}`;
    default:
      return undefined;
  }
}

function previewForTreeMessage(
  message: Record<string, unknown>,
  toolCalls: ReadonlyMap<string, TreeToolCallRecord>,
): string | undefined {
  if (message.role === "toolResult") {
    return previewForTreeToolResult(message, toolCalls);
  }
  const content = message.content;
  if (typeof content === "string") {
    return truncate(content.trim()) || undefined;
  }
  if (Array.isArray(content)) {
    const preview = truncate(
      content
        .flatMap((part: unknown) =>
          typeof part === "object" &&
          part !== null &&
          "type" in part &&
          part.type === "text" &&
          "text" in part &&
          typeof part.text === "string"
            ? [part.text]
            : [],
        )
        .join(" ")
        .replace(/\s+/g, " ")
        .trim(),
    );
    if (preview) {
      return preview;
    }
  }
  if (message.role === "bashExecution" && typeof message.command === "string") {
    return truncate(message.command);
  }
  return undefined;
}

function previewForTreeToolResult(
  message: Record<string, unknown>,
  toolCalls: ReadonlyMap<string, TreeToolCallRecord>,
): string | undefined {
  const toolCallId = typeof message.toolCallId === "string" ? message.toolCallId : undefined;
  const toolName = typeof message.toolName === "string" ? message.toolName : undefined;
  const toolCall = toolCallId ? toolCalls.get(toolCallId) : undefined;

  if (toolCall) {
    return formatTreeToolCall(toolCall.name, toolCall.arguments);
  }

  if (toolName) {
    return `[${toolName}]`;
  }

  return "[tool]";
}

function formatTreeToolCall(name: string, args: Readonly<Record<string, unknown>>): string {
  switch (name) {
    case "read": {
      const path = shortenHomePath(String(args.path ?? args.file_path ?? ""));
      const offset = typeof args.offset === "number" ? args.offset : undefined;
      const limit = typeof args.limit === "number" ? args.limit : undefined;
      let display = path;
      if (offset !== undefined || limit !== undefined) {
        const start = offset ?? 1;
        const end = limit !== undefined ? start + limit - 1 : undefined;
        display += `:${start}${end !== undefined ? `-${end}` : ""}`;
      }
      return `[read: ${display}]`;
    }
    case "write":
      return `[write: ${shortenHomePath(String(args.path ?? args.file_path ?? ""))}]`;
    case "edit":
      return `[edit: ${shortenHomePath(String(args.path ?? args.file_path ?? ""))}]`;
    case "bash": {
      const rawCommand = String(args.command ?? "")
        .replace(/[\n\t]/g, " ")
        .trim();
      return `[bash: ${truncate(rawCommand, 50)}]`;
    }
    case "grep":
      return `[grep: /${String(args.pattern ?? "")}/ in ${shortenHomePath(String(args.path ?? "."))}]`;
    case "find":
      return `[find: ${String(args.pattern ?? "")} in ${shortenHomePath(String(args.path ?? "."))}]`;
    case "ls":
      return `[ls: ${shortenHomePath(String(args.path ?? "."))}]`;
    default: {
      const json = JSON.stringify(args);
      return truncate(`[${name}: ${json}]`, 80);
    }
  }
}

function shortenHomePath(path: string): string {
  const homePath = process.env.HOME ?? process.env.USERPROFILE ?? "";
  if (homePath && path.startsWith(homePath)) {
    return `~${path.slice(homePath.length)}`;
  }
  return path;
}

function previewForTreeContent(content: unknown): string | undefined {
  if (typeof content === "string") {
    return truncate(content.trim()) || undefined;
  }
  if (!Array.isArray(content)) {
    return undefined;
  }
  return (
    truncate(
      content
        .flatMap((part: unknown) =>
          typeof part === "object" &&
          part !== null &&
          "type" in part &&
          part.type === "text" &&
          "text" in part &&
          typeof part.text === "string"
            ? [part.text]
            : [],
        )
        .join(" ")
        .replace(/\s+/g, " ")
        .trim(),
    ) || undefined
  );
}

const extensionUiThemeStub = new Proxy(
  {},
  {
    get:
      () =>
      (...args: unknown[]) => {
        const last = args.at(-1);
        return typeof last === "string" ? last : "";
      },
  },
) as ExtensionUIContext["theme"];

function cloneQueuedMessage(message: SessionQueuedMessage): SessionQueuedMessage {
  return {
    ...message,
    ...(message.attachments
      ? {
          attachments: message.attachments.map(
            (attachment: NonNullable<SessionQueuedMessage["attachments"]>[number]) => ({
              ...attachment,
            }),
          ),
        }
      : {}),
  };
}

function queuedMessageFromInput(
  input: SessionMessageInput,
  timestamp: string,
): SessionQueuedMessage {
  return {
    id: crypto.randomUUID(),
    mode: input.deliverAs!,
    text: input.text,
    ...(input.attachments
      ? {
          attachments: input.attachments.map((attachment) => ({ ...attachment })),
        }
      : {}),
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

/**
 * A message pi delivered stays listed when its text did not match the started one (pi expanded
 * a template, say). pi queues each kind in list order and takes from the front, so what it still
 * holds is the last of each kind, as many as it counts; the rest count as started. Call it only
 * when pi's queue was built from the list (no rebuild in flight).
 */
function forgetDeliveredQueuedMessages(
  record: ManagedSessionRecord,
  session: AgentSession,
): SessionQueuedMessage[] {
  const steers = record.queuedMessages.filter((message) => message.mode === "steer");
  const followUps = record.queuedMessages.filter((message) => message.mode === "followUp");
  const held = new Set([
    ...steers.slice(Math.max(0, steers.length - session.getSteeringMessages().length)),
    ...followUps.slice(Math.max(0, followUps.length - session.getFollowUpMessages().length)),
  ]);
  for (const message of record.queuedMessages) {
    if (!held.has(message)) record.startedQueuedMessageIds.add(message.id);
  }
  record.queuedMessages = record.queuedMessages.filter((message) => held.has(message));
  return record.queuedMessages;
}

/** pi's first user message after a queued message started a turn is that message. */
function takeStartingQueuedMessage(
  record: ManagedSessionRecord,
  timestamp: string,
): SessionQueuedMessage | undefined {
  const started = record.startingQueuedMessage;
  if (!started) return undefined;
  record.startingQueuedMessage = undefined;
  record.updatedAt = timestamp;
  return started;
}

function reconcileQueuedMessagesForStartedUserMessage(
  record: ManagedSessionRecord,
  message: unknown,
  timestamp: string,
): SessionQueuedMessage | undefined {
  if (typeof message !== "object" || message === null) {
    return undefined;
  }

  const text = messageText(message as Record<string, unknown>);
  if (!text) {
    return undefined;
  }

  const steeringIndex = record.queuedMessages.findIndex(
    (item) => item.mode === "steer" && item.text === text,
  );
  if (steeringIndex !== -1) {
    const [started] = record.queuedMessages.splice(steeringIndex, 1);
    record.updatedAt = timestamp;
    return started;
  }

  const followUpIndex = record.queuedMessages.findIndex(
    (item) => item.mode === "followUp" && item.text === text,
  );
  if (followUpIndex !== -1) {
    const [started] = record.queuedMessages.splice(followUpIndex, 1);
    record.updatedAt = timestamp;
    return started;
  }

  return undefined;
}

/**
 * Pi stores the message's own content, so identity ties the entry to the event; the entry is
 * written after the message was created, which rules out an older entry with equal text.
 */
function findCustomMessageEntryId(
  sessionManager: SessionManager,
  message: Extract<AgentSessionEvent, { type: "message_end" }>["message"],
  claimed: ReadonlySet<string>,
  depth: number,
): string | undefined {
  if (message.role !== "custom") return undefined;
  const branch = sessionManager.getBranch();
  for (let index = branch.length - 1; index >= Math.max(0, branch.length - depth); index -= 1) {
    const entry = branch[index];
    if (
      entry?.type === "custom_message" &&
      entry.content === message.content &&
      entry.customType === message.customType &&
      entry.display === message.display &&
      (typeof message.timestamp !== "number" || Date.parse(entry.timestamp) >= message.timestamp) &&
      !claimed.has(entry.id)
    ) {
      return entry.id;
    }
  }
  return undefined;
}

function sessionUpdatedEvent(
  record: ManagedSessionRecord,
): Extract<SessionDriverEvent, { type: "sessionUpdated" }> {
  const snapshot = buildSnapshot(record);
  return {
    type: "sessionUpdated",
    sessionRef: record.ref,
    timestamp: record.updatedAt,
    snapshot:
      !record.session && record.retiredOutcome
        ? { ...snapshot, lastRunOutcome: record.retiredOutcome }
        : snapshot,
  };
}

function toDriverEvents(
  base: SessionDriverEvent,
  record: ManagedSessionRecord,
  runId?: string,
): SessionDriverEvent[] {
  const id = runId ?? record.runningRunId;
  const event = id ? { ...base, runId: id } : base;
  return [event, sessionUpdatedEvent(record)];
}

async function waitForShutdown(pending: Promise<unknown>, message: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), 5_000);
  });
  try {
    await Promise.race([pending, expired]);
  } finally {
    clearTimeout(timer);
  }
}

function hasArchiveWork(
  record: ManagedSessionRecord,
  session: AgentSession,
  allowFailed = false,
): boolean {
  return (
    isRecordBusy(record) ||
    record.runAwaitingSettle ||
    (record.status !== "idle" && !(allowFailed && record.status === "failed")) ||
    record.queuedMessages.length > 0 ||
    record.queuedStartScheduled ||
    record.sendsSettling > 0 ||
    Boolean(record.queueStop?.pending.size) ||
    record.queueStepsPending > 0 ||
    session.pendingMessageCount > 0 ||
    record.startingQueuedMessage !== undefined ||
    record.pendingHostUiRequests.size > 0
  );
}

/** A turn (or the steps before it), a compaction or an extension command is running. */
function isRecordBusy(record: ManagedSessionRecord): boolean {
  return (
    record.runningRunId !== undefined ||
    record.promptStarting ||
    record.session?.isStreaming === true ||
    record.session?.isCompacting === true ||
    record.extensionCommandsRunning > 0
  );
}
