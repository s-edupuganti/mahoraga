import { randomUUID } from "node:crypto";
import type {
  ExtensionFlagValues,
  SessionConfig,
  SessionRef,
  SessionRunOutcome,
  SessionStatus,
  SessionUsageSnapshot,
} from "@pi-gui/session-driver";
import {
  createEmptyExtensionUiState as createBaseExtensionUiState,
  type ExtensionUiState,
} from "@pi-gui/pi-sdk-driver";
import type { RuntimeCommandRecord } from "@pi-gui/session-driver/runtime-types";
import type {
  BoxChange,
  ComposerAttachment,
  QueuedComposerMessage,
  SessionExtensionDialogRecord,
  SessionExtensionNoticeRecord,
  SessionExtensionUiStateRecord,
  TranscriptMessage,
} from "../../contracts/desktop-state";
import { withReturnedText } from "../../contracts/composer-commands";
import type { RunMetrics } from "./app-store-timeline";

export interface MutableSessionExtensionUiState extends ExtensionUiState {
  readonly instanceId: string;
  pendingDialogs: SessionExtensionDialogRecord[];
  endedDialogs: NonNullable<SessionExtensionUiStateRecord["endedDialogs"]>;
  notices: SessionExtensionNoticeRecord[];
}

export interface PendingAutoTitle {
  readonly requestToken: string;
  readonly cancel: () => void;
}

export interface MessageOnItsWay {
  readonly sessionRef: SessionRef;
  readonly text: string;
  readonly attachments: readonly ComposerAttachment[];
  /** There once it is kept beside its thread. Drops it there, for when it is in the box again. */
  forget?: () => void;
}

export interface QueuedComposerEditState {
  readonly messageId: string;
  readonly restoreDraft: string;
  readonly restoreAttachments: readonly ComposerAttachment[];
}

export function workspaceIdOf(key: string): string {
  return key.slice(0, key.lastIndexOf(":"));
}

/**
 * Consolidates all per-session Maps (and one Set) that DesktopAppStore
 * maintains for runtime session state.  Having them in a single class
 * makes pruning and deletion consistent — every map is cleaned in one
 * place instead of manually repeating the list across call sites.
 */
export class SessionStateMap {
  readonly transcriptCache = new Map<string, readonly TranscriptMessage[]>();
  readonly composerDraftsBySession = new Map<string, string>();
  /** What was sent from a box and is not known yet to be in its thread. */
  readonly messagesOnTheirWay = new Set<MessageOnItsWay>();
  /** The rows of messages that are shown already, and that their threads may not have yet. */
  readonly rowsOnTheirWay = new Set<string>();
  readonly boxChangesBySession = new Map<string, readonly BoxChange[]>();
  readonly composerAttachmentsBySession = new Map<string, ComposerAttachment[]>();
  readonly queuedComposerMessagesBySession = new Map<string, QueuedComposerMessage[]>();
  readonly queuedComposerEditsBySession = new Map<string, QueuedComposerEditState>();
  readonly sessionConfigBySession = new Map<string, SessionConfig>();
  readonly lastViewedAtBySession = new Map<string, string>();
  readonly lastInteractedAtBySession = new Map<string, string>();
  readonly pinnedAtBySession = new Map<string, string>();
  /** Flag values each thread's pi session started with; re-applied when it reopens. */
  readonly extensionFlagsBySession = new Map<string, ExtensionFlagValues>();
  pinnedSessionOrder: string[] = [];
  readonly sessionErrorsBySession = new Map<string, string>();
  /** When the app itself noted the error of a thread last. */
  readonly sessionErrorTimes = new Map<string, string>();
  readonly sessionSubscriptions = new Map<string, () => void>();
  /** What each thread does by the newest news of it. */
  readonly statusBySession = new Map<string, SessionStatus>();
  readonly activeAssistantMessageBySession = new Map<string, string>();
  readonly pendingAssistantMessageBySession = new Map<string, string>();
  readonly runningSinceBySession = new Map<string, string>();
  readonly runMetricsBySession = new Map<string, RunMetrics>();
  readonly sessionCommandsBySession = new Map<string, RuntimeCommandRecord[]>();
  readonly sessionUsageBySession = new Map<string, SessionUsageSnapshot>();
  /** The driver's lastRunOutcome from the newest snapshot seen for each session. */
  readonly lastRunOutcomeBySession = new Map<string, SessionRunOutcome>();
  readonly extensionUiBySession = new Map<string, MutableSessionExtensionUiState>();
  readonly pendingAutoTitleBySession = new Map<string, PendingAutoTitle>();
  readonly loadedTranscriptKeys = new Set<string>();

  /**
   * Remove all per-session state for keys that are no longer active. Pruning is
   * authoritative against `activeKeys`: it sweeps every map/set, not just the
   * ones with a live subscription. A session closed before its workspace is
   * removed drops its subscription first, so keying off subscriptions alone
   * leaked its transcript cache (and other caches) forever.
   * Calls the unsubscribe callback for any stale subscription before deleting it.
   *
   * What is written in a thread's box stays while its folder is not listed: a folder that was
   * removed can be added again, and has its threads then.
   */
  prune(activeKeys: Set<string>, listedWorkspaceIds: ReadonlySet<string>): boolean {
    let persistedUiChanged = this.prunePersistedUiState(activeKeys);
    for (const key of this.allSessionKeys()) {
      if (!activeKeys.has(key)) {
        const draft = this.composerDraftsBySession.get(key);
        const written = listedWorkspaceIds.has(workspaceIdOf(key)) ? undefined : this.inBox(key);
        this.sessionSubscriptions.get(key)?.();
        this.deleteSession(key);
        if (written?.draft) this.composerDraftsBySession.set(key, written.draft);
        if (written?.attachments) this.composerAttachmentsBySession.set(key, written.attachments);
        if (written?.draft !== draft) persistedUiChanged = true;
      }
    }
    return persistedUiChanged;
  }

  /** With what a change to a waiting message put aside, as it is saved too. */
  private inBox(key: string) {
    const draft = this.composerDraftsBySession.get(key);
    const attachments = this.composerAttachmentsBySession.get(key);
    const aside = this.queuedComposerEditsBySession.get(key);
    if (!aside) return { draft, attachments };
    return {
      draft: withReturnedText(draft ?? "", aside.restoreDraft),
      attachments: [...(attachments ?? []), ...aside.restoreAttachments],
    };
  }

  /** Union of keys across every per-session map and set. */
  private allSessionKeys(): Set<string> {
    const keys = new Set<string>();
    const maps: ReadonlyArray<ReadonlyMap<string, unknown>> = [
      this.transcriptCache,
      this.composerDraftsBySession,
      this.boxChangesBySession,
      this.composerAttachmentsBySession,
      this.queuedComposerMessagesBySession,
      this.queuedComposerEditsBySession,
      this.sessionConfigBySession,
      this.lastViewedAtBySession,
      this.lastInteractedAtBySession,
      this.pinnedAtBySession,
      this.extensionFlagsBySession,
      this.sessionErrorsBySession,
      this.sessionErrorTimes,
      this.sessionSubscriptions,
      this.statusBySession,
      this.activeAssistantMessageBySession,
      this.pendingAssistantMessageBySession,
      this.runningSinceBySession,
      this.runMetricsBySession,
      this.sessionCommandsBySession,
      this.sessionUsageBySession,
      this.lastRunOutcomeBySession,
      this.extensionUiBySession,
      this.pendingAutoTitleBySession,
    ];
    for (const map of maps) {
      for (const key of map.keys()) {
        keys.add(key);
      }
    }
    for (const key of this.loadedTranscriptKeys) {
      keys.add(key);
    }
    for (const key of this.pinnedSessionOrder) {
      keys.add(key);
    }
    return keys;
  }

  /** Remove persisted UI entries for sessions that are no longer in the catalog. */
  private prunePersistedUiState(activeKeys: Set<string>): boolean {
    let changed = false;
    for (const map of [
      this.lastViewedAtBySession,
      this.lastInteractedAtBySession,
      this.pinnedAtBySession,
      this.extensionFlagsBySession,
    ]) {
      for (const key of map.keys()) {
        if (!activeKeys.has(key)) {
          map.delete(key);
          changed = true;
        }
      }
    }
    const nextPinnedOrder = this.pinnedSessionOrder.filter((key) => activeKeys.has(key));
    if (nextPinnedOrder.length !== this.pinnedSessionOrder.length) {
      this.pinnedSessionOrder = nextPinnedOrder;
      changed = true;
    }
    return changed;
  }

  /** Remove all state for a single session key. */
  deleteSession(key: string): void {
    const pendingAutoTitle = this.pendingAutoTitleBySession.get(key);
    this.sessionSubscriptions.delete(key);
    this.statusBySession.delete(key);
    this.activeAssistantMessageBySession.delete(key);
    this.pendingAssistantMessageBySession.delete(key);
    this.runningSinceBySession.delete(key);
    this.runMetricsBySession.delete(key);
    this.composerDraftsBySession.delete(key);
    this.boxChangesBySession.delete(key);
    this.composerAttachmentsBySession.delete(key);
    this.queuedComposerMessagesBySession.delete(key);
    this.queuedComposerEditsBySession.delete(key);
    this.sessionConfigBySession.delete(key);
    this.lastViewedAtBySession.delete(key);
    this.lastInteractedAtBySession.delete(key);
    this.pinnedAtBySession.delete(key);
    this.extensionFlagsBySession.delete(key);
    this.pinnedSessionOrder = this.pinnedSessionOrder.filter((entry) => entry !== key);
    this.sessionErrorsBySession.delete(key);
    this.sessionErrorTimes.delete(key);
    this.sessionCommandsBySession.delete(key);
    this.sessionUsageBySession.delete(key);
    this.lastRunOutcomeBySession.delete(key);
    this.extensionUiBySession.delete(key);
    this.pendingAutoTitleBySession.delete(key);
    pendingAutoTitle?.cancel();
    this.loadedTranscriptKeys.delete(key);
    this.transcriptCache.delete(key);
  }
}

export function createEmptyExtensionUiState(): MutableSessionExtensionUiState {
  return {
    ...createBaseExtensionUiState(),
    instanceId: randomUUID(),
    pendingDialogs: [],
    endedDialogs: [],
    notices: [],
  };
}

export function serializeExtensionUiState(
  state: MutableSessionExtensionUiState,
): SessionExtensionUiStateRecord {
  return {
    instanceId: state.instanceId,
    statuses: [...state.statuses.entries()].map(([key, text]) => ({ key, text })),
    widgets: [...state.widgets.values()],
    pendingDialogs: [...state.pendingDialogs],
    ...(state.endedDialogs.length > 0 ? { endedDialogs: state.endedDialogs } : {}),
    notices: [...state.notices],
    ...(state.title ? { title: state.title } : {}),
    ...(state.editorText ? { editorText: state.editorText } : {}),
  };
}
