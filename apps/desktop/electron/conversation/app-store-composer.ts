import { randomUUID } from "node:crypto";
import { isMessageSent, isModelFailureReason, sessionKey } from "@pi-gui/session-driver";
import type { SessionConfig, SessionQueuedMessage, SessionRef } from "@pi-gui/session-driver";
import type { PiSdkDriver } from "@pi-gui/pi-sdk-driver";
import type { RuntimeCommandRecord, RuntimeSnapshot } from "@pi-gui/session-driver/runtime-types";
import type {
  ComposerAttachment,
  DesktopAppState,
  ExtensionCommandCompatibilityRecord,
  QueuedComposerMessage,
  SubmitOptions,
  SubmittedState,
  TranscriptMessage,
  WorkspaceSessionTarget,
} from "../../contracts/desktop-state";
import { toSessionRef } from "../application/app-store-utils";
import {
  assertComposerAttachmentsAccepted,
  attachmentsWithRoom,
} from "../../contracts/composer-attachments";
import {
  formatSessionConfigStatus,
  composerSubmitNeedsSenderView,
  hasRuntimeSlashCommand,
  incompleteComposerCommandMessage,
  parseComposerCommand,
  resolveRuntimeSlashCommand,
  withBoxChange,
  withReturnedText,
} from "../../contracts/composer-commands";
import {
  appendQueuedUserMessage,
  appendUserMessage,
  clearActiveAssistantMessage,
} from "./app-store-timeline";
import {
  cloneComposerAttachments,
  makeActivityItem,
  mergeQueuedComposerMessages,
  previewFromTranscript,
  toSessionAttachments,
  toTranscriptAttachments,
} from "../application/app-store-utils";
import type { RefreshStateOptions } from "../application/refresh-state-options";
import type { PendingRuntimeCommandExecution } from "./extension-command-compatibility";
import type {
  MessageOnItsWay,
  QueuedComposerEditState,
  SessionStateMap,
} from "./session-state-map";

type ConversationMutableState = Pick<
  SessionStateMap,
  | "activeAssistantMessageBySession"
  | "composerAttachmentsBySession"
  | "composerDraftsBySession"
  | "loadedTranscriptKeys"
  | "messagesOnTheirWay"
  | "rowsOnTheirWay"
  | "boxChangesBySession"
  | "sessionCommandsBySession"
  | "sessionConfigBySession"
  | "sessionErrorsBySession"
  | "transcriptCache"
>;

type ConversationDriver = Pick<
  PiSdkDriver,
  | "canSendAgain"
  | "cancelCurrentRun"
  | "changeQueuedMessages"
  | "compactSession"
  | "holdQueuedMessage"
  | "reloadSession"
  | "renameSession"
  | "sendUserMessage"
  | "setSessionModel"
  | "setSessionThinkingLevel"
  | "stopSending"
  | "unarchiveSession"
>;

interface ConversationOwnerHost {
  readonly driver: ConversationDriver;
  readonly conversationState: ConversationMutableState;
  runtimeForWorkspace(workspaceId: string): RuntimeSnapshot | undefined;
  initialize(): Promise<void>;
  refreshState(options?: RefreshStateOptions): Promise<DesktopAppState>;
  emit(): DesktopAppState;
  withError(error: unknown): Promise<DesktopAppState>;
  withSessionError(sessionRef: SessionRef, error: unknown): Promise<DesktopAppState>;
  withErrorHandling(fn: () => Promise<DesktopAppState>): Promise<DesktopAppState>;
  sessionFromState(
    sessionRef: SessionRef,
  ):
    | { archivedAt?: string; updatedAt: string; title: string; status: string; preview?: string }
    | undefined;
  describeSession(
    sessionRef: SessionRef,
  ):
    { readonly workspaceName: string; readonly title: string; readonly status: string } | undefined;
  isSelectedSession(sessionRef: SessionRef): boolean;
  hasOtherWindows(): boolean;
  clearConversationError(): void;
  publishComposerAttachments(sessionRef: SessionRef): void;
  applyLocalSessionUpdate(
    sessionRef: SessionRef,
    update: {
      readonly title?: string;
      readonly preview?: string;
      readonly config?: SessionConfig;
    },
  ): void;
  setComposerDraftForSession(
    sessionRef: SessionRef,
    draft: string,
    source: "persist" | "command" | "extension-editor-text" | "queued-message-edit",
  ): void;
  ensureSessionReady(sessionRef: SessionRef): Promise<unknown>;
  refreshSessionCommandsFor(sessionRef: SessionRef): Promise<void>;
  getLearnedRuntimeCommandCompatibility(
    workspaceId: string,
    command: RuntimeCommandRecord,
  ): ExtensionCommandCompatibilityRecord | undefined;
  beginRuntimeCommandExecution(sessionRef: SessionRef, command: RuntimeCommandRecord): void;
  finishRuntimeCommandExecution(
    sessionRef: SessionRef,
    timestamp?: string,
  ): PendingRuntimeCommandExecution | undefined;
  clearExtensionUiForSession(sessionRef: SessionRef): void;
  persistComposerAttachments(
    key: string,
    attachments: readonly ComposerAttachment[],
  ): Promise<void>;
  schedulePersistUiState(): void;
  recordUserMessageRecency(sessionRef: SessionRef): boolean;
  /** A person did something in it, so they have seen what it shows, also without choosing it. */
  personIsIn(sessionRef: SessionRef): void;
  getQueuedComposerMessages(sessionRef: SessionRef): readonly QueuedComposerMessage[];
  setQueuedComposerEditState(
    sessionRef: SessionRef,
    editState: QueuedComposerEditState | undefined,
  ): void;
  getQueuedComposerEditState(sessionRef: SessionRef): QueuedComposerEditState | undefined;
  reloadTranscriptFromDriver(sessionRef: SessionRef): Promise<void>;
  /** Ends once all that a thread has told so far is shown. */
  newsShown(sessionRef: SessionRef): Promise<void>;
  publishSelectedTranscriptFor(sessionRef: SessionRef): void;
  clearPendingAutoTitle(sessionRef: SessionRef): void;
}

interface StartingTurn {
  /** Ends once the app shows that the thread works, or that did not happen. */
  readonly running: Promise<void>;
  began(): void;
}

interface ComposerStore extends ConversationOwnerHost {
  /** Threads that were sent a message, until the app shows that they work on it. */
  readonly starting: Map<string, StartingTurn>;
}

/** Also for a message that does not come from the thread's own page, such as an agent's. */
export interface ThreadSubmitOptions extends SubmitOptions {
  readonly allowCommands?: boolean;
  /**
   * What is in the thread's box is not this message, and stays there also if this is not sent. So
   * does what the app says above the box, until the thread has worked well.
   */
  readonly leaveBox?: boolean;
}

/** Shown for a Stop that did not reach the run that goes on, and only as long as one does. */
export const NOT_STOPPED = "Not stopped. Press Stop again.";

const BEING_SENT = "This message is just being sent, so it cannot be changed any more.";

const ATTACHMENTS_NOT_SAVED =
  "The files and pictures in this box are not saved as they are now. Check that the disk has room. They are saved with the next one you add or take off, or when you quit Mahoraga.";

export interface ConversationOwner {
  updateComposerDraft(
    sessionRef: SessionRef | undefined,
    composerDraft: string,
    seen?: number,
  ): Promise<DesktopAppState>;
  addComposerAttachments(
    sessionRef: SessionRef | undefined,
    attachments: readonly ComposerAttachment[],
  ): Promise<DesktopAppState>;
  removeComposerAttachment(
    sessionRef: SessionRef | undefined,
    attachmentId: string,
  ): Promise<DesktopAppState>;
  editQueuedComposerMessage(
    sessionRef: SessionRef | undefined,
    messageId: string,
  ): Promise<DesktopAppState>;
  cancelQueuedComposerEdit(sessionRef: SessionRef | undefined): Promise<DesktopAppState>;
  removeQueuedComposerMessage(
    sessionRef: SessionRef | undefined,
    messageId: string,
  ): Promise<DesktopAppState>;
  steerQueuedComposerMessage(
    sessionRef: SessionRef | undefined,
    messageId: string,
  ): Promise<DesktopAppState>;
  submitComposer(
    sessionRef: SessionRef | undefined,
    textInput: string,
    options?: SubmitOptions,
  ): Promise<SubmittedState>;
  /** Puts a message that nobody has back into its thread's box. */
  returnToBox(
    sessionRef: SessionRef,
    message: { readonly text: string; readonly attachments: readonly ComposerAttachment[] },
    error: unknown,
  ): Promise<SubmittedState>;
  /** For quitting: what is on its way either reached its thread by now or is in its box again. */
  stopSending(): Promise<void>;
  composerSubmitNeedsSenderView(sessionRef: SessionRef | undefined, textInput: string): boolean;
  /** To be told once the app shows that a thread works. */
  noteRunning(sessionRef: SessionRef): void;
  /**
   * Runs an extension command for a card button. It is not a user message: nothing is added
   * to the thread or taken from the composer, and the driver refuses anything that is not an
   * extension command. Throws on failure so the caller shows one kind of error.
   */
  runExtensionCommand(sessionRef: SessionRef, command: string): Promise<DesktopAppState>;
  submitComposerToSession(
    sessionRef: SessionRef,
    textInput: string,
    attachments: readonly ComposerAttachment[],
    options?: ThreadSubmitOptions,
  ): Promise<SubmittedState>;
  setSessionModel(
    target: WorkspaceSessionTarget,
    provider: string,
    modelId: string,
  ): Promise<DesktopAppState>;
  resendWithModel(
    target: WorkspaceSessionTarget,
    provider: string,
    modelId: string,
    failureId: string,
  ): Promise<DesktopAppState>;
  setSessionThinkingLevel(sessionRef: SessionRef, thinkingLevel: string): Promise<DesktopAppState>;
  /** `whenLate` is shown in the thread if another run goes on there than the one to stop. */
  cancelCurrentRun(
    sessionRef: SessionRef | undefined,
    runId?: string,
    whenLate?: string,
  ): Promise<DesktopAppState>;
  sendMessageToSession(
    sessionRef: SessionRef,
    text: string,
    attachments: readonly ComposerAttachment[],
  ): Promise<void>;
  deliverBackgroundInstruction(
    sessionRef: SessionRef,
    text: string,
    options?: { readonly rollbackOnError?: boolean },
  ): Promise<string | undefined>;
}

export function createConversationOwner(host: ConversationOwnerHost): ConversationOwner {
  const store: ComposerStore = { ...host, starting: new Map() };
  return {
    updateComposerDraft: (sessionRef, draft, seen) =>
      updateComposerDraft(store, sessionRef, draft, seen),
    addComposerAttachments: (sessionRef, attachments) =>
      addComposerAttachments(store, sessionRef, attachments),
    removeComposerAttachment: (sessionRef, attachmentId) =>
      removeComposerAttachment(store, sessionRef, attachmentId),
    editQueuedComposerMessage: (sessionRef, messageId) =>
      editQueuedComposerMessage(store, sessionRef, messageId),
    cancelQueuedComposerEdit: (sessionRef) => cancelQueuedComposerEdit(store, sessionRef),
    removeQueuedComposerMessage: (sessionRef, messageId) =>
      removeQueuedComposerMessage(store, sessionRef, messageId),
    steerQueuedComposerMessage: (sessionRef, messageId) =>
      steerQueuedComposerMessage(store, sessionRef, messageId),
    submitComposer: (sessionRef, text, options) => submitComposer(store, sessionRef, text, options),
    returnToBox: (sessionRef, { text, attachments }, error) =>
      returnToBox(store, sessionRef, text, attachments, error),
    stopSending: () => stopSending(store),
    noteRunning: (sessionRef) => store.starting.get(sessionKey(sessionRef))?.began(),
    runExtensionCommand: (sessionRef, command) => runExtensionCommand(store, sessionRef, command),
    composerSubmitNeedsSenderView: (sessionRef, text) =>
      sessionRef
        ? composerSubmitNeedsSenderView(
            text,
            store.runtimeForWorkspace(sessionRef.workspaceId),
            store.conversationState.sessionCommandsBySession.get(sessionKey(sessionRef)),
          )
        : text.trimStart().startsWith("/"),
    submitComposerToSession: (sessionRef, text, attachments, options) =>
      submitComposerToSession(store, sessionRef, text, attachments, options),
    setSessionModel: (target, provider, modelId) =>
      setSessionModel(store, target, provider, modelId),
    resendWithModel: (target, provider, modelId, failureId) =>
      resendWithModel(store, target, provider, modelId, failureId),
    setSessionThinkingLevel: (sessionRef, thinkingLevel) =>
      setSessionThinkingLevel(store, sessionRef, thinkingLevel),
    cancelCurrentRun: (sessionRef, runId, whenLate) =>
      cancelCurrentRun(store, sessionRef, runId, whenLate),
    sendMessageToSession: (sessionRef, text, attachments) =>
      sendMessageToSession(store, sessionRef, text, attachments),
    deliverBackgroundInstruction: (sessionRef, text, options) =>
      deliverBackgroundInstruction(store, sessionRef, text, options),
  };
}

/* ── Public methods ─────────────────────────────────────── */

async function updateComposerDraft(
  store: ComposerStore,
  sessionRef: SessionRef | undefined,
  composerDraft: string,
  seen = Infinity,
): Promise<DesktopAppState> {
  await store.initialize();
  if (!sessionRef || !store.sessionFromState(sessionRef)) {
    return store.emit();
  }
  // The page wrote this before it knew of these.
  const draft = (store.conversationState.boxChangesBySession.get(sessionKey(sessionRef)) ?? [])
    .filter(({ nonce }) => nonce > seen)
    .reduce(withBoxChange, composerDraft);
  store.setComposerDraftForSession(sessionRef, draft, "persist");
  // The window can be at another thread by now, whose message stays.
  takeMessageAway(store, sessionRef);
  showMessageTaken(store, sessionRef);
  store.schedulePersistUiState();
  return store.emit();
}

async function addComposerAttachments(
  store: ComposerStore,
  sessionRef: SessionRef | undefined,
  attachments: readonly ComposerAttachment[],
): Promise<DesktopAppState> {
  await store.initialize();
  if (!sessionRef || !store.sessionFromState(sessionRef) || attachments.length === 0) {
    return store.emit();
  }

  const key = sessionKey(sessionRef);
  const existing = store.conversationState.composerAttachmentsBySession.get(key) ?? [];
  const accepted = assertComposerAttachmentsAccepted(existing, attachments);
  const next = [...existing, ...accepted];
  store.conversationState.composerAttachmentsBySession.set(key, next);
  return saveChangedAttachments(store, sessionRef, next);
}

async function removeComposerAttachment(
  store: ComposerStore,
  sessionRef: SessionRef | undefined,
  attachmentId: string,
): Promise<DesktopAppState> {
  await store.initialize();
  if (!sessionRef || !store.sessionFromState(sessionRef)) {
    return store.emit();
  }

  const key = sessionKey(sessionRef);
  const existing = store.conversationState.composerAttachmentsBySession.get(key) ?? [];
  const next = existing.filter((attachment) => attachment.id !== attachmentId);
  store.conversationState.composerAttachmentsBySession.set(key, next);
  return saveChangedAttachments(store, sessionRef, next);
}

/** The box shows the change, and it is sent like this, also when it cannot be saved. */
async function saveChangedAttachments(
  store: ComposerStore,
  sessionRef: SessionRef,
  attachments: readonly ComposerAttachment[],
): Promise<DesktopAppState> {
  takeMessageAway(store, sessionRef);
  showMessageTaken(store, sessionRef);
  store.publishComposerAttachments(sessionRef);
  try {
    await store.persistComposerAttachments(sessionKey(sessionRef), attachments);
  } catch (error) {
    console.error("[composer] saving the attachments in the box failed", error);
    return store.withSessionError(sessionRef, ATTACHMENTS_NOT_SAVED);
  }
  return store.emit();
}

/** Shows this in the box instead of what is there. What the app said before is taken away by then. */
async function showInBox(
  store: ComposerStore,
  sessionRef: SessionRef,
  draft: string,
  attachments: readonly ComposerAttachment[],
): Promise<DesktopAppState> {
  const key = sessionKey(sessionRef);
  store.setComposerDraftForSession(sessionRef, draft, "queued-message-edit");
  store.conversationState.composerAttachmentsBySession.set(
    key,
    cloneComposerAttachments(attachments),
  );
  showMessageTaken(store, sessionRef);
  // Before it is saved, which can fail: Enter sends what the page shows.
  store.emit();
  store.schedulePersistUiState();
  await saveWhenPossible(store, key);
  return store.emit();
}

/**
 * A waiting message that is changed is held until then, so that it is never sent as it was. The box
 * has it, and what was in the box is kept with the edit and comes back when that ends.
 */
async function editQueuedComposerMessage(
  store: ComposerStore,
  sessionRef: SessionRef | undefined,
  messageId: string,
): Promise<DesktopAppState> {
  await store.initialize();
  // One at a time: a second one would take the first for what was in the box before.
  if (
    !sessionRef ||
    !store.sessionFromState(sessionRef) ||
    store.getQueuedComposerEditState(sessionRef)
  ) {
    return store.emit();
  }

  const putBack = takeMessageAway(store, sessionRef);
  // As the driver has it: a change that was just made may not have been told here yet.
  const held = await store.driver
    .holdQueuedMessage(sessionRef, messageId, true)
    .catch((error: unknown) => {
      putBack();
      store.emit();
      throw error;
    });
  const [message] = mergeQueuedComposerMessages(
    store.getQueuedComposerMessages(sessionRef),
    held && [held],
  );
  if (!message) {
    return store.withSessionError(sessionRef, BEING_SENT);
  }
  if (store.getQueuedComposerEditState(sessionRef)) {
    // The change before this one was not taken, and goes on.
    putBack();
    await store.driver.holdQueuedMessage(sessionRef, messageId, false);
    return store.emit();
  }

  const key = sessionKey(sessionRef);
  store.setQueuedComposerEditState(sessionRef, {
    messageId,
    restoreDraft: store.conversationState.composerDraftsBySession.get(key) ?? "",
    restoreAttachments: cloneComposerAttachments(
      store.conversationState.composerAttachmentsBySession.get(key) ?? [],
    ),
  });
  return showInBox(store, sessionRef, message.text, message.attachments);
}

async function cancelQueuedComposerEdit(
  store: ComposerStore,
  sessionRef: SessionRef | undefined,
): Promise<DesktopAppState> {
  await store.initialize();
  if (!sessionRef || !store.sessionFromState(sessionRef)) {
    return store.emit();
  }

  const editState = store.getQueuedComposerEditState(sessionRef);
  if (!editState) {
    return store.emit();
  }

  store.setQueuedComposerEditState(sessionRef, undefined);
  takeMessageAway(store, sessionRef);
  await showInBox(store, sessionRef, editState.restoreDraft, editState.restoreAttachments);
  await store.driver.holdQueuedMessage(sessionRef, editState.messageId, false);
  return store.emit();
}

async function removeQueuedComposerMessage(
  store: ComposerStore,
  sessionRef: SessionRef | undefined,
  messageId: string,
): Promise<DesktopAppState> {
  await store.initialize();
  if (!sessionRef || !store.sessionFromState(sessionRef)) {
    return store.emit();
  }

  const putBack = takeMessageAway(store, sessionRef);
  const editState = store.getQueuedComposerEditState(sessionRef);
  if (editState?.messageId === messageId) {
    store.setQueuedComposerEditState(sessionRef, undefined);
    await showInBox(store, sessionRef, editState.restoreDraft, editState.restoreAttachments);
  }
  let removed = false;
  try {
    await store.driver.changeQueuedMessages(sessionRef, (waiting) => {
      removed = waiting.some((message) => message.id === messageId);
      return waiting.filter((message) => message.id !== messageId);
    });
  } catch (error) {
    putBack();
    store.emit();
    throw error;
  }
  if (!removed) {
    return store.withSessionError(sessionRef, BEING_SENT);
  }
  return store.refreshState({ markSelectedSessionViewed: false });
}

async function steerQueuedComposerMessage(
  store: ComposerStore,
  sessionRef: SessionRef | undefined,
  messageId: string,
): Promise<DesktopAppState> {
  await store.initialize();
  if (
    !sessionRef ||
    !store.sessionFromState(sessionRef) ||
    // The box has that one, and Enter with Command sends it so.
    store.getQueuedComposerEditState(sessionRef)?.messageId === messageId
  ) {
    return store.emit();
  }

  let changed: SessionQueuedMessage | undefined;
  takeMessageAway(store, sessionRef);
  try {
    await store.driver.changeQueuedMessages(sessionRef, (waiting) =>
      waiting.map((message) => {
        if (message.id !== messageId) return message;
        const { leftOver, ...free } = message;
        // One that only a person sends is sent now, or waits like the others while a turn goes on.
        changed = {
          ...free,
          mode: leftOver ? "followUp" : "steer",
          updatedAt: new Date().toISOString(),
        };
        return changed;
      }),
    );
    if (!changed) throw new Error(BEING_SENT);
    if (changed.mode === "steer") {
      appendQueuedUserMessage(store.conversationState.transcriptCache, sessionRef, changed);
      store.publishSelectedTranscriptFor(sessionRef);
    } else store.recordUserMessageRecency(sessionRef);
    return await store.refreshState({ markSelectedSessionViewed: false });
  } catch (error) {
    return store.withSessionError(sessionRef, error);
  }
}

async function submitComposer(
  store: ComposerStore,
  sessionRef: SessionRef | undefined,
  textInput: string,
  options: SubmitOptions = {},
): Promise<SubmittedState> {
  await store.initialize();
  const text = textInput.trim();
  const attachments = sessionRef ? attachmentsToSend(store, sessionRef) : [];
  if (!text && attachments.length === 0) {
    return store.emit();
  }
  if (!sessionRef || !store.sessionFromState(sessionRef)) {
    return {
      ...(await store.withError("Create or select a session before sending a message.")),
      notSent: true,
    };
  }

  return submitComposerToSession(store, sessionRef, textInput, attachments, options);
}

/** What is in the box, but for what goes with a message that is on its way from there already. */
function attachmentsToSend(
  store: ComposerStore,
  sessionRef: SessionRef,
): readonly ComposerAttachment[] {
  const { composerAttachmentsBySession: boxes, messagesOnTheirWay } = store.conversationState;
  const key = sessionKey(sessionRef);
  const leaving = [...messagesOnTheirWay]
    .filter((message) => sessionKey(message.sessionRef) === key)
    .flatMap((message) => message.attachments);
  return attachmentsWithRoom(
    (boxes.get(key) ?? []).filter(({ id }) => !leaving.some((each) => each.id === id)),
  ).inBox;
}

/** Takes what is sent out of the box. What was added since or waits for room stays there. */
function takeAttachments(
  store: ComposerStore,
  key: string,
  sent: readonly ComposerAttachment[],
): void {
  const { composerAttachmentsBySession: boxes } = store.conversationState;
  const left = (boxes.get(key) ?? []).filter(({ id }) => !sent.some((each) => each.id === id));
  boxes.set(key, left);
}

/** Saves what is in the box when this is called, which can be more than when a send began. */
function saveAttachments(store: ComposerStore, key: string): Promise<void> {
  return store.persistComposerAttachments(
    key,
    store.conversationState.composerAttachmentsBySession.get(key) ?? [],
  );
}

async function saveWhenPossible(store: ComposerStore, key: string): Promise<void> {
  await saveAttachments(store, key).catch((failure: unknown) => {
    console.error("[composer] saving the attachments in the box failed", failure);
  });
}

/** From here on it is saved as a part of its box, until it is kept beside its thread. */
function setOnItsWay(store: ComposerStore, message: MessageOnItsWay): void {
  store.conversationState.messagesOnTheirWay.add(message);
  store.schedulePersistUiState();
}

let newestBoxChange = 0;

/** Takes the draft, which is sent, out of the box, also in a page that shows it and did not send it. */
function takeDraft(store: ComposerStore, key: string): void {
  const { boxChangesBySession: changes, composerDraftsBySession: drafts } = store.conversationState;
  const text = drafts.get(key);
  drafts.delete(key);
  // Every state carries this text, which can be long, so only where another page could show it.
  const isShownElsewhere = text && store.hasOtherWindows();
  changes.set(key, isShownElsewhere ? [{ text, taken: true, nonce: ++newestBoxChange }] : []);
}

/**
 * Puts back what the box had, in front of what came there since. While the box has another waiting
 * message to be changed, it is kept for after that instead.
 */
function putInFront(
  store: ComposerStore,
  sessionRef: SessionRef,
  text: string,
  attachments: readonly ComposerAttachment[],
  editing?: string,
): void {
  const key = sessionKey(sessionRef);
  const {
    composerAttachmentsBySession: boxes,
    composerDraftsBySession: drafts,
    boxChangesBySession: changes,
  } = store.conversationState;
  const inFrontOf = (others: readonly ComposerAttachment[]) => [
    ...cloneComposerAttachments(attachments),
    ...others.filter(({ id }) => !attachments.some((each) => each.id === id)),
  ];
  const editState = store.getQueuedComposerEditState(sessionRef);
  if (editState && editState.messageId !== editing) {
    store.setQueuedComposerEditState(sessionRef, {
      ...editState,
      restoreDraft: withReturnedText(text, editState.restoreDraft),
      restoreAttachments: inFrontOf(editState.restoreAttachments),
    });
    return;
  }
  if (attachments.length > 0) boxes.set(key, inFrontOf(boxes.get(key) ?? []));
  if (!text) return;
  drafts.set(key, withReturnedText(text, drafts.get(key) ?? ""));
  changes.set(key, [...(changes.get(key) ?? []), { text, nonce: ++newestBoxChange }]);
}

/** Puts a message that nobody has back into its thread's box, to be changed on if it waited. */
async function returnToBox(
  store: ComposerStore,
  sessionRef: SessionRef,
  text: string,
  attachments: readonly ComposerAttachment[],
  error: unknown,
  editing?: string,
): Promise<SubmittedState> {
  putInFront(store, sessionRef, text, attachments, editing);
  if (attachments.length > 0) await saveWhenPossible(store, sessionKey(sessionRef));
  store.schedulePersistUiState();
  return { ...(await store.withSessionError(sessionRef, error)), notSent: true };
}

async function stopSending(store: ComposerStore): Promise<void> {
  const begun = store.driver.stopSending();
  // The newest first, as each goes before what its box has by then.
  const unsent = [...store.conversationState.messagesOnTheirWay]
    .reverse()
    .filter(({ sessionRef }) => !begun.has(sessionKey(sessionRef)));
  for (const message of unsent) {
    // Its send fails now, and must not forget it: its box can fail to be saved.
    store.conversationState.messagesOnTheirWay.delete(message);
    putInFront(store, message.sessionRef, message.text, message.attachments);
  }
  for (const { sessionRef, forget } of unsent) {
    try {
      await saveAttachments(store, sessionKey(sessionRef));
      // Until the box is saved with it, it is kept beside its thread.
      forget?.();
    } catch (error) {
      console.error("[composer] saving a message that was not sent failed", error);
    }
  }
}

async function submitComposerToSession(
  store: ComposerStore,
  sessionRef: SessionRef,
  textInput: string,
  boxAttachments: readonly ComposerAttachment[],
  options: ThreadSubmitOptions = {},
): Promise<SubmittedState> {
  const text = textInput.trim();
  const key = sessionKey(sessionRef);
  const runtime = store.runtimeForWorkspace(sessionRef.workspaceId);
  const sessionCommands =
    store.conversationState.sessionCommandsBySession.get(sessionKey(sessionRef)) ?? [];
  const allowCommands = options.allowCommands ?? true;
  let attachments = boxAttachments;
  const runtimeSlashCommand =
    allowCommands && hasRuntimeSlashCommand(text, runtime, sessionCommands);
  const slashCommand = runtimeSlashCommand
    ? resolveRuntimeSlashCommand(text, runtime, sessionCommands)
    : undefined;

  if (allowCommands && text.startsWith("/") && !runtimeSlashCommand) {
    const handled = await runComposerCommand(store, sessionRef, text);
    if (handled) {
      return handled;
    }
  }

  const putBack = options.leaveBox ? undefined : takeMessageAway(store, sessionRef);
  let isBoxNewer = false;
  if (!runtimeSlashCommand && store.starting.has(key)) {
    const { composerDraftsBySession: drafts, messagesOnTheirWay } = store.conversationState;
    const draftBefore = drafts.get(key);
    const onItsWay: MessageOnItsWay = { sessionRef, text: textInput, attachments };
    if (!options.leaveBox) setOnItsWay(store, onItsWay);
    // Until then it is not known whether this one has to wait for that turn.
    while (store.starting.has(key)) await store.starting.get(key)?.running;
    // Quitting has put it back into the box by now.
    if (!options.leaveBox && !messagesOnTheirWay.delete(onItsWay)) {
      putBack?.();
      return { ...store.emit(), notSent: true };
    }
    isBoxNewer = drafts.get(key) !== draftBefore;
  }

  // Only a person changes a waiting message. What an agent sends is a message of its own.
  let editingState = allowCommands ? store.getQueuedComposerEditState(sessionRef) : undefined;
  if (slashCommand?.source !== "extension" && options.editing !== editingState?.messageId) {
    // Sent from a page that did not know yet that a change had ended, or begun.
    if (!editingState) {
      putInFront(store, sessionRef, textInput, []);
      store.schedulePersistUiState();
      putBack?.();
      return { ...store.emit(), notSent: true };
    }
    attachments = editingState.restoreAttachments;
    store.conversationState.composerAttachmentsBySession.set(
      key,
      cloneComposerAttachments(attachments),
    );
    store.setQueuedComposerEditState(sessionRef, undefined);
    store.setComposerDraftForSession(sessionRef, "", "queued-message-edit");
    await store.driver.holdQueuedMessage(sessionRef, editingState.messageId, false);
    editingState = undefined;
  }
  // A changed message goes on waiting, also if it is a skill or a template now.
  const resolvedRuntimeSlashCommand =
    editingState && slashCommand?.source !== "extension" ? undefined : slashCommand;

  const selectedSession = store.sessionFromState(sessionRef);
  const isRunning = selectedSession?.status === "running";
  // From then on a failure is about something else, such as saving, and the message is not returned.
  let sent = false;
  let forget: (() => void) | undefined;
  try {
    if (resolvedRuntimeSlashCommand) {
      const learnedCompatibility = store.getLearnedRuntimeCommandCompatibility(
        sessionRef.workspaceId,
        resolvedRuntimeSlashCommand,
      );
      if (learnedCompatibility?.status === "terminal-only") {
        store.setComposerDraftForSession(sessionRef, textInput, "command");
        return returnToBox(
          store,
          sessionRef,
          textInput,
          [],
          learnedCompatibility.message,
          editingState?.messageId,
        );
      }

      store.beginRuntimeCommandExecution(sessionRef, resolvedRuntimeSlashCommand);
    }

    // A waiting message is changed where it waits, also if the thread is idle because it failed.
    if ((isRunning || editingState) && !resolvedRuntimeSlashCommand) {
      const message = buildQueuedMessage({
        id: editingState?.messageId,
        text,
        attachments,
        mode: options.deliverAs ?? "followUp",
      });
      if (!options.leaveBox) {
        if (!isBoxNewer) takeDraft(store, key);
        takeAttachments(store, key, attachments);
      }
      if (editingState) store.setQueuedComposerEditState(sessionRef, undefined);
      store.recordUserMessageRecency(sessionRef);
      // Hand the message to the driver before any await: the session may settle meanwhile, and
      // the driver must see the queued send before an agent archive can (see archiveSessionIfIdle).
      await store.driver.changeQueuedMessages(sessionRef, (waiting) =>
        withMessage(waiting, message),
      );
      sent = true;
      if (message.mode === "steer") {
        appendQueuedUserMessage(store.conversationState.transcriptCache, sessionRef, message);
        store.publishSelectedTranscriptFor(sessionRef);
      }
      if (editingState) {
        const { restoreDraft, restoreAttachments } = editingState;
        putInFront(store, sessionRef, restoreDraft, restoreAttachments);
        store.schedulePersistUiState();
      }
      if (!options.leaveBox) await saveAttachments(store, key);
      return await store.refreshState({ markSelectedSessionViewed: false });
    }

    if (resolvedRuntimeSlashCommand?.source === "extension") {
      // pi runs an extension command and ignores attachments, so it is not a message: only the
      // typed text is used up.
      store.setComposerDraftForSession(sessionRef, "", "command");
      await sendExtensionCommand(store, sessionRef, text);
    } else {
      const { messagesOnTheirWay } = store.conversationState;
      const onItsWay: MessageOnItsWay | undefined = options.leaveBox
        ? undefined
        : { sessionRef, text: textInput, attachments };
      if (onItsWay) setOnItsWay(store, onItsWay);
      try {
        await sendMessageToSession(store, sessionRef, text, attachments, {
          keepDraft: options.leaveBox,
          isBoxNewer,
          onItsWay,
        });
      } finally {
        if (onItsWay && messagesOnTheirWay.delete(onItsWay)) forget = onItsWay.forget;
      }
    }
    sent = true;
    if (resolvedRuntimeSlashCommand) store.finishRuntimeCommandExecution(sessionRef);
    if (runtimeSlashCommand) {
      await store.refreshSessionCommandsFor(sessionRef);
    }
    return await store.refreshState({ markSelectedSessionViewed: false });
  } catch (error) {
    if (resolvedRuntimeSlashCommand) {
      store.finishRuntimeCommandExecution(sessionRef);
    }
    if (sent || isMessageSent(error)) {
      return store.withSessionError(sessionRef, error);
    }
    if (resolvedRuntimeSlashCommand?.source === "extension") {
      // The command path cleared the shown draft before sending, so hand the text back there too.
      store.setComposerDraftForSession(
        sessionRef,
        withReturnedText(textInput, store.conversationState.composerDraftsBySession.get(key) ?? ""),
        "command",
      );
    }
    if (options.leaveBox) {
      return { ...(await store.withSessionError(sessionRef, error)), notSent: true };
    }
    const nowEditing = store.getQueuedComposerEditState(sessionRef);
    if (editingState && !nowEditing) {
      store.setQueuedComposerEditState(sessionRef, editingState);
    } else if (editingState && nowEditing?.messageId !== editingState.messageId) {
      // Another one is being changed by now. This one waits as it was, and its new text is kept.
      const { messageId, restoreDraft, restoreAttachments } = editingState;
      putInFront(store, sessionRef, restoreDraft, restoreAttachments);
      await store.driver.holdQueuedMessage(sessionRef, messageId, false).catch(() => undefined);
    }
    const editing = editingState?.messageId;
    const state = await returnToBox(store, sessionRef, textInput, attachments, error, editing);
    // Its box has it again, and is saved if there is room.
    forget?.();
    return state;
  }
}

async function runExtensionCommand(
  store: ComposerStore,
  sessionRef: SessionRef,
  commandText: string,
): Promise<DesktopAppState> {
  await store.initialize();
  const text = commandText.trim();
  const command = resolveRuntimeSlashCommand(
    text,
    store.runtimeForWorkspace(sessionRef.workspaceId),
    store.conversationState.sessionCommandsBySession.get(sessionKey(sessionRef)) ?? [],
  );
  // The driver is the check that matters (`extensionCommandOnly`); this only keeps the
  // terminal-only bookkeeping the same as a typed command.
  const tracked = command?.source === "extension" ? command : undefined;
  if (tracked) {
    const compatibility = store.getLearnedRuntimeCommandCompatibility(
      sessionRef.workspaceId,
      tracked,
    );
    if (compatibility?.status === "terminal-only") throw new Error(compatibility.message);
    store.beginRuntimeCommandExecution(sessionRef, tracked);
  }
  // A button is not typed text, so the draft stays too.
  try {
    await sendExtensionCommand(store, sessionRef, text);
  } finally {
    if (tracked) store.finishRuntimeCommandExecution(sessionRef);
  }
  await store.refreshSessionCommandsFor(sessionRef);
  return store.refreshState({ markSelectedSessionViewed: false });
}

/**
 * Run an extension command. Not a message from the user: no bubble, no recency bump, no
 * unarchive, and attachments and a streaming reply stay as they are. pi saves nothing for the
 * command itself, so the live thread matches the reopened one.
 */
async function sendExtensionCommand(
  store: ComposerStore,
  sessionRef: SessionRef,
  text: string,
): Promise<void> {
  // Also while the thread is still opening: what the command does is only heard by who listens.
  await store.ensureSessionReady(sessionRef);
  await store.driver.sendUserMessage(sessionRef, { text, extensionCommandOnly: true });
}

async function setSessionModel(
  store: ComposerStore,
  target: WorkspaceSessionTarget,
  provider: string,
  modelId: string,
): Promise<DesktopAppState> {
  await store.initialize();
  const sessionRef = toSessionRef(target);
  const key = sessionKey(sessionRef);

  return store.withErrorHandling(async () => {
    await store.driver.setSessionModel(sessionRef, { provider, modelId });
    syncSessionConfig(store, key, { provider, modelId });
    return finishSessionChange(store, sessionRef, key, `Model set to ${provider}:${modelId}`);
  });
}

/** The failures whose message is being sent again. One that fails anew has another failure. */
const resending = new Set<string>();
/** Those whose message was sent again, for a second press that comes after that. */
const resent = new Set<string>();

const NOT_LAST =
  "The thread has gone on since this message got no answer, so it was not sent again. Write it once more.";

/** The failure that the thread ends with. Lines of the app, such as a changed model, can follow. */
function lastFailure(transcript: readonly TranscriptMessage[]): string | undefined {
  const last = [...transcript]
    .reverse()
    .find(
      (item) =>
        item.kind === "message" ||
        item.kind === "tool" ||
        (item.kind === "activity" && isModelFailureReason(item.detail)),
    );
  return last?.kind === "activity" ? last.id : undefined;
}

/**
 * The message that got this failure, if the thread still ends with it and nothing else came. Once
 * the agent did a step, sending the message again could have it done twice.
 */
function unansweredMessage(transcript: readonly TranscriptMessage[], failure: string) {
  if (lastFailure(transcript) !== failure) return undefined;
  const message = [...transcript]
    .reverse()
    .find((item) => item.kind === "tool" || (item.kind === "message" && item.role === "user"));
  return message?.kind === "message" ? message : undefined;
}

async function resendWithModel(
  store: ComposerStore,
  target: WorkspaceSessionTarget,
  provider: string,
  modelId: string,
  failure: string,
): Promise<DesktopAppState> {
  const sessionRef = toSessionRef(target);
  store.personIsIn(sessionRef);
  const key = sessionKey(sessionRef);
  const rows = () => store.conversationState.transcriptCache.get(key) ?? [];
  const sending = `${key} ${failure}`;
  // Two presses, or those of two windows, mean the same.
  if (resending.has(sending)) return store.emit();
  resending.add(sending);
  const putBack = takeMessageAway(store, sessionRef);
  try {
    await store.initialize();
    await store.ensureSessionReady(sessionRef);
    // An extension can have gone to another branch, which only the driver knows.
    const canSend = await store.driver.canSendAgain(sessionRef, failure);
    // To tell, it can have opened the thread again with what another program added.
    await store.newsShown(sessionRef);
    if (!canSend || !unansweredMessage(rows(), failure)) throw new Error(NOT_LAST);
    const config = store.conversationState.sessionConfigBySession.get(key);
    if (config?.provider !== provider || config.modelId !== modelId) {
      await store.driver.setSessionModel(sessionRef, { provider, modelId });
      syncSessionConfig(store, key, { provider, modelId });
      await finishSessionChange(store, sessionRef, key, `Model set to ${provider}:${modelId}`);
    }
    const message = unansweredMessage(rows(), failure);
    if (!message) throw new Error(NOT_LAST);
    const attachments = (message.attachments ?? []).map((attachment) => ({
      ...attachment,
      id: randomUUID(),
      name: attachment.name ?? "image",
    }));
    await sendMessageToSession(store, sessionRef, message.text, attachments, {
      keepDraft: true,
      again: failure,
    });
    resent.add(sending);
    return await store.refreshState({ markSelectedSessionViewed: false });
  } catch (error) {
    if (isMessageSent(error)) resent.add(sending);
    // It took the place of this failure, so to write it once more would be wrong advice.
    const isGone = resent.has(sending) && !rows().some(({ id }) => id === failure);
    if (isGone && error instanceof Error && error.message === NOT_LAST) {
      putBack();
      return store.emit();
    }
    return store.withSessionError(sessionRef, error);
  } finally {
    resending.delete(sending);
  }
}

async function setSessionThinkingLevel(
  store: ComposerStore,
  sessionRef: SessionRef,
  thinkingLevel: string,
): Promise<DesktopAppState> {
  await store.initialize();
  const key = sessionKey(sessionRef);
  return store.withErrorHandling(async () => {
    await store.driver.setSessionThinkingLevel(sessionRef, thinkingLevel);
    syncSessionConfig(store, key, { thinkingLevel });
    return finishSessionChange(store, sessionRef, key, `Thinking set to ${thinkingLevel}`);
  });
}

async function cancelCurrentRun(
  store: ComposerStore,
  sessionRef: SessionRef | undefined,
  runId?: string,
  whenLate?: string,
): Promise<DesktopAppState> {
  await store.initialize();
  if (!sessionRef) {
    return store.emit();
  }

  const putBack = takeMessageAway(store, sessionRef);
  try {
    if (!(await store.driver.cancelCurrentRun(sessionRef, runId))) {
      putBack();
      // The end of the run before can still be on its way here, and would take this away again.
      if (whenLate) await store.newsShown(sessionRef);
      const goesOn = store.sessionFromState(sessionRef)?.status === "running";
      return whenLate && goesOn ? store.withSessionError(sessionRef, whenLate) : store.emit();
    }
    // The queued message-end event owns this clear, so a delayed host event queue
    // can still associate the partial live row with its persisted Pi entry.
    showMessageTaken(store, sessionRef);
    store.schedulePersistUiState();
    return store.emit();
  } catch (error) {
    return store.withSessionError(sessionRef, error);
  }
}

/* ── Internal helpers ───────────────────────────────────── */

/**
 * For the start of what a person does in a thread: what the app said there until now goes, and what
 * comes up while that is done stays. The answer says it again, unless there is something newer.
 */
function takeMessageAway(store: ComposerStore, sessionRef: SessionRef): () => void {
  const { sessionErrorsBySession: messages } = store.conversationState;
  const key = sessionKey(sessionRef);
  const before = messages.get(key);
  messages.delete(key);
  return () => {
    if (before === undefined || messages.has(key)) return;
    // The run can have ended meanwhile.
    const isOver =
      before === NOT_STOPPED && store.sessionFromState(sessionRef)?.status !== "running";
    if (!isOver) messages.set(key, before);
  };
}

/** For who does not refresh the state after that. The message in sight is that of the selected thread. */
function showMessageTaken(store: ComposerStore, sessionRef: SessionRef): void {
  if (store.conversationState.sessionErrorsBySession.has(sessionKey(sessionRef))) return;
  if (store.isSelectedSession(sessionRef)) store.clearConversationError();
}

/**
 * No person sends this, so what the app says above the box stays. Once the thread has worked well,
 * that goes as after any run.
 */
async function deliverBackgroundInstruction(
  store: ComposerStore,
  sessionRef: SessionRef,
  text: string,
  options: { readonly rollbackOnError?: boolean } = {},
): Promise<string | undefined> {
  const instruction = text.trim();
  if (!instruction) {
    throw new Error("The instruction is empty.");
  }
  await store.ensureSessionReady(sessionRef);
  const key = sessionKey(sessionRef);
  // Until then it is not known whether this one has to wait for that turn.
  while (store.starting.has(key)) await store.starting.get(key)?.running;
  const session = store.sessionFromState(sessionRef);
  if (!session) {
    throw new Error(`Unknown session: ${sessionRef.workspaceId}:${sessionRef.sessionId}`);
  }
  if (session.archivedAt) {
    throw new Error("The target thread is archived.");
  }

  store.recordUserMessageRecency(sessionRef);

  if (session.status === "running") {
    const message = buildQueuedMessage({ text: instruction, attachments: [], mode: "followUp" });
    await store.driver.changeQueuedMessages(sessionRef, (waiting) => withMessage(waiting, message));
    await store.refreshState({ markSelectedSessionViewed: false });
    return undefined;
  }

  const optimisticMessageId = appendUserMessage(
    store.conversationState.transcriptCache,
    sessionRef,
    instruction,
  );
  store.publishSelectedTranscriptFor(sessionRef);
  clearActiveAssistantMessage(store.conversationState.activeAssistantMessageBySession, sessionRef);
  try {
    await sendShown(store, sessionRef, optimisticMessageId, () =>
      whileStarting(store, key, () =>
        store.driver.sendUserMessage(sessionRef, { text: instruction, attachments: [] }),
      ),
    );
  } catch (error) {
    // A caller that reports the failure and may retry must not leave an undelivered row.
    // A scheduled run keeps it, labelled with the run's error.
    if (!options.rollbackOnError) throw error;
    if (isMessageSent(error)) {
      // It must not retry this one. The thread it went to shows what went wrong.
      await store.withSessionError(sessionRef, error);
      return optimisticMessageId;
    }
    const transcript = store.conversationState.transcriptCache.get(key) ?? [];
    store.conversationState.transcriptCache.set(
      key,
      transcript.filter((message) => message.id !== optimisticMessageId),
    );
    store.publishSelectedTranscriptFor(sessionRef);
    throw error;
  }
  return optimisticMessageId;
}

/**
 * Sends a message whose row is shown already, with all that has to be waited for first. The row
 * stays if the thread is shown anew meanwhile.
 */
async function sendShown(
  store: ComposerStore,
  sessionRef: SessionRef,
  row: string,
  send: () => Promise<void>,
): Promise<void> {
  const { rowsOnTheirWay } = store.conversationState;
  rowsOnTheirWay.add(row);
  try {
    await send();
  } finally {
    const forget = () => rowsOnTheirWay.delete(row);
    store.newsShown(sessionRef).then(forget, forget);
  }
}

function sendMessageToSession(...message: Parameters<typeof startTurn>): Promise<void> {
  const [store, sessionRef] = message;
  return whileStarting(store, sessionKey(sessionRef), () => startTurn(...message));
}

/** What else is sent to the thread waits until the app shows that it works on this one. */
async function whileStarting(
  store: ComposerStore,
  key: string,
  start: () => Promise<void>,
): Promise<void> {
  let tell = () => {};
  const running = new Promise<void>((resolve) => (tell = resolve));
  const turn: StartingTurn = {
    running,
    began: () => {
      if (store.starting.get(key) === turn) store.starting.delete(key);
      tell();
    },
  };
  store.starting.set(key, turn);
  try {
    await start();
  } finally {
    turn.began();
  }
}

async function startTurn(
  store: ComposerStore,
  sessionRef: SessionRef,
  text: string,
  attachments: readonly ComposerAttachment[],
  options: {
    readonly keepDraft?: boolean | undefined;
    /** The box has something else by now, so only what goes with the message leaves it. */
    readonly isBoxNewer?: boolean;
    /** It comes from the box, and is kept beside its thread until that has it. */
    readonly onItsWay?: MessageOnItsWay | undefined;
    /** The failure that the message got, when it is sent again in its place. */
    readonly again?: string | undefined;
  } = {},
): Promise<void> {
  const key = sessionKey(sessionRef);
  const draftBefore = store.conversationState.composerDraftsBySession.get(key);
  const isLoaded = store.conversationState.loadedTranscriptKeys.has(key);
  if (!isLoaded) await store.ensureSessionReady(sessionRef);
  if (store.sessionFromState(sessionRef)?.archivedAt) {
    await store.driver.unarchiveSession(sessionRef);
  }
  const rows = store.conversationState.transcriptCache.get(key) ?? [];
  const { again } = options;
  const replaced = again === undefined ? undefined : unansweredMessage(rows, again);
  if (again !== undefined && !replaced) throw new Error(NOT_LAST);
  store.recordUserMessageRecency(sessionRef);
  const kept = replaced ? rows.indexOf(replaced) : rows.length;
  store.conversationState.transcriptCache.set(key, rows.slice(0, kept));
  const optimisticMessageId = appendUserMessage(
    store.conversationState.transcriptCache,
    sessionRef,
    text,
    toTranscriptAttachments(attachments),
  );
  store.publishSelectedTranscriptFor(sessionRef);
  clearActiveAssistantMessage(store.conversationState.activeAssistantMessageBySession, sessionRef);
  try {
    if (!options.keepDraft) {
      // What was typed since, while the thread was still opening, is for the next message.
      const draft = store.conversationState.composerDraftsBySession.get(key);
      if (!options.isBoxNewer && draft === draftBefore) takeDraft(store, key);
      takeAttachments(store, key, attachments);
    }
    await sendShown(store, sessionRef, optimisticMessageId, async () => {
      // Its history can be shown while it is still opening. The answer is only heard by who listens.
      if (isLoaded) await store.ensureSessionReady(sessionRef);
      const { keepDraft, onItsWay } = options;
      // Saved before the model has the message, so that it never comes back into the box.
      if (!keepDraft && !onItsWay) await saveAttachments(store, key);
      await store.driver.sendUserMessage(sessionRef, {
        text,
        attachments: toSessionAttachments(attachments),
        ...(again === undefined ? {} : { again }),
        ...(onItsWay
          ? {
              onKept: (forget) => {
                onItsWay.forget = forget;
                return saveAttachments(store, key);
              },
            }
          : {}),
      });
    });
  } catch (error) {
    if (!isMessageSent(error)) {
      const transcript = store.conversationState.transcriptCache.get(key) ?? [];
      // They are there already if the thread was shown anew meanwhile.
      const isBack = again !== undefined && transcript.some(({ id }) => id === again);
      store.conversationState.transcriptCache.set(
        key,
        transcript.flatMap((message) => {
          if (message.id !== optimisticMessageId) return [message];
          return isBack ? [] : rows.slice(kept);
        }),
      );
      store.publishSelectedTranscriptFor(sessionRef);
    }
    throw error;
  }
}

function buildQueuedMessage(options: {
  readonly id?: string;
  readonly text: string;
  readonly attachments: readonly ComposerAttachment[];
  readonly mode: "steer" | "followUp";
}): SessionQueuedMessage {
  const timestamp = new Date().toISOString();
  return {
    id: options.id ?? randomUUID(),
    text: options.text,
    mode: options.mode,
    ...(options.attachments.length > 0
      ? { attachments: toSessionAttachments(options.attachments) }
      : {}),
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

/** The waiting messages with this one, in its place if it is a changed one. */
function withMessage(
  waiting: readonly SessionQueuedMessage[],
  message: SessionQueuedMessage,
): readonly SessionQueuedMessage[] {
  return waiting.some(({ id }) => id === message.id)
    ? waiting.map((each) =>
        each.id === message.id ? { ...message, createdAt: each.createdAt } : each,
      )
    : [...waiting, message];
}

/** Eagerly merge config fields so finishSessionChange sees them before the async sessionUpdated event arrives. */
function syncSessionConfig(store: ComposerStore, key: string, patch: Partial<SessionConfig>): void {
  const current = store.conversationState.sessionConfigBySession.get(key) ?? {};
  store.conversationState.sessionConfigBySession.set(key, { ...current, ...patch });
}

async function runComposerCommand(
  store: ComposerStore,
  sessionRef: SessionRef,
  commandText: string,
): Promise<SubmittedState | undefined> {
  const refuse = (message: string) => {
    const editing = store.getQueuedComposerEditState(sessionRef)?.messageId;
    return returnToBox(store, sessionRef, commandText, [], message, editing);
  };
  const parsed = parseComposerCommand(commandText);
  if (!parsed) {
    const message = incompleteComposerCommandMessage(commandText);
    return message ? refuse(message) : undefined;
  }

  const key = sessionKey(sessionRef);

  if (parsed.type === "model") {
    await store.driver.setSessionModel(sessionRef, {
      provider: parsed.provider,
      modelId: parsed.modelId,
    });
    syncSessionConfig(store, key, { provider: parsed.provider, modelId: parsed.modelId });
    return finishComposerCommand(
      store,
      sessionRef,
      key,
      `Model set to ${parsed.provider}:${parsed.modelId}`,
    );
  }

  if (parsed.type === "thinking") {
    await store.driver.setSessionThinkingLevel(sessionRef, parsed.thinkingLevel);
    syncSessionConfig(store, key, { thinkingLevel: parsed.thinkingLevel });
    return finishComposerCommand(store, sessionRef, key, `Thinking set to ${parsed.thinkingLevel}`);
  }

  if (parsed.type === "status") {
    return finishComposerCommand(
      store,
      sessionRef,
      key,
      formatSessionConfigStatus(store.conversationState.sessionConfigBySession.get(key)),
    );
  }

  if (parsed.type === "session") {
    const session = store.describeSession(sessionRef);
    const parts = [
      `Session ${session?.title ?? sessionRef.sessionId}`,
      `ID ${sessionRef.sessionId}`,
      session ? `Workspace ${session.workspaceName}` : undefined,
      session ? `Status ${session.status}` : undefined,
    ].filter(Boolean);
    return finishComposerCommand(store, sessionRef, key, parts.join(" · "));
  }

  if (parsed.type === "name") {
    store.clearPendingAutoTitle(sessionRef);
    await store.driver.renameSession(sessionRef, parsed.title);
    return finishComposerCommand(store, sessionRef, key, `Session renamed to ${parsed.title}`, {
      sessionTitle: parsed.title,
    });
  }

  if (parsed.type === "compact") {
    await store.driver.compactSession(sessionRef, parsed.customInstructions);
    await store.reloadTranscriptFromDriver(sessionRef);
    return finishComposerCommand(store, sessionRef, key, "Compacted session context");
  }

  if (parsed.type === "reload") {
    store.clearExtensionUiForSession(sessionRef);
    await store.driver.reloadSession(sessionRef);
    await store.refreshSessionCommandsFor(sessionRef);
    return finishComposerCommand(store, sessionRef, key, "Reloaded session resources");
  }

  return refuse(`Unsupported slash command: ${commandText}`);
}

function appendLocalActivity(store: ComposerStore, sessionRef: SessionRef, label: string): void {
  const key = sessionKey(sessionRef);
  const transcript = [...(store.conversationState.transcriptCache.get(key) ?? [])];
  transcript.push(makeActivityItem(label));
  store.conversationState.transcriptCache.set(key, transcript);
}

/**
 * A typed slash command ran: it consumed the command text, so clear the draft, then record the
 * change. Attachments stay for the next message, since a command is not a message.
 */
function finishComposerCommand(
  store: ComposerStore,
  sessionRef: SessionRef,
  key: string,
  label: string,
  options: { readonly sessionTitle?: string } = {},
): DesktopAppState {
  store.setComposerDraftForSession(sessionRef, "", "command");
  return finishSessionChange(store, sessionRef, key, label, options);
}

/** Record a session change in the transcript and sidebar without touching the composer. */
function finishSessionChange(
  store: ComposerStore,
  sessionRef: SessionRef,
  key: string,
  label: string,
  options: { readonly sessionTitle?: string } = {},
): DesktopAppState {
  appendLocalActivity(store, sessionRef, label);
  const transcript = store.conversationState.transcriptCache.get(key) ?? [];
  const preview = previewFromTranscript(transcript);
  store.applyLocalSessionUpdate(sessionRef, {
    ...(options.sessionTitle ? { title: options.sessionTitle } : {}),
    ...(preview ? { preview } : {}),
    config: store.conversationState.sessionConfigBySession.get(key),
  });
  store.schedulePersistUiState();
  const snapshot = store.emit();
  store.publishSelectedTranscriptFor(sessionRef);
  return snapshot;
}
