import { existsSync } from "node:fs";
import { access, realpath } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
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
import type {
  SessionCatalogEntry,
  SessionCatalogSnapshot,
  WorkspaceCatalogSnapshot,
} from "@pi-gui/catalogs";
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
import { isMessageSent, sessionKey } from "@pi-gui/session-driver";
import { describeModelRefusal } from "./account-models.js";
import { describeModelFailure, failureId } from "./model-failure.js";
import { cannotGoOn, cannotKeep, cannotSaveAnew, takenOver } from "./disk-errors.js";
import { copySession, viewSession } from "./session-history.js";
import { openHeldSession, prepareHeldFile } from "./session-opening.js";
import {
  addedElsewhere,
  endFor,
  halfWritten,
  moveTo,
  newsOf,
  shownSession,
} from "./session-place.js";
import {
  keepsUnsent,
  nameInThread,
  namesInThread,
  restoreQueue,
  saveQueue,
  withQueue,
  type KeptMessages,
} from "./session-queue-file.js";
import {
  giveUpSaving,
  hasUnsavedEntries,
  isFileDeleted,
  markClosed,
  saveUnsavedEntries,
  stopSaving,
  stopSavingAtQuit,
  type SessionHolder,
} from "./session-saving.js";
import { buildSessionSchemaInfo, readSessionFileSchemaVersion } from "./session-schema.js";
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
  leaseBlocksBinding,
  leaseHeldBy,
  type LeaseIdentity,
  type LeaseStalenessOptions,
  putLeaseBack,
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
  type ConfirmDialogOptions,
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
  singleFlight,
  titleFromSessionInfo,
  toSessionErrorInfo,
  transcriptFromMessages,
  transcriptFromSession,
  transcriptItemFromCardEntry,
  transcriptItemFromPinEntry,
  customMessageTranscriptItem,
  isHiddenCustomMessage,
  lastRunOutcome,
  newestReplyEntryId,
  truncate,
  workspaceToRef,
  type RunOutcome,
} from "./session-supervisor-utils.js";
import { isLeavingPi, oursIn, queueInPi, standsFor } from "./compat/pi-queue.js";
import { onlyPreparesTurn } from "./compat/pi-start.js";
import { forcePersistPiSession } from "./compat/pi-session-persistence.js";
import { createTurnCaptureExtension } from "./turn-capture.js";
import { createTranscriptIdentityExtension } from "./transcript-identity.js";
import { ownStepIdsExtension } from "./step-ids.js";
import { followSteps, unreportedStepsExtension } from "./unreported-steps.js";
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
import { within } from "./within.js";
import { sendOnce, sentMessageExtension, unansweredMessage } from "./sent-message.js";
import { markEndedAfterStop, noteStop, stoppedRowIdOf } from "./stopped-answer.js";

type RuntimeModel = NonNullable<ReturnType<ModelRuntime["getModel"]>>;

function requireModel(modelRuntime: ModelRuntime, provider: string, modelId: string): RuntimeModel {
  const model = modelRuntime.getModel(provider, modelId);
  if (!model) {
    throw new Error(`Unknown model ${provider}:${modelId}`);
  }
  return model;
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

/** A thread as the list shows it. What it adds to the catalog is looked up each time. */
export interface ListedSession extends SessionCatalogEntry {
  /** Messages wait in it that were left over when the app closed, and only a person sends them. */
  readonly hasUnsentMessages?: true;
}

/** A send as the supervisor runs it; only a direct send revives an archived thread. */
type SendInput = SessionMessageInput & {
  readonly revivesArchived?: boolean;
  /** As it is kept until the thread has it. */
  readonly kept?: SessionQueuedMessage | undefined;
  /** The Stops before it was asked for (see ManagedSessionRecord). */
  readonly stops: number;
};

interface ManagedSessionRecord {
  ref: SessionRef;
  workspace: WorkspaceRef;
  title: string;
  runtime: AgentSessionRuntime | undefined;
  session: AgentSession | undefined;
  sessionFile: string | undefined;
  status: SessionStatus;
  updatedAt: string;
  archivedAt: string | undefined;
  preview: string | undefined;
  config: SessionConfig | undefined;
  runningRunId: string | undefined;
  cancellationRequested: boolean;
  /** A prompt is in Pi's pre-run steps (input handlers, auth, before_agent_start). */
  promptStarting: boolean;
  /** Set from the start of that prompt's turn until the driver is done with it. */
  startedPrompt: Promise<void> | undefined;
  /**
   * That prompt is with Pi, its turn did not begin, and its message is kept elsewhere. Once it is
   * through Pi's steps before a turn, the turn that Pi prepares is this one's: if another one ran by
   * then, Pi has turned it away.
   */
  keptPromptInPi: boolean;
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
  /** Steps that a Stop ended before they began, and how, until the message that is saved says it. */
  endedUnstarted: Map<string, unknown>;
  /** What waits. A message leaves this list when pi starts it, and only then (see setWaiting). */
  queuedMessages: readonly SessionQueuedMessage[];
  /** On their way to the model, and the thread may not have them yet. */
  leavingMessages: readonly SessionQueuedMessage[];
  /** What the file beside the thread has of both. */
  keptMessages: KeptMessages;
  /** The person was told that this could not be saved. */
  toldNotKept: boolean;
  /** The one that starts a turn of its own. It is still listed until pi starts it. */
  startingQueuedMessage: SessionQueuedMessage | undefined;
  /** One that did not wait, but is kept until its thread has it. Set while pi starts it. */
  startingSentMessage: SessionQueuedMessage | undefined;
  queuedStartScheduled: boolean;
  /** The latest rebuild of pi's queue from queuedMessages (see fillPiQueue). */
  piQueueSync: Promise<void>;
  /** An idle point arrived while a start was scheduled; check again when it finishes. */
  queuedStartRecheck: boolean;
  /** Sends accepted but still awaiting reload settlement, before promptStarting is set. */
  sendsSettling: number;
  /** Queue changes accepted but not yet applied (see queueStep). */
  queueStepsPending: number;
  /** How often the person pressed Stop, for the changes that were made before one and come after. */
  stops: number;
  /** Starting one failed, or was stopped; what waits is for the person's next send or change. */
  queuedStartFailed: boolean;
  /** One that is removed, with its project or its file, is not in the catalog any more. */
  closed: false | "closed" | "removed";
  /** While its session ends, until the lease was given back. */
  ending: Promise<void> | undefined;
  /** What can still be saved meanwhile, as the session is given up by then. */
  endingManager: SessionManager | undefined;
  listeners: Set<SessionEventListener>;
  eventQueue: Promise<void>;
  /** How much of that is not told yet. */
  eventsWaiting: number;
  /** What the thread did by the newest news that was told (see asTold). */
  told: Pick<ManagedSessionRecord, "status" | "runningRunId"> | undefined;
  /** Counts the changes to what waits (see setWaiting). */
  waitingChanges: number;
  /** What was told to wait by the newest news of that, and after how many changes. */
  toldWaiting:
    { readonly changes: number; readonly messages: SessionSnapshot["queuedMessages"] } | undefined;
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
  /** Custom message entries already sent as live transcript items. */
  appendedCustomEntryIds: Set<string>;
  /** A reload asked for while a turn or compaction ran; it runs once the session is idle. */
  reloadPending: boolean;
  /** The reload running now, and any queued behind it; reloads of one session never overlap. */
  reloadInFlight: Promise<void> | undefined;
  /** Until a thread that is opened again has its new session, or cannot have it. */
  opening: Promise<void> | undefined;
  /** Extension commands (such as `/mcp login`) still running; a reload would end them. */
  extensionCommandsRunning: number;
  /** The end of what another program added, if that was shown and the open thread lacks it. */
  seenEnd: string | undefined;
  /** What the person has to know before a message goes on from what another program added. */
  untold: string | undefined;
  /** How long the file was when the person was told that it ends within a line. */
  toldHalf: number | undefined;
}

interface AddedToFile {
  readonly session: AgentSession;
  readonly file: string;
  /** Undefined if there is only a part of a line. */
  readonly saved: SessionManager | undefined;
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
/** As long as the app waits for its runs when it quits. */
const END_LIMIT_MS = 2_000;
const QUITTING = "Mahoraga is quitting, so this was not sent.";
const BEING_WRITTEN =
  "Another program is just writing to this chat, so nothing was sent or changed here. Try again in a moment.";
const CLOSED_MEANWHILE = "This chat was closed meanwhile, so nothing was sent or changed.";
const BUSY_HERE =
  "Another program went on with this chat, and something in it is still running or waiting for an answer here. Nothing was sent or changed. End or answer that first, then try again.";

interface SkillAdapter {
  readonly name: string;
  readonly description: string;
  readonly sourceInfo?: RuntimeCommandRecord["sourceInfo"];
  readonly filePath?: string;
  readonly source?: string;
}

interface ForkSource {
  readonly sourceRecord: ManagedSessionRecord;
  readonly sourceFile: string;
  readonly branch: readonly SessionBranchEntry[];
  readonly selectedEntry: SessionMessageBranchEntry;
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
  private readonly ensureRecordInFlight = new Map<string, Promise<ManagedSessionRecord>>();
  /** One for each thread that is being made, forked or opened, which has no record yet. */
  private readonly comingThreads = new Set<{ readonly workspaceId: WorkspaceId }>();
  /** Preserve invocation order so stale touches cannot undo a later rename or removal. */
  private readonly workspaceMutationQueues = new Map<WorkspaceId, Promise<void>>();
  private readonly readMachineId: () => Promise<string | undefined>;
  private leaseIdentity: Promise<LeaseIdentity> | undefined;
  private readonly heldLeasePaths = new Set<string>();
  /** The last of it for each lease. */
  private readonly leaseWork = new Map<string, Promise<unknown>>();
  /** One for each that is opening a file right now, or going to it. */
  private readonly leaseUses = new Set<{ readonly leasePath: string }>();
  private leasesClosed = false;
  private sendsNoMore = false;
  /** What waited, or was just leaving, when a Stop came. Only a person sends it from then on. */
  private readonly stoppedMessages = new WeakSet<SessionQueuedMessage>();
  private readonly leaseTtlMs = DEFAULT_LEASE_TTL_MS;
  private readonly isPidAlive = defaultIsPidAlive;
  private self: LeaseIdentity | undefined;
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
      sessionHolder: (file, again) => this.sessionHolder(file, again),
      ...(extensionFlagValues && Object.keys(extensionFlagValues).length > 0
        ? { extensionFlagValues: new Map(Object.entries(extensionFlagValues)) }
        : {}),
      resourceLoaderOptions: {
        extensionFactories: [
          // Before the app's own, so that they know a step by its final ID. Those of the person come first.
          { name: "pi-gui-step-ids", hidden: true, factory: ownStepIdsExtension },
          { name: "pi-gui-unreported-steps", hidden: true, factory: unreportedStepsExtension },
          ...this.piAddons,
          ...this.builtinExtensions,
          {
            name: "pi-gui-plan-limits",
            hidden: true,
            factory: createPlanLimitsExtension({
              onPlanLimits: (limits) => this.planLimitsByProvider.set(limits.provider, limits),
            }),
          },
          { name: "pi-gui-sent-message", hidden: true, factory: sentMessageExtension },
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
                // Any other end of it is told as a failed run.
                if (record.cancellationRequested) this.showStop(record, sourceMessageId);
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
                      )?.closed !== false,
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

  /** With what an open thread was told to do, which can be more than could be saved. */
  async listSessions(
    workspaceId?: WorkspaceId,
  ): Promise<{ readonly sessions: readonly ListedSession[] }> {
    const { sessions } = await this.catalogs.sessions.listSessions(workspaceId);
    const closedWithUnsent = await this.closedWithUnsent(sessions);
    return {
      sessions: sessions.map((entry) => {
        const key = sessionKey(entry.sessionRef);
        const record = this.records.get(key);
        const hasUnsent =
          this.openRecord(key)?.queuedMessages.some(({ leftOver }) => leftOver) ??
          closedWithUnsent.has(key);
        return {
          ...entry,
          ...(record ? { status: asTold(record).status } : {}),
          ...(hasUnsent ? { hasUnsentMessages: true as const } : {}),
        };
      }),
    };
  }

  private openRecord(key: string): ManagedSessionRecord | undefined {
    const record = this.records.get(key);
    return record?.session && !record.closed ? record : undefined;
  }

  /**
   * Those that are not open here and keep messages that were not sent. Where another copy of the app
   * has the thread open, they wait there, and can be sent at any moment.
   */
  private async closedWithUnsent(
    sessions: SessionCatalogSnapshot["sessions"],
  ): Promise<ReadonlySet<string>> {
    const found = new Set<string>();
    const queues = await withQueue(
      sessions.flatMap(({ sessionFilePath }) => sessionFilePath ?? []),
    );
    for (const { sessionRef, sessionFilePath: file } of sessions) {
      const key = sessionKey(sessionRef);
      if (!file || !queues.has(file) || this.openRecord(key)) continue;
      try {
        const lease = await readLeaseSnapshot(sessionLeasePath(file));
        if (lease && leaseBlocksBinding(lease, await this.leaseStaleness())) continue;
        if (await keepsUnsent(file)) found.add(key);
      } catch (error) {
        // The list itself must not fail for that.
        console.warn(`[pi-sdk-driver] not known whether ${key} is open elsewhere:`, error);
      }
    }
    return found;
  }

  async registerWorkspace(path: string, displayName?: string): Promise<WorkspaceRef> {
    const workspace = await createCanonicalWorkspaceRef(path, displayName);
    await this.registerWorkspaceRef(workspace);
    return workspace;
  }

  async syncWorkspace(path: string, displayName?: string): Promise<SyncWorkspaceResult> {
    const workspace = await createCanonicalWorkspaceRef(path, displayName);
    return this.runWorkspaceMutation(workspace.workspaceId, async () => {
      // Its threads first: one that is missing in a folder that is listed counts as deleted.
      const synced = await this.syncWorkspaceNow(workspace);
      await this.registerWorkspaceRefNow(workspace);
      return synced;
    });
  }

  private async syncWorkspaceNow(workspace: WorkspaceRef): Promise<SyncWorkspaceResult> {
    const infos = await SessionManager.list(workspace.path);
    const existingSessions = (await this.catalogs.sessions.listSessions(workspace.workspaceId))
      .sessions;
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

          let isMissing = false;
          try {
            await access(sessionFilePath);
          } catch (error) {
            // Only a confirmed missing file may drop a session. Transient
            // failures (unmounted volume, permissions) must not delete state.
            isMissing = isMissingFileError(error);
          }

          const record = this.records.get(key);
          // While something is said in it, it is saved anew in a new file.
          if (isMissing && !(record && isBeingContinued(record))) {
            return undefined;
          }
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

      const record = this.records.get(key);
      if (record) await this.removeRecord(record);
      await this.catalogs.sessions.deleteSession(session.sessionRef);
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

  /**
   * Whether a thread of this project, or of one in a folder inside it, works, waits for an answer,
   * gets a message, loads its extensions anew or is coming.
   */
  isWorkspaceAtWork(workspaceId: WorkspaceId): boolean {
    const isInside = (id: WorkspaceId) => id === workspaceId || id.startsWith(workspaceId + sep);
    return (
      [...this.comingThreads].some((thread) => isInside(thread.workspaceId)) ||
      [...this.records.values()].some(
        (record) => isInside(record.ref.workspaceId) && (isAtWork(record) || isReloading(record)),
      )
    );
  }

  private async whileComing<T>(workspaceId: WorkspaceId, come: () => Promise<T>): Promise<T> {
    const thread = { workspaceId };
    this.comingThreads.add(thread);
    try {
      return await come();
    } finally {
      this.comingThreads.delete(thread);
    }
  }

  async removeWorkspace(workspaceId: WorkspaceId): Promise<void> {
    await this.runWorkspaceMutation(workspaceId, async () => {
      const records = () =>
        [...this.records.values()].filter((record) => record.ref.workspaceId === workspaceId);
      // From now on, because what is told meanwhile would be written behind the removal.
      const before = records().map((record) => ({ record, closed: record.closed }));
      for (const { record } of before) record.closed = "removed";
      try {
        await this.catalogs.workspaces.deleteWorkspace(workspaceId);
      } catch (error) {
        for (const { record, closed } of before) record.closed = closed;
        throw error;
      }
      for (const record of records()) await this.removeRecord(record);
    });
  }

  /**
   * Lets `add` give a thread that was just opened its record. Only threads with one are ended with
   * their project, so this waits for a removal that goes on, and the next one waits for this. If the
   * project is gone by then, the thread is ended and this throws.
   */
  private async addToProject<T>(
    workspaceId: WorkspaceId,
    runtime: AgentSessionRuntime,
    add: () => T,
  ): Promise<T> {
    try {
      return await this.runWorkspaceMutation(workspaceId, async () => {
        if (await this.catalogs.workspaces.getWorkspace(workspaceId)) return add();
        throw new Error(`Workspace ${workspaceId} is not in the catalog.`);
      });
    } catch (error) {
      try {
        await this.endRuntime(runtime);
      } finally {
        stopSaving(runtime.session.sessionManager);
      }
      throw error;
    }
  }

  /** Ends a thread that is not in the catalog any more, and nothing that waits in it lists it again. */
  private async removeRecord(record: ManagedSessionRecord): Promise<void> {
    record.closed = "removed";
    record.unsubscribeAgent?.();
    record.unsubscribeAgent = undefined;
    record.listeners.clear();
    await this.disposeRecordRuntime(record);
    this.records.delete(sessionKey(record.ref));
  }

  async getTranscript(sessionRef: SessionRef): Promise<SessionTranscriptItem[]> {
    // Reading for history or a preview does not mean the person saw another branch.
    return (await this.transcriptForDisplay(sessionRef)).items;
  }

  /** Only the caller knows whether this read won the race to update the transcript. */
  async transcriptForDisplay(sessionRef: SessionRef) {
    const record = this.records.get(sessionKey(sessionRef));
    if (record && record.session && !record.closed) {
      const session = record.session;
      const shown = shownSession(session);
      const end = shown === session.sessionManager ? undefined : (shown.getLeafId() ?? undefined);
      return {
        items: transcriptFromSession(shown, record.updatedAt),
        markSeen: () => {
          if (record.session === session && !record.closed) record.seenEnd = end;
        },
      };
    }
    return { items: await this.readTranscriptFromDisk(sessionRef), markSeen: () => {} };
  }

  /**
   * Build a transcript straight from the session's JSONL file without binding
   * an agent runtime. Pi's file is the source of truth for closed sessions, so
   * this can never serve a stale view.
   */
  private async readTranscriptFromDisk(sessionRef: SessionRef): Promise<SessionTranscriptItem[]> {
    const sessionEntry = await this.catalogs.sessions.getSession(sessionRef);
    const sessionFile = await this.resolveSessionFilePath(sessionRef, sessionEntry);
    if (!sessionFile) {
      throw new Error(`Session ${sessionKey(sessionRef)} has no tracked session file.`);
    }

    const sessionManager = viewSession(sessionFile, sessionRef.sessionId);
    return transcriptFromSession(sessionManager, sessionEntry?.updatedAt);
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

  async getSessionCommands(sessionRef: SessionRef): Promise<readonly RuntimeCommandRecord[]> {
    const record = await this.ensureRecord(sessionRef);
    return record.sessionCommands;
  }

  async respondToHostUiRequest(sessionRef: SessionRef, response: HostUiResponse): Promise<boolean> {
    const record = await this.ensureRecord(sessionRef);
    const pending = record.pendingHostUiRequests.get(response.requestId);
    if (!pending) {
      return false;
    }

    record.pendingHostUiRequests.delete(response.requestId);
    pending.resolve(response);
    return true;
  }

  createSession(workspace: WorkspaceRef, options?: CreateSessionOptions): Promise<SessionSnapshot> {
    return this.whileComing(workspace.workspaceId, () => this.createSessionNow(workspace, options));
  }

  private async createSessionNow(
    workspace: WorkspaceRef,
    options: CreateSessionOptions | undefined,
  ): Promise<SessionSnapshot> {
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
    if (sessionFile) record.sessionFile = sessionFile;

    await this.addToProject(record.ref.workspaceId, runtime, () =>
      this.records.set(sessionKey(record.ref), record),
    );
    await this.bindSessionRuntimeOrDispose(record);
    this.reportLoadDiagnostics(record, runtime);
    await this.persistSnapshot(record);
    const snapshot = buildSnapshot(record);
    await this.emit(record, {
      type: "sessionOpened",
      sessionRef: record.ref,
      timestamp: nowIso(),
      snapshot,
    });
    return snapshot;
  }

  async validateForkSession(sourceRef: SessionRef, options: ForkSessionOptions): Promise<void> {
    await this.resolveForkSource(sourceRef, options);
  }

  async forkSession(
    sourceRef: SessionRef,
    options: ForkSessionOptions,
  ): Promise<ForkSessionResult> {
    const source = await this.resolveForkSource(sourceRef, options);
    const { targetWorkspace } = options;
    return this.whileComing(targetWorkspace.workspaceId, () =>
      this.forkInto(targetWorkspace, sourceRef, source, options),
    );
  }

  private async forkInto(
    targetWorkspace: WorkspaceRef,
    sourceRef: SessionRef,
    { sourceRecord, sourceFile, branch, selectedEntry }: ForkSource,
    options: Omit<ForkSessionOptions, "targetWorkspace">,
  ): Promise<ForkSessionResult> {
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

    const { workspaceId } = targetWorkspace;
    // Its own project is there already, or was removed since, and then it does not come back.
    if (workspaceId !== sourceRef.workspaceId) await this.registerWorkspaceRef(targetWorkspace);
    else if (!(await this.touchWorkspace(workspaceId)))
      throw new Error(`Workspace ${workspaceId} is not in the catalog.`);
    const sameWorkspace = resolve(targetWorkspace.path) === resolve(sourceRecord.workspace.path);

    // The copy is made from the file.
    if (sourceRecord.session) saveUnsavedEntries(sourceRecord.session.sessionManager);
    // Build a branched SessionManager containing only the history up to the fork point.
    let branchedManager: SessionManager;
    if (!targetLeafId) {
      // Forking before the first user message: start a fresh empty session in the target.
      branchedManager = SessionManager.create(targetWorkspace.path);
      branchedManager.newSession({ parentSession: sourceFile });
    } else {
      const folder = sameWorkspace
        ? dirname(sourceFile)
        : SessionManager.create(targetWorkspace.path).getSessionDir();
      branchedManager = copySession(
        sourceFile,
        sourceRef.sessionId,
        targetLeafId,
        targetWorkspace.path,
        folder,
      );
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
    if (sessionFile) record.sessionFile = sessionFile;

    await this.addToProject(record.ref.workspaceId, runtime, () =>
      this.records.set(sessionKey(record.ref), record),
    );
    await this.bindSessionRuntimeOrDispose(record);
    this.reportLoadDiagnostics(record, runtime);
    await this.persistSnapshot(record);
    const snapshot = buildSnapshot(record);
    await this.emit(record, {
      type: "sessionOpened",
      sessionRef: record.ref,
      timestamp: nowIso(),
      snapshot,
    });
    return selectedText === undefined ? { snapshot } : { snapshot, selectedText };
  }

  private async resolveForkSource(
    sourceRef: SessionRef,
    options: ForkSessionOptions,
  ): Promise<ForkSource> {
    const sourceRecord = await this.ensureRecord(sourceRef);
    const sourceSession = this.requireSession(sourceRecord);
    const sourceManager = sourceSession.sessionManager;
    const sourceFile = sourceRecord.sessionFile ?? sourceManager.getSessionFile();
    if (!sourceFile) {
      throw new Error(
        `Session ${sessionKey(sourceRef)} cannot be forked because no session file is tracked.`,
      );
    }

    // A message is named by its ID, or by its place among those that are shown.
    const shown = shownSession(sourceSession);
    const branch = shown.getBranch();
    const selectedEntry = resolveForkSourceEntry(
      branch,
      displayMessagesFromSession(shown),
      options,
    );
    if (!selectedEntry) {
      // Whoever chose it saw it, so another program went to another branch since.
      if (options.sourceMessageId !== undefined) throw new Error(NOT_SHOWN_ANY_MORE);
      const selector =
        options.sourceMessageIndex !== undefined
          ? `rendered message index ${options.sourceMessageIndex}`
          : `user message index ${options.userMessageIndex}`;
      throw new Error(`Cannot fork session ${sessionKey(sourceRef)}: no ${selector}.`);
    }

    return { sourceRecord, sourceFile, branch, selectedEntry };
  }

  async openSession(sessionRef: SessionRef): Promise<SessionSnapshot> {
    const record = await this.ensureRecord(sessionRef);
    await this.touchWorkspace(record.workspace.workspaceId);
    // No news: whoever listens by now began while it was opening, and was told then what it does.
    return buildSnapshot(asTold(record));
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
    const record = await this.ensureRecord(sessionRef);
    // A run is over once its last steps were told.
    await record.eventQueue;
    // Every Stop mark write on its way, including one queued while waiting, must land (or
    // fail) before the checks below; nothing awaits between the last one and the checks.
    for (let write; (write = this.stopMarkWrites.get(sessionKey(record.ref)));) await write;
    const session = this.requireSession(record);
    if (isAtWork(record) || record.status !== "idle" || record.queuedMessages.length > 0) {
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
    record.archivedAt = archivedAt;
    const archived = await this.catalogs.sessions
      .archiveSessionUnlessStopped(
        record.ref,
        archivedAt,
        expect.lastRunOutcome === "completed"
          ? newestReplyEntryId(session.sessionManager.getBranch())
          : undefined,
      )
      .catch(() => false);
    if (!archived && record.archivedAt === archivedAt) record.archivedAt = undefined;
    await this.persistSnapshot(record);
    if (!archived) throw changed;
    await this.emit(record, sessionUpdatedEvent(record));
  }

  async unarchiveSession(sessionRef: SessionRef): Promise<void> {
    await this.updateArchivedState(sessionRef, undefined);
  }

  async sendUserMessage(sessionRef: SessionRef, input: SessionMessageInput): Promise<void> {
    const stops = this.stopsOf(sessionRef);
    const record = await this.ensureRecord(sessionRef);
    // Counted until the send marks the session busy, so an idle-only archive cannot
    // slip in while it waits for reloads to settle.
    record.sendsSettling += 1;
    const { onKept } = input;
    const kept = onKept && queuedMessageFromInput(input, nowIso());
    let sending: Promise<void>;
    try {
      if (kept) await this.keepSentMessage(record, kept, onKept);
      await this.settleBeforeSend(record, input.text);
      // The last turn can still be ending, and may have to take its message back out of Pi.
      while (record.startedPrompt && record.session && !record.session.isStreaming) {
        if (this.isExtensionCommand(record.session, input.text)) break;
        await record.startedPrompt.catch(() => undefined);
        await this.settleBeforeSend(record, input.text);
      }
      record.queuedStartFailed = false;
      sending = this.sendReadyMessage(record, { ...input, kept, stops, revivesArchived: true });
    } finally {
      record.sendsSettling -= 1;
    }
    if (!kept) return sending;
    // One that was not sent is kept until whoever sent it has it again.
    return sending.then(
      () => this.forgetMessage(record, kept),
      (error: unknown) => {
        if (isMessageSent(error)) this.forgetMessage(record, kept);
        throw error;
      },
    );
  }

  /** Before pi gets it, and before it is gone from where it was. */
  private async keepSentMessage(
    record: ManagedSessionRecord,
    message: SessionQueuedMessage,
    onKept: NonNullable<SessionMessageInput["onKept"]>,
  ): Promise<void> {
    if (this.sendsNoMore) throw new Error(QUITTING);
    // A command is no message, and its thread does not tell whether it ran.
    if (!this.isExtensionCommand(this.requireSession(record), message.text)) {
      record.leavingMessages = [...record.leavingMessages, message];
      try {
        this.keepMessages(record);
      } catch (error) {
        this.forgetMessage(record, message);
        const isDeleted = record.sessionFile !== undefined && !existsSync(record.sessionFile);
        throw isDeleted ? cannotSaveAnew(error) : cannotGoOn(error);
      }
    }
    await onKept(() => this.forgetMessage(record, message));
  }

  private forgetMessage(record: ManagedSessionRecord, message: SessionQueuedMessage): void {
    record.leavingMessages = record.leavingMessages.filter((other) => other !== message);
    this.setWaiting(
      record,
      record.queuedMessages.filter((other) => other !== message),
    );
  }

  /** Every change to what waits goes through here, so that it is kept beside the thread. */
  private setWaiting(record: ManagedSessionRecord, waiting: readonly SessionQueuedMessage[]): void {
    record.queuedMessages = waiting;
    record.waitingChanges += 1;
    this.keepOrTell(record);
  }

  /** Answers whether it is kept. */
  private keepOrTell(record: ManagedSessionRecord): boolean {
    try {
      this.keepMessages(record);
      record.toldNotKept = false;
      return true;
    } catch (error) {
      console.warn(
        `[pi-sdk-driver] could not save what waits in ${sessionKey(record.ref)}:`,
        error,
      );
      // Whoever sends one that does not wait is told when that fails.
      if (record.toldNotKept || record.queuedMessages.length === 0) return false;
      record.toldNotKept = true;
      this.notify(record, "error", cannotKeep(error));
      return false;
    }
  }

  /** Has the file beside the thread tell what the model does not have yet. Throws if that fails. */
  private keepMessages(record: ManagedSessionRecord): void {
    const manager = record.session?.sessionManager;
    const file = record.sessionFile;
    if (!manager || !file) return;
    // While something could not be saved, what is in the open thread can be missing in its file.
    if (record.leavingMessages.length > 0 && !hasUnsavedEntries(manager)) {
      const names = namesInThread(manager);
      record.leavingMessages = record.leavingMessages.filter(({ id }) => !names.has(id));
    }
    const kept = { leaving: record.leavingMessages, waiting: record.queuedMessages };
    const { leaving, waiting } = record.keptMessages;
    if (isSameList(leaving, kept.leaving) && isSameList(waiting, kept.waiting)) return;
    // What waits belongs to whoever holds the thread, which can be another copy of the app by now.
    const holder = this.sessionHolder(file);
    if (holder === "released") return;
    if (holder === "other") throw new Error("Another copy of the app has this chat open now.");
    // One that an extension just began has no file yet, and without it nobody finds what waits.
    if (kept.leaving.length > 0 || kept.waiting.length > 0) forcePersistPiSession(manager);
    saveQueue(file, kept);
    record.keptMessages = kept;
  }

  /** For a thread that was just opened, also in place of the one that was open here before. */
  private restoreMessages(record: ManagedSessionRecord, before?: string): void {
    const file = record.sessionFile;
    if (!file) return;
    const { waiting, problem } = restoreQueue(file, this.getWritableSessionManager(record));
    if (problem) this.notify(record, "error", problem);
    record.keptMessages = { leaving: [], waiting };
    record.toldNotKept = false;
    const { leavingMessages: leaving, queuedMessages: along } = record;
    record.leavingMessages = [];
    if (before === undefined) return this.setWaiting(record, waiting);
    // What waited there goes along, and is gone from there once it is kept here.
    this.setWaiting(record, [...waiting, ...along]);
    if (record.toldNotKept) return;
    try {
      saveQueue(before, { leaving, waiting: [] });
    } catch (error) {
      console.warn("[pi-sdk-driver] what waited in the thread before still waits there:", error);
    }
  }

  /**
   * For quitting: no message reaches pi from now on, also not one that is on its way. Answers with
   * the sessions that have theirs, which all others never get.
   */
  stopSending(): ReadonlySet<string> {
    this.sendsNoMore = true;
    // The last try for what could not be saved.
    for (const record of this.records.values()) this.keepOrTell(record);
    return new Set([...this.records].flatMap(([key, record]) => (record.startedPrompt ? key : [])));
  }

  /**
   * For quitting, after stopSending: every run ends as its Stop ends it, but what waits is kept.
   * Answers once their last steps were told. Rejects when a thread has more than its files then.
   */
  async stopRuns(): Promise<void> {
    await Promise.allSettled(
      [...this.records.values()].map(async (record) => {
        if (record.session?.isStreaming) await this.cancelCurrentRun(record.ref);
        await record.eventQueue;
      }),
    );
    const unsaved = [...this.records.values()].filter((record) => {
      const manager = record.session?.sessionManager;
      return !this.keepOrTell(record) || (manager !== undefined && hasUnsavedEntries(manager));
    });
    if (unsaved.length > 0) throw new Error(`${unsaved.length} threads are not saved as they are`);
  }

  /** Synchronous until the session counts as busy (promptStarting, or a command running). */
  private async sendReadyMessage(record: ManagedSessionRecord, input: SendInput): Promise<void> {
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
    // Pi would refuse it only later, when the thread's state is that of the other message.
    if (record.promptStarting && !session.isStreaming && !isExtensionCommand) {
      throw new Error("Another message is just being sent. Send this one again in a moment.");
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
    // A correction to a turn that was stopped since starts none of its own. It waits.
    const isStopped = () => record.stops !== input.stops;
    const isQueuedMessage =
      !isExtensionCommand && Boolean(input.deliverAs) && (session.isStreaming || isStopped());
    const runId = isQueuedMessage || isExtensionCommand ? undefined : crypto.randomUUID();
    if (!isQueuedMessage && !isExtensionCommand) {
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
    if (input.revivesArchived && !isExtensionCommand) record.archivedAt = undefined;
    record.config = deriveSessionConfig(session.sessionManager);
    const { preview } = record;
    // A card button's command is not something the user said, so it leaves the preview.
    const nextPreview = input.extensionCommandOnly ? preview : truncate(input.text);
    record.preview = nextPreview;
    try {
      saveUnsavedEntries(session.sessionManager);
      await this.persistSnapshot(record);
      await this.emit(record, sessionUpdatedEvent(record));
    } catch (error) {
      // Nothing was sent, so its row shows what was said last, also when that came meanwhile.
      if (record.preview === nextPreview) record.preview = preview;
      if (runId) return this.startFailed(record, runId, error);
      record.promptStarting = false;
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
        if (!session.isStreaming && !isStopped()) throw finished();
        // Added to pi's queue as it is, in a queue step so it can't interleave with a change.
        const entry = queuedMessageFromInput(input, record.updatedAt);
        let queued = false;
        await this.queueStep(record, async (current) => {
          if (!current.isStreaming && !isStopped()) throw finished();
          if (isStopped()) this.stoppedMessages.add(entry);
          this.setWaiting(record, [...record.queuedMessages, entry]);
          try {
            if (this.maySendNow(entry)) await this.giveToPi(current, entry);
          } catch (error) {
            this.forgetMessage(record, entry);
            throw error;
          }
          // What the Stop itself does to the queue can be over by now.
          this.setStoppedAside(record);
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
        // One that waited, joined this turn and could not be saved.
        let lost: SessionQueuedMessage | undefined;
        let began = false;
        let refused = false;
        const isKept = input.kept !== undefined || record.startingQueuedMessage !== undefined;
        // Begun a moment later, so that `prompt` is there also if pi starts the turn at once.
        const prompt = Promise.resolve().then(() => {
          record.keptPromptInPi = isKept;
          return sendOnce(
            session,
            promptText,
            {
              ...(images && images.length > 0 ? { images } : {}),
              source: "interactive",
              again: input.again,
            },
            () => {
              // pi does not get the message then. It stays busy, which nobody sees any more.
              refused = this.sendsNoMore;
              if (refused) throw new Error(QUITTING);
              began = true;
              record.keptPromptInPi = false;
              record.startedPrompt = prompt;
              record.startingSentMessage = input.kept;
            },
            (message) => {
              lost = oursIn(message);
            },
          );
        });
        try {
          await prompt;
          if (!began) {
            // An extension took the message for itself, and there is no turn that ends.
            record.runningRunId = undefined;
            record.status = "idle";
          }
        } finally {
          record.startedPrompt = undefined;
          if (!refused) record.keptPromptInPi = false;
          record.promptStarting = false;
          record.startingSentMessage = undefined;
          if (record.abortOnRunStart) {
            // Pi never started a run for this prompt, so nothing is left to stop.
            record.abortOnRunStart = false;
            record.cancellationRequested = false;
          }
          // pi's agent_settled arrives inside prompt(), while the send still counted as busy.
          this.whenIdle(record);
          if (lost) await this.returnQueuedMessage(record, lost);
        }
        if (!began) {
          await this.tryPersistSnapshot(record);
          await this.emit(record, sessionUpdatedEvent(record));
        }
      }

      if (isExtensionCommand) {
        await this.syncRecordAfterSessionMutation(record, { emitUpdate: true });
      }
    } catch (error) {
      // A card button's command failing says nothing about the thread, which may be mid-run:
      // leave its state alone and let the app report the failure.
      if (input.extensionCommandOnly) throw error;
      record.preview = error instanceof Error ? error.message : String(error);
      if (runId) return this.startFailed(record, runId, error);
      if (isExtensionCommand) {
        record.runningRunId = undefined;
        record.status = "idle";
      } else if (record.session?.isStreaming || isRecordBusy(record)) {
        // The run may have settled while the message waited to be queued.
        record.status = "running";
      }
      record.updatedAt = nowIso();
      await this.tryPersistSnapshot(record);
      await this.emit(record, {
        type: "runFailed",
        sessionRef: record.ref,
        timestamp: nowIso(),
        error: toSessionErrorInfo(error, "SEND_FAILED"),
      });
      await this.emit(record, sessionUpdatedEvent(record));
      throw error;
    }
  }

  /** The turn of this start ended or never began. One that something else started goes on. */
  private async startFailed(
    record: ManagedSessionRecord,
    runId: string,
    error: unknown,
  ): Promise<never> {
    const ended = !record.session?.isStreaming;
    record.promptStarting = false;
    if (ended) {
      record.runningRunId = undefined;
      record.status = "failed";
      // A Stop was for this start, and there is nothing left to stop.
      record.cancellationRequested = false;
      record.abortOnRunStart = false;
    }
    record.updatedAt = nowIso();
    // A prompt that failed before a run started has no turn end to run the reload.
    this.whenIdle(record);
    // What pi told before is still on its way, and says that the thread is running or idle.
    await record.eventQueue;
    await this.tryPersistSnapshot(record);
    if (ended)
      await this.emit(record, {
        type: "runFailed",
        sessionRef: record.ref,
        timestamp: record.updatedAt,
        error: toSessionErrorInfo(error, "SEND_FAILED"),
        runId,
      });
    await this.emit(record, sessionUpdatedEvent(record));
    throw error;
  }

  /**
   * A reload swaps the session's extensions and tools, so a message goes to the reloaded ones.
   * It waits for reloads in flight (looping, as one can queue behind another) and, when a turn
   * just ended with a reload pending that has not started yet (its run waits for the event
   * queue), starts that reload now rather than letting a new turn slip in with the old tools.
   * Then it goes on from what another program added to the thread. Throws if the person has to know
   * something before that.
   */
  private async settleBeforeSend(record: ManagedSessionRecord, text: string): Promise<void> {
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
      } else if (!record.session || record.closed) {
        return;
      } else if (this.isExtensionCommand(record.session, text)) {
        // No message, and it can be what ends the thing that runs here.
        const opening = isRecordBusy(record) ? undefined : this.catchUp(record);
        if (opening) await opening;
        return;
      } else {
        const opening = this.catchUp(record);
        if (opening) await opening;
        const { untold } = record;
        record.untold = undefined;
        if (untold) throw new Error(untold);
        return;
      }
    }
  }

  /**
   * For what adds to a thread: that follows what its file ends with, or would hide it. It waits only
   * until the new session has the thread, and never for a reload. An extension that ends or starts
   * then, and whoever is told of it, can be what asks for the change.
   */
  private async ensureCurrent(sessionRef: SessionRef): Promise<ManagedSessionRecord> {
    const record = await this.ensureRecord(sessionRef);
    while (record.opening) await record.opening.catch(() => undefined);
    if (record.reloadInFlight) return record;
    this.catchUp(record)?.catch((error: unknown) => {
      console.warn(`[pi-sdk-driver] opening ${sessionKey(record.ref)} again failed:`, error);
    });
    await record.opening;
    return record;
  }

  /** For what asks the extensions first: they have started as well. */
  private async ensureStarted(sessionRef: SessionRef): Promise<ManagedSessionRecord> {
    const record = await this.ensureRecord(sessionRef);
    while (record.reloadInFlight) await record.reloadInFlight.catch(() => undefined);
    await this.catchUp(record);
    return record;
  }

  /**
   * Has the open thread go on from its file, if another program added something there. Nothing waits
   * if there is nothing to do. Throws if it cannot be done now.
   */
  private catchUp(record: ManagedSessionRecord): Promise<void> | undefined {
    if (!this.addedToFile(record)) return undefined;
    let hasOpened!: () => void;
    const opened = new Promise<void>((resolve) => (hasOpened = resolve));
    const turn = this.takeTurn(record, async () => {
      const added = this.addedToFile(record);
      if (added) await this.openAgain(record, added, hasOpened);
    });
    const opening = Promise.race([opened, turn]).finally(() => {
      if (record.opening === opening) record.opening = undefined;
    });
    // Whoever waits for the turn is told.
    opening.catch(() => undefined);
    record.opening = opening;
    return turn.then(() => {
      if (this.addedToFile(record)) throw new Error(BEING_WRITTEN);
    });
  }

  /**
   * What the file of an open thread has and its session does not. During a run that is not asked: it
   * goes on from what is shown. Throws if the thread cannot be opened again now.
   */
  private addedToFile(record: ManagedSessionRecord): AddedToFile | undefined {
    const { session, sessionFile: file } = record;
    if (!session || !file || session.isStreaming || record.promptStarting) return undefined;
    const half = hasUnsavedEntries(session.sessionManager) ? undefined : halfWritten(file);
    const saved = addedElsewhere(session);
    if (!saved && half === undefined) return undefined;
    // An open question would be thrown away, and what runs would be broken off.
    if (isRecordBusy(record) || record.runAwaitingSettle || record.pendingHostUiRequests.size > 0) {
      throw new Error(BUSY_HERE);
    }
    // Opening the file ends the line, which must not happen in the middle of a write.
    if (half !== undefined && half !== record.toldHalf) {
      record.toldHalf = half;
      throw new Error(BEING_WRITTEN);
    }
    return { session, file, saved };
  }

  /**
   * Opens a thread of ours again from its file, in place of the session that is open. The new one is
   * there before the old one ends, so if that fails, the thread is as it was. It takes the place of
   * the old one at once, so nothing reaches one that the thread has left. What waits, who listens and
   * the lease stay with the record.
   */
  private async openAgain(
    record: ManagedSessionRecord,
    { session, file, saved }: AddedToFile,
    hasOpened: () => void,
  ): Promise<void> {
    const { model, thinkingLevel } = session;
    const count = session.sessionManager.getEntryCount();
    const news = saved && newsOf(session, saved, record.seenEnd);
    const opened = await openHeldSession(file, record.ref.sessionId, await this.getLeaseIdentity());
    const runtime = await this.createAgentSessionRuntimeImpl({
      ...this.baseCreateOptions(
        record.workspace,
        opened,
        this.extensionFlagValuesForSession?.(record.ref),
      ),
      sessionStartEvent: { type: "session_start", reason: "resume", previousSessionFile: file },
      // What the person sees chosen here, whatever the other program used.
      ...(model
        ? { resolveInitialModel: (models) => models.getModel(model.provider, model.id) }
        : {}),
      thinkingLevel,
    });
    const next = runtime.session;
    const isLeft = (now: AgentSession) => record.closed || record.session !== now;
    try {
      // Once the lease is given back, another one can have the file.
      if (isLeft(session) || this.leasesClosed || this.sessionHolder(file) !== "us") {
        throw new Error(CLOSED_MEANWHILE);
      }
      if (
        isRecordBusy(record) ||
        record.pendingHostUiRequests.size > 0 ||
        session.sessionManager.getEntryCount() !== count
      ) {
        throw new Error(BUSY_HERE);
      }
      // What came since would be hidden by what is added here from now on.
      if (addedElsewhere(next)) throw new Error(BEING_WRITTEN);
      // The choice is the newest again, also for the next start.
      const chosen = opened.buildSessionContext();
      if (
        next.model &&
        (next.model.provider !== chosen.model?.provider || next.model.id !== chosen.model.modelId)
      ) {
        opened.appendModelChange(next.model.provider, next.model.id);
      }
      if (next.thinkingLevel !== chosen.thinkingLevel) {
        opened.appendThinkingLevelChange(next.thinkingLevel);
      }
    } catch (error) {
      // The session that is open goes on, with what began in it meanwhile.
      stopSaving(opened);
      await this.endRuntime(runtime);
      throw error;
    }
    const previous = this.requireRuntime(record);
    this.resetExtensionUi(record);
    record.unsubscribeAgent?.();
    record.unsubscribeAgent = undefined;
    stopSaving(session.sessionManager);
    record.runtime = runtime;
    record.session = next;
    hasOpened();
    await endFor(next, session, () => previous.dispose()).catch((error: unknown) => {
      console.warn(`[pi-sdk-driver] ending the session before failed:`, error);
    });
    if (isLeft(next)) throw new Error(CLOSED_MEANWHILE);
    await this.bindSessionRuntimeOrDispose(record);
    if (isLeft(next)) throw new Error(CLOSED_MEANWHILE);
    record.untold = news?.first;
    record.seenEnd = undefined;
    this.queueDriverEvents(
      record,
      [
        {
          type: "transcriptReplaced",
          sessionRef: record.ref,
          timestamp: nowIso(),
          transcript: transcriptFromSession(opened, record.updatedAt),
        },
      ],
      { persistSnapshot: false },
    );
    if (news?.aside) this.notify(record, "warning", news.aside);
    // Whoever shows the thread has all of it before a message goes on from there.
    await record.eventQueue;
    await this.syncRecordAfterSessionMutation(record, { emitUpdate: true });
    await this.queueStep(record, (current) => this.fillPiQueue(record, current));
  }

  async holdQueuedMessage(
    sessionRef: SessionRef,
    messageId: string,
    held: boolean,
  ): Promise<SessionQueuedMessage | undefined> {
    const stops = this.stopsOf(sessionRef);
    const record = await this.ensureRecord(sessionRef);
    let found: SessionQueuedMessage | undefined;
    await this.changeQueue(record, stops, (waiting) =>
      waiting.map((message) => {
        if (message.id !== messageId) return message;
        const { held: _held, ...free } = message;
        found = held ? { ...free, held } : free;
        if (this.stoppedMessages.has(message)) this.stoppedMessages.add(found);
        return found;
      }),
    );
    if (!held) this.startQueuedMessageWhenIdle(record);
    return found;
  }

  async changeQueuedMessages(
    sessionRef: SessionRef,
    change: (waiting: readonly SessionQueuedMessage[]) => readonly SessionQueuedMessage[],
  ): Promise<void> {
    const stops = this.stopsOf(sessionRef);
    const record = await this.ensureRecord(sessionRef);
    this.requireSession(record);
    await this.changeQueue(record, stops, (waiting) => {
      const next = change(waiting);
      // A newly queued message is a send, so it brings the thread back from the archive as a
      // direct send does. This undoes an agent archive that landed while the app was still
      // preparing the queue change. Editing or removing does not.
      // So is one that was left over when the app closed, once a person sends it.
      const known = new Set(waiting.filter(({ leftOver }) => !leftOver).map(({ id }) => id));
      if (next.some(({ id, leftOver }) => !leftOver && !known.has(id)))
        record.archivedAt = undefined;
      record.queuedStartFailed = false;
      return next;
    });

    record.updatedAt = nowIso();
    // Pi has the queue now, so a failure to save it is not a failed send.
    await this.tryPersistSnapshot(record);
    await this.emit(record, sessionUpdatedEvent(record));
    // The app queues while it believes a turn is running, but pi may have settled already.
    this.startQueuedMessageWhenIdle(record);
  }

  /**
   * Every change to the queue is one step, run one at a time: `change` gets what waits at that
   * moment, then pi's queue is rebuilt from the new list. An older rebuild can then never add back
   * what a newer list dropped.
   */
  private changeQueue(
    record: ManagedSessionRecord,
    stops: number,
    change: (waiting: readonly SessionQueuedMessage[]) => readonly SessionQueuedMessage[],
  ): Promise<void> {
    return this.queueStep(record, async (session) => {
      const leaving = record.queuedMessages.filter((message) =>
        isLeaving(record, session, message),
      );
      const waiting = record.queuedMessages.filter((message) => !leaving.includes(message));
      const next = change(waiting);
      const command = next.find(
        (message) => !waiting.includes(message) && this.isExtensionCommand(session, message.text),
      );
      // Pi runs a command or refuses it, and has no place for it among what waits.
      if (command) {
        throw new Error(
          `${command.text.trim().split(/\s/, 1)[0]} is a command of an extension and cannot wait.`,
        );
      }
      // It was asked for before a Stop, so what it adds waited then, as everything else did.
      if (record.stops !== stops) for (const message of next) this.stoppedMessages.add(message);
      this.setWaiting(record, [...leaving, ...next]);
      await this.fillPiQueue(record, session);
    });
  }

  /** Asked as a request comes, before anything is awaited, so that no Stop after it is missed. */
  private stopsOf(sessionRef: SessionRef): number {
    return this.records.get(sessionKey(sessionRef))?.stops ?? 0;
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

  /** Pi gets what may be sent as it is now. The list stays the one that counts. */
  private async fillPiQueue(record: ManagedSessionRecord, session: AgentSession): Promise<void> {
    this.setStoppedAside(record);
    const messages = record.queuedMessages.filter(
      (message) => maySend(message) && !isLeaving(record, session, message),
    );
    session.clearQueue();
    if (this.sendsNoMore) return;
    for (const message of messages) {
      await this.giveToPi(session, message).catch((error: unknown) => {
        // It still waits in the list, for a turn of its own.
        console.warn(
          `[pi-sdk-driver] pi did not queue a message for ${sessionKey(record.ref)}:`,
          error,
        );
      });
      // A Stop or a quit came meanwhile, and the others stay here as well.
      if (!this.maySendNow(message)) return;
    }
  }

  /** Unless a Stop or a quit comes while an extension looks at it: then it stays here. */
  private giveToPi(session: AgentSession, message: SessionQueuedMessage): Promise<void> {
    return queueInPi(session, message, () => this.maySendNow(message));
  }

  private maySendNow(message: SessionQueuedMessage): boolean {
    return !this.sendsNoMore && !this.stoppedMessages.has(message);
  }

  /** pi does not have it: it waits in front again, and nothing starts until the person acts. */
  private async returnQueuedMessage(
    record: ManagedSessionRecord,
    message: SessionQueuedMessage,
  ): Promise<void> {
    // Until it is back in the list, a Stop finds it here.
    if (![...record.leavingMessages, ...record.queuedMessages].includes(message))
      record.leavingMessages = [...record.leavingMessages, message];
    let returned: SessionQueuedMessage | undefined;
    await this.queueStep(record, async (session) => {
      // Asked only now, as a Stop can come while this step waits for its turn.
      returned = this.stoppedMessages.has(message)
        ? leftOverFrom(message)
        : { ...message, mode: "followUp" };
      record.queuedStartFailed = true;
      record.leavingMessages = record.leavingMessages.filter((other) => other !== message);
      this.setWaiting(record, [
        returned,
        ...record.queuedMessages.filter((other) => other !== message),
      ]);
      await this.fillPiQueue(record, session);
    });
    // The step is skipped when the session closed.
    if (!returned) return;
    // What pi told of its start is still on its way, and shows the queue without it.
    await record.eventQueue;
    record.updatedAt = nowIso();
    await this.tryPersistSnapshot(record);
    await this.emit(record, {
      type: "queuedMessageReturned",
      sessionRef: record.ref,
      timestamp: record.updatedAt,
      message: returned,
    });
    await this.emit(record, sessionUpdatedEvent(record));
  }

  /**
   * pi reads its queue only during a turn and empties it before the turn settles, so a message
   * queued after that (the app still showed the turn running) waits for a turn nobody starts.
   * Once the session is idle and its events are delivered, the first queued message starts the
   * next turn and the rest stay queued behind it. A start that fails puts the message back and
   * waits for the person's next send or queue change, rather than retrying on its own.
   */
  private startQueuedMessageWhenIdle(record: ManagedSessionRecord): void {
    if (!record.queuedMessages.some(maySend)) return;
    if (record.queuedStartScheduled) {
      record.queuedStartRecheck = true;
      return;
    }
    // Held until the started turn ends, so idle points inside it don't start another.
    record.queuedStartScheduled = true;
    record.queuedStartRecheck = false;
    let started = false;
    record.eventQueue
      .then(async () => {
        if (record.queuedStartFailed || this.sendsNoMore) return;
        try {
          await this.settleBeforeSend(record, "");
        } catch (error) {
          record.queuedStartFailed = true;
          this.notify(record, "error", error instanceof Error ? error.message : String(error));
          return;
        }
        let first: SessionQueuedMessage | undefined;
        let sent: Promise<void> | undefined;
        await this.queueStep(record, async (session) => {
          if (this.sendsNoMore || record.queuedStartFailed || isRecordBusy(record)) return;
          if (record.reloadPending || record.reloadInFlight) {
            record.queuedStartRecheck = true;
            return;
          }
          const ready = record.queuedMessages.filter(maySend);
          // pi delivers steering before follow-ups, so a steer goes first.
          first = ready.find((message) => message.mode === "steer") ?? ready[0];
          if (!first) return;
          record.startingQueuedMessage = first;
          started = true;
          // pi's queue is cleared before the prompt reads it. sendReadyMessage marks the session
          // busy before its first await, so nothing else starts a turn in between.
          session.clearQueue();
          sent = this.sendReadyMessage(record, {
            stops: record.stops,
            text: first.text,
            ...(first.attachments ? { attachments: first.attachments } : {}),
          });
          sent.catch(() => undefined);
          await this.fillPiQueue(record, session);
        });
        if (!first || !sent) return;
        const starting = first;
        try {
          await sent;
        } catch (error) {
          if (!isMessageSent(error)) await this.returnQueuedMessage(record, starting);
          throw error;
        } finally {
          if (record.startingQueuedMessage === starting) record.startingQueuedMessage = undefined;
          // An extension can have taken it for itself, so that pi never started it.
          const stillWaits = record.queuedMessages.includes(starting);
          this.forgetMessage(record, starting);
          if (stillWaits) await this.emit(record, sessionUpdatedEvent(record));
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

  /**
   * After a Stop, what waited is left over as after a quit. One that is just leaving is sent, or it
   * is set aside once it turns out that it was not. One that a person is changing is theirs, and is
   * set aside when they leave it as it was.
   */
  private setStoppedAside(record: ManagedSessionRecord): void {
    const { session } = record;
    if (!session) return;
    const aside: SessionQueuedMessage[] = [];
    const waiting = record.queuedMessages.map((message) => {
      if (
        message.leftOver ||
        message.held ||
        !this.stoppedMessages.has(message) ||
        isLeaving(record, session, message)
      )
        return message;
      const left = leftOverFrom(message);
      aside.push(left);
      return left;
    });
    if (aside.length === 0) return;
    this.setWaiting(record, waiting);
    // A steering message has a row in the thread already, as if it were sent.
    const timestamp = nowIso();
    this.queueDriverEvents(
      record,
      [
        ...aside.map((message) => ({
          type: "queuedMessageReturned" as const,
          sessionRef: record.ref,
          timestamp,
          message,
        })),
        sessionUpdatedEvent(record),
      ],
      { persistSnapshot: false },
    );
  }

  async cancelCurrentRun(sessionRef: SessionRef, runId?: string): Promise<boolean> {
    const record = this.records.get(sessionKey(sessionRef));
    // Asked here, as nothing can come between this and the abort below.
    const running = record?.runningRunId;
    if (runId !== undefined && runId !== running) {
      // One that is over already, and only its last steps are still to be told, needs no Stop.
      return record !== undefined && asTold(record).runningRunId === runId;
    }
    if (!record?.session) {
      return true;
    }

    // Asked before Pi's queue is emptied. In doubt there is a turn to wait for.
    const neverBegins =
      this.sendsNoMore && record.keptPromptInPi && onlyPreparesTurn(record.session);
    record.cancellationRequested = true;
    if (record.runAwaitingSettle) record.stopBeforeSettle = true;
    if (record.promptStarting && !record.session.isStreaming) {
      record.abortOnRunStart = true;
    }
    // What waits goes on waiting, but from now on only a person sends it. What they write while the
    // turn still ends comes after this, and waits as usual.
    if (!this.sendsNoMore) {
      record.stops += 1;
      for (const message of [...record.leavingMessages, ...record.queuedMessages])
        this.stoppedMessages.add(message);
      this.setStoppedAside(record);
      record.queuedStartFailed = true;
    }
    record.session.clearQueue();
    // Again after the queue changes that are already on their way.
    this.queueStep(record, (session) => this.fillPiQueue(record, session)).catch(() => undefined);
    try {
      const aborted = record.session.abort();
      // Pi stays busy with a message that it does not get any more, and an extension can hold that.
      if (neverBegins) aborted.catch(() => undefined);
      else await aborted;
    } catch (error) {
      // Abort is best-effort. Even if the runtime reports a failure we still
      // reset local run state below so the UI does not stay stuck on "running".
      console.warn(`[pi-sdk-driver] abort failed for ${sessionKey(record.ref)}:`, error);
    }
    // The next run can begin as this one ends. Its state and its queue are its own.
    if (record.runningRunId !== undefined && record.runningRunId !== running) return true;

    record.runningRunId = undefined;
    record.status = "idle";
    // It has ended, so a failure to save that is not a Stop that failed.
    await this.tryPersistSnapshot(record);
    await this.emit(record, sessionUpdatedEvent(record));
    this.whenIdle(record);
    return true;
  }

  async setSessionModel(sessionRef: SessionRef, selection: SessionModelSelection): Promise<void> {
    const record = await this.ensureCurrent(sessionRef);
    const session = record.session;
    if (!session) {
      throw new Error(`Session ${sessionKey(record.ref)} is not active.`);
    }

    // The session's own runtime, not a shared one: it holds this workspace's
    // extension providers, so the endpoint and credentials resolved here are the
    // ones this workspace registered even if another workspace claims the id.
    const model = await requireSessionModel(
      session.modelRuntime,
      selection.provider,
      selection.modelId,
    );
    const registry = new ModelRegistry(session.modelRuntime);
    const auth = await registry.getApiKeyAndHeaders(model);
    if (!auth.ok) {
      throw new Error(auth.error);
    }
    // Nobody asked for a closed thread to be opened for this, and its file can be somebody else's.
    if (record.closed || !record.session || this.leasesClosed) throw new Error(CLOSED_MEANWHILE);
    // The thread has been opened again since, or is just now.
    if (record.opening || record.session !== session) {
      return this.setSessionModel(sessionRef, selection);
    }

    const previousModel = session.model;
    const previousThinkingLevel = session.supportsThinking()
      ? session.thinkingLevel
      : (session.settingsManager.getDefaultThinkingLevel() ?? DEFAULT_SESSION_THINKING_LEVEL);

    session.agent.state.model = model;
    session.sessionManager.appendModelChange(model.provider, model.id);
    this.applySessionThinkingLevel(session, previousThinkingLevel);
    await this.emitModelSelection(session, model, previousModel);
    forcePersistPiSession(session.sessionManager);
    record.config = deriveSessionConfig(session.sessionManager);
    this.refreshUsage(record);
    await this.persistSnapshot(record);
    await this.emit(record, sessionUpdatedEvent(record));
  }

  async setSessionThinkingLevel(sessionRef: SessionRef, thinkingLevel: string): Promise<void> {
    const record = await this.ensureCurrent(sessionRef);
    const session = this.requireSession(record);
    this.applySessionThinkingLevel(session, thinkingLevel);
    forcePersistPiSession(session.sessionManager);
    record.config = deriveSessionConfig(session.sessionManager);
    await this.persistSnapshot(record);
    await this.emit(record, sessionUpdatedEvent(record));
  }

  async renameSession(sessionRef: SessionRef, title: string): Promise<void> {
    const record = await this.ensureCurrent(sessionRef);
    const nextTitle = title.trim();
    if (!nextTitle) {
      throw new Error("Session title cannot be empty.");
    }

    const sessionManager = this.getWritableSessionManager(record);
    sessionManager.appendSessionInfo(nextTitle);
    forcePersistPiSession(sessionManager);
    record.title = nextTitle;
    await this.persistSnapshot(record);
    await this.emit(record, sessionUpdatedEvent(record));
  }

  async compactSession(sessionRef: SessionRef, customInstructions?: string): Promise<void> {
    const record = await this.ensureStarted(sessionRef);
    if (!record.session) {
      throw new Error(`Session ${sessionKey(sessionRef)} is not active.`);
    }

    await record.session.compact(customInstructions);
    record.runningRunId = undefined;
    record.status = "idle";
    record.config = deriveSessionConfig(record.session.sessionManager);
    record.preview = extractPreview(record.session.messages) ?? record.preview;
    this.refreshUsage(record);
    await this.persistSnapshot(record);
    await this.emit(record, sessionUpdatedEvent(record));
    this.whenIdle(record);
  }

  /**
   * Reloads now when the session is idle. A reload tears down extensions (and their MCP
   * connections and tools), so, like pi's own /reload, it never interrupts a running turn or a
   * compaction: the reload waits and runs when that ends.
   */
  async reloadSessionWhenIdle(sessionRef: SessionRef): Promise<"reloaded" | "deferred"> {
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
    this.setStoppedAside(record);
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
   * Every reload of a session goes through here. The pending flag is cleared before anything
   * awaits, so a deferred reload asked for twice runs once.
   */
  private runReload(record: ManagedSessionRecord): Promise<void> {
    record.reloadPending = false;
    return this.takeTurn(record, async () => {
      this.resetExtensionUi(record);
      await this.requireSession(record).reload();
      await this.syncRecordAfterSessionMutation(record, { emitUpdate: true });
    });
  }

  /** Runs what loads the extensions of a thread anew, after what does so already. */
  private takeTurn(record: ManagedSessionRecord, load: () => Promise<void>): Promise<void> {
    const previous = record.reloadInFlight ?? Promise.resolve();
    const turn = previous
      .catch(() => undefined)
      .then(load)
      .finally(() => {
        if (record.reloadInFlight === turn) record.reloadInFlight = undefined;
      });
    record.reloadInFlight = turn;
    return turn;
  }

  /** Asks the open session, for its file does not tell to which branch it went. */
  async canSendAgain(sessionRef: SessionRef, failure: string): Promise<boolean> {
    const { sessionManager } = this.requireSession(await this.ensureStarted(sessionRef));
    return unansweredMessage(sessionManager, failure) !== undefined;
  }

  async getSessionTree(sessionRef: SessionRef): Promise<SessionTreeSnapshot> {
    const record = await this.ensureRecord(sessionRef);
    const session = this.requireSession(record);
    const manager = addedElsewhere(session) ?? session.sessionManager;
    return {
      nodes: toSessionTreeNodeSnapshots(manager.getTree()),
      leafId: manager.getLeafId(),
    };
  }

  async navigateSessionTree(
    sessionRef: SessionRef,
    targetId: string,
    options: NavigateSessionTreeOptions = {},
  ): Promise<NavigateSessionTreeResult> {
    const record = await this.ensureStarted(sessionRef);
    const session = this.requireSession(record);
    const result = await moveTo(session, targetId, options);
    if (result.cancelled || result.aborted) {
      return {
        cancelled: result.cancelled,
        ...(result.aborted ? { aborted: true } : {}),
        ...(result.editorText ? { editorText: result.editorText } : {}),
        ...(result.summaryEntry ? { summaryCreated: true } : {}),
      };
    }

    record.updatedAt = nowIso();
    await this.syncRecordAfterSessionMutation(record, { emitUpdate: true });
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

    record.listeners.add(listener);
    void Promise.resolve(listener(sessionUpdatedEvent(asTold(record)))).catch(() => {});
    this.replayExtensionUiState(record, listener);
    for (const request of record.undeliveredLoadNotices.splice(0)) {
      void Promise.resolve(
        listener({ type: "hostUiRequest", sessionRef: record.ref, timestamp: nowIso(), request }),
      ).catch(() => {});
    }

    return () => {
      for (const currentRecord of this.records.values()) {
        currentRecord.listeners.delete(listener);
      }
    };
  }

  async closeSession(sessionRef: SessionRef): Promise<void> {
    const record = this.records.get(sessionKey(sessionRef));
    if (!record) {
      return;
    }

    record.closed ||= "closed";
    record.runningRunId = undefined;
    record.status = "idle";
    this.clearExtensionUiState(record);
    this.cancelPendingHostUiRequests(record);

    await this.disposeRecordRuntime(record);

    // Whoever listens stops with that, so what came before has to be told first.
    await record.eventQueue;
    try {
      await this.persistSnapshot(record);
    } finally {
      await this.emit(record, {
        type: "sessionClosed",
        sessionRef: record.ref,
        timestamp: nowIso(),
        reason: "manual",
      });
    }
  }

  private async ensureRecord(sessionRef: SessionRef): Promise<ManagedSessionRecord> {
    const key = sessionKey(sessionRef);
    const existing = this.records.get(key);
    if (existing && existing.session && !existing.closed) {
      return existing;
    }

    // Dedupe concurrent reopen/create for the same session. Without this, two
    // callers both pass the guard above, both build a runtime across the awaits
    // below, and the second overwrites (and leaks) the first.
    return singleFlight(this.ensureRecordInFlight, key, () =>
      this.whileComing(sessionRef.workspaceId, () => this.createOrReopenRecord(sessionRef, key)),
    );
  }

  private async createOrReopenRecord(
    sessionRef: SessionRef,
    key: string,
  ): Promise<ManagedSessionRecord> {
    const existing = this.records.get(key);
    // It gives the lease back at its end, and that would be the lease of the one that is opened here.
    await existing?.ending;

    const sessionEntry = await this.catalogs.sessions.getSession(sessionRef);
    if (!sessionEntry) {
      throw new Error(`Session ${key} is not in the catalog.`);
    }

    // This waits while its project is being removed.
    const workspace = await this.touchWorkspace(sessionEntry.workspaceId);
    if (!workspace) {
      throw new Error(`Workspace ${sessionEntry.workspaceId} is not in the catalog.`);
    }
    // That can have failed, and then the thread goes on.
    if (existing?.session && !existing.closed) return existing;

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
    const { record, runtime } = await this.withLease(sessionFile, async (leasePath) => {
      const self = await this.getLeaseIdentity();
      const opened = await openHeldSession(sessionFile, sessionRef.sessionId, self);
      const runtime = await this.createAgentSessionRuntimeImpl(
        this.baseCreateOptions(workspace, opened, this.extensionFlagValuesForSession?.(sessionRef)),
      );
      return this.addToProject(workspace.workspaceId, runtime, () => {
        const session = runtime.session;

        const record =
          existing ?? this.createRecord(workspaceToRef(workspace), runtime, sessionEntry.title);
        record.runtime = runtime;
        record.session = session;
        record.sessionFile = sessionFile;
        record.title = sessionEntry.title;
        record.status = sessionEntry.status;
        record.updatedAt = sessionEntry.updatedAt;
        record.archivedAt = sessionEntry.archivedAt;
        record.stoppedReplyId = sessionEntry.stoppedReplyId;
        record.preview = sessionEntry.previewSnippet ?? undefined;
        record.config = deriveSessionConfig(session.sessionManager);
        record.closed = false;
        // The app quits, so the lease goes back right after this.
        if (this.leasesClosed) stopSaving(session.sessionManager);
        else record.leasePath = leasePath;
        this.records.set(key, record);
        return { record, runtime };
      });
    });
    this.syncLeaseHeartbeat();
    this.restoreMessages(record);
    await this.bindSessionRuntimeOrDispose(record);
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
      startedPrompt: undefined,
      keptPromptInPi: false,
      abortOnRunStart: false,
      pendingRunOutcome: undefined,
      stoppedReplyId: undefined,
      runAwaitingSettle: false,
      stopBeforeSettle: false,
      endedUnstarted: new Map(),
      queuedMessages: [],
      leavingMessages: [],
      keptMessages: { leaving: [], waiting: [] },
      toldNotKept: false,
      startingQueuedMessage: undefined,
      startingSentMessage: undefined,
      queuedStartScheduled: false,
      piQueueSync: Promise.resolve(),
      queuedStartRecheck: false,
      sendsSettling: 0,
      queueStepsPending: 0,
      queuedStartFailed: false,
      stops: 0,
      closed: false,
      ending: undefined,
      endingManager: undefined,
      listeners: new Set<SessionEventListener>(),
      eventQueue: Promise.resolve(),
      eventsWaiting: 0,
      told: undefined,
      waitingChanges: 0,
      toldWaiting: undefined,
      unsubscribeAgent: undefined,
      pendingHostUiRequests: new Map(),
      extensionUiState: createEmptyExtensionUiState(),
      undeliveredLoadNotices: [],
      bindingExtensions: false,
      sessionCommands: [],
      usage: undefined,
      leasePath: undefined,
      appendedCustomEntryIds: new Set(),
      reloadPending: false,
      reloadInFlight: undefined,
      opening: undefined,
      extensionCommandsRunning: 0,
      seenEnd: undefined,
      untold: undefined,
      toldHalf: undefined,
    };
    return record;
  }

  private getWritableSessionManager(record: ManagedSessionRecord): SessionManager {
    const sessionManager = record.session?.sessionManager;
    if (!sessionManager) {
      throw new Error(`Session ${sessionKey(record.ref)} is not active.`);
    }
    return sessionManager;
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

  /**
   * Ends what runs in a session that is given up. A model or a step that does not listen must not
   * hold whoever closes the thread.
   */
  private async endRun(session: AgentSession): Promise<void> {
    if (!(await within(END_LIMIT_MS, session.abort()).catch(() => false))) {
      console.warn(`[pi-sdk-driver] ${session.sessionId} is closed while its run goes on`);
    }
    // Pi would wait for the run again before it tells the extensions that the session ends.
    session.abort = () => Promise.resolve();
  }

  /**
   * Ends the session of a record, once: whoever comes while it ends waits for that. Never rejects,
   * so one that fails to end keeps nobody from ending the others, or from telling that it is closed.
   */
  private disposeRecordRuntime(record: ManagedSessionRecord): Promise<void> {
    return (record.ending ??= this.endSession(record)
      .catch((error: unknown) => this.tellNotDisposed(record.ref.sessionId, error))
      .finally(() => {
        record.ending = undefined;
      }));
  }

  /**
   * Another writer can have the file once the lease is given back. So that comes last: what a run and
   * the extensions save as they end is kept if it comes in time, and nothing is saved after it.
   */
  private async endSession(record: ManagedSessionRecord): Promise<void> {
    const { runtime, session } = record;
    if (session) {
      markClosed(session.sessionManager);
      await this.endRun(session);
    }
    // Whoever still listens has heard how the run ended.
    record.unsubscribeAgent?.();
    record.unsubscribeAgent = undefined;
    // Before the last try for the thread itself: what is still not in its file then waits.
    this.keepOrTell(record);
    record.runtime = undefined;
    record.session = undefined;
    record.endingManager = session?.sessionManager;
    record.sessionCommands = [];
    try {
      if (runtime) await this.endRuntime(runtime);
      else session?.dispose();
    } finally {
      if (session) stopSaving(session.sessionManager);
      record.endingManager = undefined;
      await this.releaseSessionLease(record);
    }
  }

  /** An extension that does not end must not hold whoever ends its session. */
  private async endRuntime(runtime: AgentSessionRuntime): Promise<void> {
    const { sessionId } = runtime.session;
    const disposed = runtime.dispose();
    if (!(await within(END_LIMIT_MS, disposed))) {
      disposed.catch((error: unknown) => this.tellNotDisposed(sessionId, error));
    }
  }

  private tellNotDisposed(sessionId: string, error: unknown): void {
    console.warn(`[pi-sdk-driver] failed to dispose the runtime of ${sessionId}:`, error);
  }

  private getLeaseIdentity(): Promise<LeaseIdentity> {
    return (this.leaseIdentity ??= this.readMachineId().then((machineId) => {
      this.self = currentLeaseIdentity(machineId);
      return this.self;
    }));
  }

  private sessionHolder(sessionFile: string, again = false): ReturnType<SessionHolder> {
    const leasePath = sessionLeasePath(sessionFile);
    if (again && this.self && this.heldLeasePaths.has(leasePath)) {
      putLeaseBack(leasePath, this.self);
    }
    const holder = leaseHeldBy(sessionFile, this.self);
    if (holder === "nobody") return this.leasesClosed ? "released" : "nobody";
    return holder === "us" ? "us" : "other";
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

  /**
   * Claims the lease for `sessionFile` or throws. It is held while `run` goes on, whoever else of
   * ours gives it back meanwhile, and after that if a thread has it.
   */
  private async withLease<T>(
    sessionFile: string,
    run: (leasePath: string) => T | Promise<T>,
  ): Promise<T> {
    const use = { leasePath: sessionLeasePath(sessionFile) };
    this.leaseUses.add(use);
    try {
      return await run(await this.claimSessionLease(sessionFile));
    } finally {
      this.leaseUses.delete(use);
      await this.releaseLeasePath(use.leasePath);
    }
  }

  private async claimSessionLease(sessionFile: string): Promise<string> {
    if (this.leasesClosed) {
      throw new Error(`Cannot open session file ${sessionFile}: the app is quitting.`);
    }
    const leasePath = sessionLeasePath(sessionFile);
    await this.trackLeaseWork(leasePath, async () => {
      const staleness = await this.leaseStaleness();
      const result = await acquireLeaseFile(leasePath, staleness);
      if (result.status === "held") {
        throw new SessionLeasedError(sessionFile, result.holder, staleness.self);
      }
      this.heldLeasePaths.add(leasePath);
    });
    return leasePath;
  }

  /** One after the other for each lease, so that giving it back never removes one just claimed. */
  private async trackLeaseWork(leasePath: string, run: () => Promise<void>): Promise<void> {
    const before = this.leaseWork.get(leasePath);
    const work = before ? before.then(run, run) : run();
    this.leaseWork.set(leasePath, work);
    try {
      await work;
    } finally {
      if (this.leaseWork.get(leasePath) === work) this.leaseWork.delete(leasePath);
    }
  }

  /**
   * For quitting. What is open saves nothing any more, and is given back. What still ends gives its
   * own lease back once that is over. If the app is gone before, that lease just stays behind, and
   * nobody takes it for that of a process that runs.
   */
  async releaseSessionLeases(): Promise<void> {
    this.leasesClosed = true;
    await Promise.allSettled(this.leaseWork.values());
    const ending: Promise<void>[] = [];
    for (const record of this.records.values()) {
      if (record.ending) {
        ending.push(record.ending);
        continue;
      }
      if (record.session) stopSavingAtQuit(record.session.sessionManager);
      record.leasePath = undefined;
    }
    this.syncLeaseHeartbeat();
    await Promise.all([...this.heldLeasePaths].map((path) => this.releaseLeasePath(path)));
    await Promise.all(ending);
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
      await this.withLease(sessionFile, (leasePath) => {
        // Quitting has given back what there was, and this one goes back as well.
        if (!this.leasesClosed) record.leasePath = leasePath;
      });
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

  /** Gives a lease back, unless something else of ours still needs it. */
  private async releaseLeasePath(leasePath: string): Promise<void> {
    const needsIt = (one: { readonly leasePath?: string | undefined }) =>
      one.leasePath === leasePath;
    try {
      await this.trackLeaseWork(leasePath, async () => {
        if ([...this.leaseUses, ...this.records.values()].some(needsIt)) return;
        if (!this.heldLeasePaths.delete(leasePath)) return;
        await releaseLeaseFile(leasePath, await this.getLeaseIdentity());
      });
    } catch (error) {
      console.warn(`[pi-sdk-driver] failed to release session lease ${leasePath}:`, error);
    }
  }

  /** Run the heartbeat only while this process holds at least one lease. */
  private syncLeaseHeartbeat(): void {
    const holdsLease = [...this.records.values()].some((record) => record.leasePath);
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
    for (const record of this.records.values()) {
      const leasePath = record.leasePath;
      if (!leasePath) {
        continue;
      }
      try {
        const result = await refreshLeaseFile(leasePath, await this.getLeaseIdentity(), Date.now());
        if (result === "lost" && record.leasePath === leasePath && !this.isLeaseDeleted(record)) {
          // Only possible if this process stopped refreshing for a whole TTL
          // (e.g. it was suspended) and another writer took the file over.
          // Stop writing it: close the runtime so a later open has to claim
          // the lease again and reports who holds it.
          console.warn(
            `[pi-sdk-driver] lost session lease for ${sessionKey(record.ref)} to another writer; closing it.`,
          );
          record.leasePath = undefined;
          this.heldLeasePaths.delete(leasePath);
          this.leaveToOther(record);
          await this.closeSession(record.ref);
        } else this.keepOrTell(record);
      } catch (error) {
        console.warn(
          `[pi-sdk-driver] failed to refresh session lease for ${sessionKey(record.ref)}:`,
          error,
        );
      }
    }
    this.syncLeaseHeartbeat();
  }

  /**
   * For a thread that is closed because its lease is lost: its files belong to somebody else, so nothing
   * of it is saved from now on, also not how its run ends. The person is told what is lost with that.
   */
  private leaveToOther(record: ManagedSessionRecord): void {
    const { session, leavingMessages, queuedMessages, keptMessages } = record;
    const manager = session?.sessionManager ?? record.endingManager;
    const kept = new Set([...keptMessages.leaving, ...keptMessages.waiting]);
    // One that is just being started is in both.
    const messages = [...new Set([...leavingMessages, ...queuedMessages])].filter(
      (each) => !kept.has(each),
    );
    this.notify(
      record,
      "error",
      takenOver({
        answer: session?.isStreaming === true,
        end: manager !== undefined && hasUnsavedEntries(manager),
        messages: messages.map(({ text }) => text),
      }),
    );
    record.leavingMessages = [];
    record.queuedMessages = [];
    record.keptMessages = { leaving: [], waiting: [] };
    if (manager) giveUpSaving(manager);
  }

  /** Its folder was deleted with everything in it. The lease comes back with the thread's file. */
  private isLeaseDeleted(record: ManagedSessionRecord): boolean {
    const manager = record.session?.sessionManager;
    const file = manager?.getSessionFile();
    if (!manager || !file) return false;
    return this.sessionHolder(file) === "nobody" && isFileDeleted(manager);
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
    const previousFile = record.sessionFile;

    if (previousKey !== nextKey) {
      const existingTarget = this.records.get(nextKey);
      // The stopped-reply mark belongs to the session being switched to, not the one left.
      const targetStoppedReplyId = (await this.catalogs.sessions.getSession(nextRef))
        ?.stoppedReplyId;
      if (existingTarget && existingTarget !== record) {
        for (const listener of existingTarget.listeners) {
          record.listeners.add(listener);
        }
        existingTarget.unsubscribeAgent?.();
        existingTarget.unsubscribeAgent = undefined;
        this.cancelPendingHostUiRequests(existingTarget);
        await this.disposeRecordRuntime(existingTarget);
      }
      this.records.delete(previousKey);
      record.ref = nextRef;
      record.stoppedReplyId = targetStoppedReplyId;
      // What waits was written for the thread that was left, so it is not sent here by itself.
      record.queuedStartFailed = true;
      this.records.set(nextKey, record);
    }

    const { sessionManager } = session;
    const left = record.session?.sessionManager;
    // Its lease is given back after this.
    if (left && left !== sessionManager) stopSaving(left);
    // One that comes up only now has no lease any more, or will have none.
    if (this.leasesClosed) stopSaving(sessionManager);
    record.session = session;
    // The old session's agent_settled will not reach this record any more.
    record.runAwaitingSettle = session.isStreaming;
    record.stopBeforeSettle = false;
    record.sessionFile = session.sessionFile ?? session.sessionManager.getSessionFile();
    if (previousKey !== nextKey) this.restoreMessages(record, previousFile);
    record.unsubscribeAgent?.();
    record.unsubscribeAgent = session.subscribe((event) => {
      this.handleAgentEvent(record, event);
    });
    record.bindingExtensions = true;
    try {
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
  private async bindSessionRuntimeOrDispose(record: ManagedSessionRecord): Promise<void> {
    try {
      await this.bindSessionRuntime(record);
    } catch (error) {
      await this.disposeRecordRuntime(record);
      throw error;
    }
  }

  private async bindSessionRuntime(record: ManagedSessionRecord): Promise<void> {
    const runtime = this.requireRuntime(record);
    runtime.setRebindSession(async (session) => {
      this.clearExtensionUiState(record);
      this.cancelPendingHostUiRequests(record);
      await this.rebindRuntimeSession(record, session);
      // A rebind (fork/newSession/switch) can point at a different JSONL, so
      // move the lease to the new file.
      await this.acquireSessionLease(record);
    });
    await this.rebindRuntimeSession(record, runtime.session);
    // It can have been closed since, and has given its lease back.
    if (record.runtime === runtime) await this.acquireSessionLease(record);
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
        // The copy is made from the file.
        saveUnsavedEntries(this.requireSession(record).sessionManager);
        const result = await this.requireRuntime(record).fork(entryId, options);
        await this.syncRecordAfterSessionMutation(record, { emitUpdate: true });
        return { cancelled: result.cancelled };
      },
      navigateTree: async (targetId, options) => {
        const result = await moveTo(this.requireSession(record), targetId, options);
        await this.syncRecordAfterSessionMutation(record, { emitUpdate: true });
        return { cancelled: result.cancelled };
      },
      switchSession: async (sessionPath, options) => {
        // switchSession adopts an arbitrary existing JSONL. Claim it before the
        // runtime opens it, mirroring the reopen path, so this seam can't fork
        // a session another process holds. The rebind then moves our lease.
        // It can be open here as well, and then that one and this share the lease until one is left.
        const file = resolve(sessionPath);
        const { cancelled } = await this.withLease(file, async () => {
          await prepareHeldFile(file, await this.getLeaseIdentity());
          return this.requireRuntime(record).switchSession(file, options);
        });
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
      if (opts?.signal?.aborted) {
        return Promise.resolve(defaultValue);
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
            this.emitHostUiRequest(record, { kind: "dismiss", requestId, timedOut: true });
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
      confirm: async (title, message, opts?: ConfirmDialogOptions) => {
        const step: unknown = opts?.step;
        // Without it the question would not say what a yes lets run.
        if (step !== undefined && typeof step !== "string")
          throw new TypeError("The step of a question has to be text.");
        return createDialogPromise(
          opts,
          false,
          (requestId) => ({
            kind: "confirm",
            requestId,
            title,
            message,
            ...(step === undefined ? {} : { step }),
            ...(opts?.timeout ? { timeoutMs: opts.timeout } : {}),
          }),
          (response) =>
            "cancelled" in response && response.cancelled
              ? false
              : "confirmed" in response
                ? response.confirmed
                : false,
        );
      },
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
    for (const { type, message } of runtime.diagnostics) this.notify(record, type, message);
  }

  /** Tells the person, or the first one who listens. */
  private notify(
    record: ManagedSessionRecord,
    level: "info" | "warning" | "error",
    message: string,
  ): void {
    const request: NotifyHostUiRequest = {
      kind: "notify",
      requestId: crypto.randomUUID(),
      level,
      message,
    };
    if (record.listeners.size > 0) this.emitHostUiRequest(record, request);
    else record.undeliveredLoadNotices.push(request);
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

    const { waitingChanges } = record;
    record.eventsWaiting += 1;
    record.eventQueue = chainRecoveringEventQueue(
      record.eventQueue,
      async () => {
        try {
          if (options?.persistSnapshot !== false) {
            await this.tryPersistSnapshot(record);
          }
          for (const event of events) {
            await this.deliver(record, event, waitingChanges);
          }
        } finally {
          record.eventsWaiting -= 1;
        }
      },
      (error) => {
        // Contain the failure so the queue keeps flowing. A rethrow here would
        // leave record.eventQueue rejected and freeze the session forever.
        console.warn(
          `[pi-sdk-driver] event queue work failed for ${sessionKey(record.ref)}:`,
          error,
        );
      },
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

  /** Tells of the row that says where an answer was stopped, if this entry has one. */
  private showStop(record: ManagedSessionRecord, entryId: string): void {
    const manager = record.session?.sessionManager;
    const rowId = stoppedRowIdOf(manager?.getEntry(entryId));
    if (!manager || !rowId) return;
    // The very row that a later start reads, which there is not if a step has said it.
    const row = transcriptFromSession(manager).find(({ id }) => id === rowId);
    if (row?.kind === "custom")
      this.queueDriverEvents(record, this.customMessageItemEvents(record, row), {
        persistSnapshot: false,
      });
  }

  private noteStop(record: ManagedSessionRecord): void {
    try {
      const noted = record.session && noteStop(record.session.sessionManager);
      if (noted) this.showStop(record, noted);
    } catch (error) {
      console.warn(`[pi-sdk-driver] noting the stop of ${sessionKey(record.ref)} failed:`, error);
    }
  }

  private handleAgentEvent(record: ManagedSessionRecord, event: AgentSessionEvent): void {
    if (record.session) followSteps(record.session, event);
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
        if (event.type === "message_end" && event.message.role === "user") {
          // Pi saves it once this returns.
          const own = oursIn(event.message);
          if (own) nameInThread(event.message, own.id);
        }
        if (
          event.type === "message_end" &&
          event.message.role === "toolResult" &&
          record.session?.agent.signal?.aborted
        ) {
          markEndedAfterStop(event.message);
        }
        if (event.type === "message_start" && event.message.role === "user") {
          // The first one of a turn that a message of ours starts is that message. Until pi has that
          // turn, an extension can begin one of its own.
          const queuedMessage =
            (record.startedPrompt && record.startingQueuedMessage) ?? oursIn(event.message);
          const own = queuedMessage ?? record.startingSentMessage;
          record.startingSentMessage = undefined;
          if (own) standsFor(event.message, own);
          if (queuedMessage) {
            record.startingQueuedMessage = undefined;
            record.leavingMessages = [...record.leavingMessages, queuedMessage];
            this.setWaiting(
              record,
              record.queuedMessages.filter((message) => message !== queuedMessage),
            );
            record.updatedAt = timestamp;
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
        if (
          event.type === "message_end" &&
          event.message.role === "toolResult" &&
          record.endedUnstarted.delete(event.message.toolCallId)
        ) {
          const { toolCallId, isError } = event.message;
          return stepFinished(record, toolCallId, isError, event.message);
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
        // Pi puts its own "Operation aborted" here, also over the reason an extension gave for not
        // letting the step run. The extension can only put that into the message, which comes next:
        // no step of the reply runs by then. One that had begun has a duration, and a step of a
        // script has no message.
        if (
          event.isError &&
          event.durationMs === undefined &&
          event.parentToolCallId === undefined &&
          record.session?.agent.signal?.aborted
        ) {
          record.endedUnstarted.set(event.toolCallId, event.result);
          return [sessionUpdatedEvent(record)];
        }
        return stepFinished(record, event.toolCallId, event.isError, event.result);
      case "turn_end":
        // The reply is persisted by turn_end, so pi's context count includes it.
        this.refreshUsage(record);
        // So are the messages before it.
        this.keepOrTell(record);
        return [sessionUpdatedEvent(record)];
      case "compaction_end":
        this.refreshUsage(record);
        return [sessionUpdatedEvent(record)];
      case "auto_retry_start":
        return toDriverEvents(
          {
            type: "runRetrying" as const,
            sessionRef: record.ref,
            timestamp,
            error: describeModelFailure(
              { message: event.errorMessage, code: "ERROR" },
              { provider: record.session?.model?.provider },
            ),
          },
          record,
        );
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
        // Pi sends no more messages of a reply after one that cannot be saved.
        const untold = [...record.endedUnstarted];
        record.endedUnstarted.clear();
        return [
          ...untold.flatMap(([callId, result]) => stepFinished(record, callId, true, result)),
          sessionUpdatedEvent(record),
        ];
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
        const reply =
          record.session && newestReplyEntryId(record.session.sessionManager.getBranch());
        this.markStoppedReply(record, stopped ? reply : undefined);
        if (stopped && outcome?.status !== "failed") this.noteStop(record);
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
                ...(outcome.error.modelFailure && reply ? { failureId: failureId(reply) } : {}),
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

  /**
   * Tells news from outside the event queue at once. But for the end of a run while its last steps
   * still wait there: that is told after them.
   */
  private async emit(record: ManagedSessionRecord, event: SessionDriverEvent): Promise<void> {
    if ("snapshot" in event && isAheadOfNews(record)) {
      this.queueDriverEvents(record, [event], { persistSnapshot: false });
      await this.deliver(record, { ...event, snapshot: buildSnapshot(asTold(record)) });
    } else {
      await this.deliver(record, event);
    }
  }

  /** News that had to wait can be older than what was told of the waiting messages meanwhile. */
  private async deliver(
    record: ManagedSessionRecord,
    news: SessionDriverEvent,
    waitingChanges = record.waitingChanges,
  ): Promise<void> {
    let event = news;
    if ("snapshot" in event) {
      const { status, runningRunId } = event.snapshot;
      record.told = { status, runningRunId };
      const { queuedMessages: messages, ...snapshot } = event.snapshot;
      const { toldWaiting } = record;
      if (toldWaiting && waitingChanges < toldWaiting.changes) {
        const now = toldWaiting.messages && { queuedMessages: toldWaiting.messages };
        event = { ...event, snapshot: { ...snapshot, ...now } };
      } else {
        record.toldWaiting = { changes: waitingChanges, messages };
      }
    }
    for (const listener of [...record.listeners]) {
      try {
        await listener(event);
      } catch (error) {
        // Isolate listeners: one throwing must not skip the remaining ones or
        // reject the caller (which would poison the event queue).
        console.warn(
          `[pi-sdk-driver] session listener failed for ${sessionKey(record.ref)}:`,
          error,
        );
      }
    }
  }

  /** For news that the person has to see also while nothing can be saved. */
  private async tryPersistSnapshot(record: ManagedSessionRecord): Promise<void> {
    await this.persistSnapshot(record).catch((error: unknown) => {
      console.warn(`[pi-sdk-driver] saving ${sessionKey(record.ref)} failed:`, error);
    });
  }

  private async persistSnapshot(record: ManagedSessionRecord): Promise<void> {
    if (isRemoved(record)) return;
    const snapshot = buildSnapshot(record);
    await this.catalogs.sessions.upsertSession({
      sessionRef: snapshot.ref,
      workspaceId: snapshot.ref.workspaceId,
      title: snapshot.title,
      updatedAt: snapshot.updatedAt,
      status: snapshot.status,
      ...(snapshot.archivedAt !== undefined ? { archivedAt: snapshot.archivedAt } : {}),
      ...(snapshot.preview !== undefined ? { previewSnippet: snapshot.preview } : {}),
      ...(record.sessionFile ? { sessionFilePath: record.sessionFile } : {}),
    });
    if (record.sessionFile && !isRemoved(record)) {
      await this.catalogs.setSessionFile(record.ref, record.sessionFile);
    }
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

  private async touchWorkspace(
    workspaceId: WorkspaceId,
  ): ReturnType<SessionSupervisor["touchWorkspaceNow"]> {
    return this.runWorkspaceMutation(workspaceId, () => this.touchWorkspaceNow(workspaceId));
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

  private async updateArchivedState(
    sessionRef: SessionRef,
    archivedAt: string | undefined,
  ): Promise<void> {
    const key = sessionKey(sessionRef);
    const record = this.records.get(key);
    if (record) {
      if (record.archivedAt === archivedAt) {
        return;
      }
      record.archivedAt = archivedAt;
      await this.persistSnapshot(record);
      await this.emit(record, sessionUpdatedEvent(record));
      return;
    }

    const sessionEntry = await this.catalogs.sessions.getSession(sessionRef);
    if (!sessionEntry) {
      throw new Error(`Session ${key} is not in the catalog.`);
    }
    if (sessionEntry.archivedAt === archivedAt) {
      return;
    }

    // Unarchiving drops only archivedAt; every other field the entry holds stays.
    const nextEntry: SessionCatalogSnapshot["sessions"][number] = { ...sessionEntry };
    if (archivedAt === undefined) delete nextEntry.archivedAt;
    else nextEntry.archivedAt = archivedAt;

    await this.catalogs.sessions.upsertSession(nextEntry);
  }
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

const NOT_SHOWN_ANY_MORE =
  "Nothing was forked, because this chat has changed and that message is no longer part of what it shows. Choose again from the chat as it is now.";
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

function queuedMessageFromInput(
  input: SessionMessageInput,
  timestamp: string,
): SessionQueuedMessage {
  return {
    id: crypto.randomUUID(),
    mode: input.deliverAs ?? "followUp",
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

/** No turn goes on that it could steer, and only a person sends it. */
function leftOverFrom(message: SessionQueuedMessage): SessionQueuedMessage {
  return { ...message, mode: "followUp", leftOver: message.leftOver ?? "notSent" };
}

/** Whether it is sent when its turn comes, without a person saying so once more. */
function maySend({ held, leftOver }: SessionQueuedMessage): boolean {
  return !held && !leftOver;
}

function isSameList<T>(one: readonly T[], other: readonly T[]): boolean {
  return one.length === other.length && one.every((each, index) => each === other[index]);
}

/** It is just being sent, so it is too late to change it. */
function isLeaving(
  record: ManagedSessionRecord,
  session: AgentSession,
  message: SessionQueuedMessage,
): boolean {
  return message === record.startingQueuedMessage || isLeavingPi(session, message);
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

function sessionUpdatedEvent(record: ManagedSessionRecord): SessionDriverEvent {
  return {
    type: "sessionUpdated",
    sessionRef: record.ref,
    timestamp: record.updatedAt,
    snapshot: buildSnapshot(record),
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

function stepFinished(
  record: ManagedSessionRecord,
  callId: string,
  isError: boolean,
  result: unknown,
): SessionDriverEvent[] {
  return toDriverEvents(
    {
      type: "toolFinished",
      sessionRef: record.ref,
      timestamp: nowIso(),
      callId,
      success: !isError,
      // Match the saved tool result. Pi 0.99 results can also carry structuredContent
      // (up to 1 MiB of bash output) that Pi never saves.
      output: persistedToolOutput(result),
    },
    record,
  );
}

/** Its run is over, and the news of its last steps still waits. */
function isAheadOfNews(record: ManagedSessionRecord): boolean {
  return (
    record.status !== "running" && record.eventsWaiting > 0 && record.told?.status === "running"
  );
}

/** The thread as it is for everybody else. Its run goes on until the last steps were told. */
function asTold(record: ManagedSessionRecord): ManagedSessionRecord {
  return isAheadOfNews(record) ? { ...record, ...record.told } : record;
}

/** Whether something is on its way into the thread's file. */
function isBeingContinued(record: ManagedSessionRecord): boolean {
  const manager = record.session?.sessionManager;
  return isRecordBusy(record) || (manager !== undefined && hasUnsavedEntries(manager));
}

/** Asked anew after each wait, for it can have been removed meanwhile. */
function isRemoved(record: ManagedSessionRecord): boolean {
  return record.closed === "removed";
}

/** Busy, about to be, or waiting for an answer. Messages that a person has to send do not count. */
function isAtWork(record: ManagedSessionRecord): boolean {
  return (
    isRecordBusy(record) ||
    record.runAwaitingSettle ||
    record.status === "running" ||
    record.eventsWaiting > 0 ||
    record.queuedStartScheduled ||
    record.sendsSettling > 0 ||
    record.queueStepsPending > 0 ||
    (record.session?.pendingMessageCount ?? 0) > 0 ||
    record.startingQueuedMessage !== undefined ||
    record.pendingHostUiRequests.size > 0
  );
}

/** Its extensions start anew, or will once what it does is over. One that is closed never does. */
function isReloading(record: ManagedSessionRecord): boolean {
  return record.reloadInFlight !== undefined || (record.reloadPending && !record.closed);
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
