import type { ModelFailure } from "./model-failure.js";
import type { SessionUsageSnapshot } from "./usage.js";
import type {
  SessionTranscriptCard,
  SessionTranscriptCustomMessage,
  SessionTranscriptItem,
  SessionTranscriptPin,
} from "./transcript.js";

export type WorkspaceId = string;
export type SessionId = string;
export type RunId = string;
export type Timestamp = string;

export interface WorkspaceRef {
  readonly workspaceId: WorkspaceId;
  readonly path: string;
  readonly displayName?: string;
}

export interface SessionRef {
  readonly workspaceId: WorkspaceId;
  readonly sessionId: SessionId;
}

export type SessionStatus = "idle" | "running" | "failed";

export type SessionMessageDeliveryMode = "steer" | "followUp";

export interface SessionQueuedMessage {
  readonly id: string;
  readonly mode: SessionMessageDeliveryMode;
  readonly text: string;
  readonly attachments?: readonly SessionAttachment[];
  readonly createdAt: Timestamp;
  readonly updatedAt: Timestamp;
  /** A person is changing it. It keeps its place, and is not sent before they are done. */
  readonly held?: true;
  /**
   * The run was stopped or the app closed before it was sent, so it waits for a person to send it.
   * "unsure" when it was on its way as the app closed, and nothing tells whether the model got it.
   */
  readonly leftOver?: "notSent" | "unsure";
}

/**
 * How the newest assistant reply ended, from pi's stop reason: "completed" for a normal
 * stop, "stopped" when the run was aborted (including a user stop), "failed" for an
 * error, "incomplete" when it was cut off by length or ended on a tool call.
 */
export type SessionRunOutcome = "completed" | "stopped" | "failed" | "incomplete";

export interface SessionSnapshot {
  readonly ref: SessionRef;
  readonly workspace: WorkspaceRef;
  readonly title: string;
  readonly status: SessionStatus;
  readonly updatedAt: Timestamp;
  readonly archivedAt?: Timestamp;
  readonly preview?: string;
  readonly config?: SessionConfig;
  readonly runningRunId?: RunId;
  readonly queuedMessages?: readonly SessionQueuedMessage[];
  readonly usage?: SessionUsageSnapshot;
  /** Absent until the session has an assistant reply. */
  readonly lastRunOutcome?: SessionRunOutcome;
}

export interface SessionImageAttachment {
  readonly kind: "image";
  readonly mimeType: string;
  readonly data: string;
  readonly name?: string;
}

export interface SessionFileAttachment {
  readonly kind: "file";
  readonly name: string;
  readonly mimeType: string;
  readonly fsPath: string;
  readonly sizeBytes?: number;
}

export type SessionAttachment = SessionImageAttachment | SessionFileAttachment;

export interface SessionConfig {
  readonly provider?: string;
  readonly modelId?: string;
  readonly thinkingLevel?: string;
}

export type SessionTreeNodeKind =
  | "message"
  | "thinking_level_change"
  | "model_change"
  | "usage"
  | "context_edit"
  | "compaction"
  | "branch_summary"
  | "custom"
  | "custom_message"
  | "label"
  | "session_info";

export interface SessionTreeNodeSnapshot {
  readonly id: string;
  readonly parentId: string | null;
  readonly kind: SessionTreeNodeKind;
  readonly timestamp: Timestamp;
  readonly label?: string;
  readonly role?: string;
  readonly customType?: string;
  readonly title: string;
  readonly preview?: string;
}

/**
 * The session tree as a flat list, in depth-first order: every parent comes before its
 * children, and siblings run oldest first. A node whose parentId is null, its own id, or not
 * in the list is a root. It is flat on purpose: Electron's contextBridge refuses values nested more than
 * 1000 levels deep, and a nested tree gains a level per entry on its longest path.
 */
export interface SessionTreeSnapshot {
  readonly nodes: readonly SessionTreeNodeSnapshot[];
  readonly leafId: string | null;
}

export interface NavigateSessionTreeOptions {
  readonly summarize?: boolean;
  readonly customInstructions?: string;
}

export interface NavigateSessionTreeResult {
  readonly cancelled: boolean;
  readonly aborted?: boolean;
  readonly editorText?: string;
  readonly summaryCreated?: boolean;
}

export interface SessionModelSelection {
  readonly provider: string;
  readonly modelId: string;
}

export interface SessionMessageInput {
  readonly text: string;
  readonly attachments?: readonly SessionAttachment[];
  readonly deliverAs?: SessionMessageDeliveryMode;
  /**
   * Refuse the message unless it runs a command an extension registered. Set for commands
   * that come from an extension's button, so a button can never start a model turn.
   */
  readonly extensionCommandOnly?: boolean;
  /**
   * Keeps the message until its thread has it: when the app is killed before, it is among those that
   * wait. Called once it is kept, before pi gets it, and not sent if this throws. When it was not
   * sent, it stays kept until `forget` is called, which is for when it is somewhere else again.
   */
  readonly onKept?: (forget: () => void) => void | Promise<void>;
  /**
   * The failure that this message got instead of an answer, by its ID in the transcript. The message
   * takes its own place, so the model gets it once. It is refused if the thread no longer ends with
   * that failure. When it could not be sent, the thread is as it was before.
   */
  readonly again?: string;
}

export interface CreateSessionOptions {
  readonly title?: string;
  readonly initialModel?: SessionModelSelection;
  readonly initialThinkingLevel?: string;
  /** Values for flags the session's extensions registered, applied when pi loads them. */
  readonly extensionFlagValues?: ExtensionFlagValues;
}

/** Extension flag values by flag name, as `pi --name` (boolean) or `pi --name value` (string). */
export type ExtensionFlagValues = Readonly<Record<string, boolean | string>>;

export type ForkPosition = "before" | "at" | "after";

export interface ForkSessionOptions {
  /** Target workspace for the forked session (the source workspace, or a new worktree). */
  readonly targetWorkspace: WorkspaceRef;
  /** ID of the rendered source message selected as the fork point, when it maps to a session entry. */
  readonly sourceMessageId?: string;
  /** 0-based index of the rendered source message selected as the fork point. */
  readonly sourceMessageIndex?: number;
  /** 0-based rendered user-message index kept as a fallback for older callers. */
  readonly userMessageIndex?: number;
  /**
   * "before" (default) forks before the selected user message so it can be edited and
   * re-sent; "at" keeps the selected user message in the forked history.
   */
  readonly position?: ForkPosition;
  /** Optional title for the forked session. Defaults to the source session title. */
  readonly title?: string;
  /** Flag values for the fork's pi session, normally the ones the source started with. */
  readonly extensionFlagValues?: ExtensionFlagValues;
}

export interface ForkSessionResult {
  readonly snapshot: SessionSnapshot;
  /** When forking "before", the text of the selected user message for composer prefill. */
  readonly selectedText?: string;
}

export interface SessionEventBase {
  readonly type: string;
  readonly sessionRef: SessionRef;
  readonly timestamp: Timestamp;
  readonly runId?: RunId;
}

export interface SessionOpenedEvent extends SessionEventBase {
  readonly type: "sessionOpened";
  readonly snapshot: SessionSnapshot;
}

export interface SessionUpdatedEvent extends SessionEventBase {
  readonly type: "sessionUpdated";
  readonly snapshot: SessionSnapshot;
}

export interface AssistantDeltaEvent extends SessionEventBase {
  readonly type: "assistantDelta";
  readonly text: string;
}

/** Finalizes one assistant message while the containing run may continue. */
export interface AssistantMessageEndedEvent extends SessionEventBase {
  readonly type: "assistantMessageEnded";
}

/** Identifies the immediately preceding ended assistant message after Pi persists it. */
export interface AssistantMessagePersistedEvent extends SessionEventBase {
  readonly type: "assistantMessagePersisted";
  readonly sourceMessageId: string;
}

/**
 * A persisted transcript item that arrives outside the assistant stream: an extension's custom
 * message, card or pin. `item.id` matches the item a later reload projects.
 */
export interface TranscriptItemAppendedEvent extends SessionEventBase {
  readonly type: "transcriptItemAppended";
  readonly item: SessionTranscriptCustomMessage | SessionTranscriptCard | SessionTranscriptPin;
}

/** Another program went on with the thread. This is all of it now, and its model knows it. */
export interface TranscriptReplacedEvent extends SessionEventBase {
  readonly type: "transcriptReplaced";
  readonly transcript: readonly SessionTranscriptItem[];
}

export interface QueuedMessageStartedEvent extends SessionEventBase {
  readonly type: "queuedMessageStarted";
  readonly message: SessionQueuedMessage;
}

/**
 * It is not sent, whatever its row says: it could not be after it started, or a Stop came first. It
 * waits in the queue.
 */
export interface QueuedMessageReturnedEvent extends SessionEventBase {
  readonly type: "queuedMessageReturned";
  readonly message: SessionQueuedMessage;
}

export interface ToolStartedEvent extends SessionEventBase {
  readonly type: "toolStarted";
  readonly toolName: string;
  readonly callId: string;
  /** The call whose tool made this one, as a codemode script does. */
  readonly parentCallId?: string;
  readonly input?: unknown;
}

export interface ToolUpdatedEvent extends SessionEventBase {
  readonly type: "toolUpdated";
  readonly callId: string;
  readonly text?: string;
  readonly progress?: number;
}

export interface ToolFinishedEvent extends SessionEventBase {
  readonly type: "toolFinished";
  readonly callId: string;
  readonly success: boolean;
  readonly output?: unknown;
}

export interface RunCompletedEvent extends SessionEventBase {
  readonly type: "runCompleted";
  readonly snapshot: SessionSnapshot;
}

export interface SessionErrorInfo {
  readonly message: string;
  readonly code?: string;
  readonly details?: unknown;
  readonly refusedModel?: { readonly providerId: string; readonly modelId: string };
  /** Only for an error of the model or the way to it, and not of this app. */
  readonly modelFailure?: ModelFailure;
}

export interface ExtensionCompatibilityIssue {
  readonly capability: string;
  readonly classification: "terminal-only";
  readonly message: string;
  readonly extensionPath?: string;
  readonly eventName?: string;
}

export interface RunFailedEvent extends SessionEventBase {
  readonly type: "runFailed";
  readonly error: SessionErrorInfo;
  /** The failure's ID in the transcript, if it is one of the model. */
  readonly failureId?: string;
}

/** The model gave no answer, and pi asks it again in a moment. */
export interface RunRetryingEvent extends SessionEventBase {
  readonly type: "runRetrying";
  readonly error: SessionErrorInfo;
}

export type HostUiResponse =
  | {
      readonly requestId: string;
      readonly value: string;
    }
  | {
      readonly requestId: string;
      readonly confirmed: boolean;
    }
  | {
      readonly requestId: string;
      readonly cancelled: true;
    };

export type HostUiRequest =
  | {
      readonly kind: "confirm";
      readonly requestId: string;
      readonly title: string;
      /** The asker's own words. With a `step`, nothing of that is in here. */
      readonly message: string;
      /** The exact command, text, keys or script that a yes is for, shown in a place of its own. */
      readonly step?: string;
      readonly defaultValue?: boolean;
      readonly timeoutMs?: number;
    }
  | {
      readonly kind: "input";
      readonly requestId: string;
      readonly title: string;
      readonly placeholder?: string;
      readonly initialValue?: string;
      readonly timeoutMs?: number;
    }
  | {
      readonly kind: "select";
      readonly requestId: string;
      readonly title: string;
      readonly options: readonly string[];
      readonly allowMultiple?: boolean;
      readonly timeoutMs?: number;
    }
  | {
      readonly kind: "editor";
      readonly requestId: string;
      readonly title: string;
      readonly initialValue?: string;
    }
  | {
      readonly kind: "notify";
      readonly requestId: string;
      readonly message: string;
      readonly level?: "info" | "warning" | "error";
    }
  | {
      readonly kind: "status";
      readonly requestId: string;
      readonly key: string;
      readonly text?: string;
    }
  | {
      readonly kind: "widget";
      readonly requestId: string;
      readonly key: string;
      readonly lines?: readonly string[];
      readonly placement?: "aboveComposer" | "belowComposer";
    }
  | {
      readonly kind: "title";
      readonly requestId: string;
      readonly title: string;
    }
  | {
      readonly kind: "editorText";
      readonly requestId: string;
      readonly text: string;
    }
  | {
      readonly kind: "reset";
      readonly requestId: string;
    }
  | {
      /** pi closed the dialog with this `requestId` itself, such as a sign-in that finished. */
      readonly kind: "dismiss";
      readonly requestId: string;
      /** Its time was up, so pi went on without an answer. */
      readonly timedOut?: true;
    };

export interface HostUiRequestEvent extends SessionEventBase {
  readonly type: "hostUiRequest";
  readonly request: HostUiRequest;
}

export interface ExtensionCompatibilityIssueEvent extends SessionEventBase {
  readonly type: "extensionCompatibilityIssue";
  readonly issue: ExtensionCompatibilityIssue;
}

export interface SessionClosedEvent extends SessionEventBase {
  readonly type: "sessionClosed";
  readonly reason: "manual" | "ended" | "failed";
}

export type SessionDriverEvent =
  | SessionOpenedEvent
  | SessionUpdatedEvent
  | AssistantDeltaEvent
  | AssistantMessageEndedEvent
  | AssistantMessagePersistedEvent
  | TranscriptItemAppendedEvent
  | TranscriptReplacedEvent
  | QueuedMessageStartedEvent
  | QueuedMessageReturnedEvent
  | ToolStartedEvent
  | ToolUpdatedEvent
  | ToolFinishedEvent
  | RunCompletedEvent
  | RunFailedEvent
  | RunRetryingEvent
  | HostUiRequestEvent
  | ExtensionCompatibilityIssueEvent
  | SessionClosedEvent;

export type SessionEventListener = (event: SessionDriverEvent) => void | Promise<void>;
export type Unsubscribe = () => void;

export interface SessionDriver {
  createSession(workspace: WorkspaceRef, options?: CreateSessionOptions): Promise<SessionSnapshot>;
  validateForkSession(sourceRef: SessionRef, options: ForkSessionOptions): Promise<void>;
  forkSession(sourceRef: SessionRef, options: ForkSessionOptions): Promise<ForkSessionResult>;
  openSession(sessionRef: SessionRef): Promise<SessionSnapshot>;
  archiveSession(sessionRef: SessionRef): Promise<void>;
  unarchiveSession(sessionRef: SessionRef): Promise<void>;
  sendUserMessage(sessionRef: SessionRef, input: SessionMessageInput): Promise<void>;
  /**
   * Holds a waiting message while a person changes it, or lets it wait like the others again.
   * Resolves to the message as it is now, or to nothing if it does not wait any more.
   */
  holdQueuedMessage(
    sessionRef: SessionRef,
    messageId: string,
    held: boolean,
  ): Promise<SessionQueuedMessage | undefined>;
  /**
   * Changes the messages that wait. `change` gets them as they are at that moment, so that two
   * changes at once never undo each other. One that is just being sent is not among them.
   */
  changeQueuedMessages(
    sessionRef: SessionRef,
    change: (waiting: readonly SessionQueuedMessage[]) => readonly SessionQueuedMessage[],
  ): Promise<void>;
  /**
   * Stops what runs in the session, or with `runId` only that run: a Stop can be late, and the next
   * run is not the one it was for. Resolves to false when that run no longer goes on.
   */
  cancelCurrentRun(sessionRef: SessionRef, runId?: RunId): Promise<boolean>;
  setSessionModel(sessionRef: SessionRef, selection: SessionModelSelection): Promise<void>;
  setSessionThinkingLevel(sessionRef: SessionRef, thinkingLevel: string): Promise<void>;
  renameSession(sessionRef: SessionRef, title: string): Promise<void>;
  compactSession(sessionRef: SessionRef, customInstructions?: string): Promise<void>;
  reloadSession(sessionRef: SessionRef): Promise<void>;
  getSessionTree(sessionRef: SessionRef): Promise<SessionTreeSnapshot>;
  navigateSessionTree(
    sessionRef: SessionRef,
    targetId: string,
    options?: NavigateSessionTreeOptions,
  ): Promise<NavigateSessionTreeResult>;
  getSessionCommands(
    sessionRef: SessionRef,
  ): Promise<readonly import("./runtime-types.js").RuntimeCommandRecord[]>;
  /** Whether the question still waited for this answer. One that has ended takes none. */
  respondToHostUiRequest(sessionRef: SessionRef, response: HostUiResponse): Promise<boolean>;
  subscribe(sessionRef: SessionRef, listener: SessionEventListener): Unsubscribe;
  closeSession(sessionRef: SessionRef): Promise<void>;
}

export interface SessionSchemaInfo {
  /**
   * The session file's header version. `undefined` when the file has no
   * readable session header (e.g. missing/corrupt), in which case skew cannot
   * be determined and is assumed absent.
   */
  readonly fileSchemaVersion: number | undefined;
  /** The bundled runtime's schema version. */
  readonly runtimeSchemaVersion: number;
  /** True when the file was written by a newer pi than the bundled runtime. */
  readonly writtenByNewerRuntime: boolean;
}
