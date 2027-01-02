import { isCardEntryItem, sessionKey } from "@pi-gui/session-driver";
import type {
  ModelFailure,
  SessionTranscriptItem,
  SessionTranscriptPin,
} from "@pi-gui/session-driver";
import type { SessionDriverEvent, SessionQueuedMessage, SessionRef } from "@pi-gui/session-driver";
import type { TranscriptMessage } from "../../contracts/desktop-state";
import { wasHeldBack } from "../../contracts/held-step";
import { builtInScreenTool } from "../../contracts/screen-driver-tools";
import { isFastScreenTool, SCREEN_TASK, screenToolName } from "../../contracts/screen-tools";
import { surfaceOf } from "../../contracts/tool-surface";
import type { TimelineActivity, TimelineToolCall } from "../../contracts/timeline-types";
import {
  extensionToolRowLabel,
  isUnreported,
  toolInputSummary,
  truncate,
  type ExtensionToolLabels,
} from "../../contracts/tool-labels";
import {
  formatElapsedDuration,
  makeActivityItem,
  makeSummaryItem,
  makeToolItem,
  makeTranscriptMessage,
  makeTranscriptMessageWithAttachments,
} from "../application/app-store-utils";
import {
  archiveChildThreadsToolName,
  createChildThreadToolName,
  listThreadsToolName,
  orchestrationToolNames,
  readThreadToolName,
  sendMessageToThreadToolName,
} from "../orchestration/orchestration-runtime";

export interface RunMetrics {
  readonly startedAt: string;
  /** The run these counts belong to; a Stop settles a run without runCompleted. */
  readonly runId?: string;
  toolCount: number;
  screenCount?: number;
  searchCount: number;
  fileCount: number;
}

interface TimelineRuntimeState {
  readonly runMetricsBySession: Map<string, RunMetrics>;
  readonly runningSinceBySession: Map<string, string>;
  readonly activeAssistantMessageBySession: Map<string, string>;
  readonly pendingAssistantMessageBySession: Map<string, string>;
  /** Labels of the tools the session's folder extensions registered. */
  readonly extensionToolLabels: (sessionRef: SessionRef) => ExtensionToolLabels;
  /** Rows of messages that the thread may not have yet. */
  readonly rowsOnTheirWay?: ReadonlySet<string>;
}

export function timelineFromDriverTranscript(
  items: readonly SessionTranscriptItem[],
  extensionToolLabels: ExtensionToolLabels,
): TranscriptMessage[] {
  const waitingTasks = new Set(
    items.flatMap((item) =>
      item.kind === "tool" && item.toolName === SCREEN_TASK ? [item.callId] : [],
    ),
  );
  return items.flatMap((item): TranscriptMessage[] => {
    if (item.kind === "failure") {
      const { id, createdAt, message, reason, provider } = item;
      return [{ ...failureRow(message, { reason, provider }), id, createdAt }];
    }
    if (item.kind !== "tool") {
      return [item];
    }
    if (
      item.parentCallId !== undefined &&
      waitingTasks.has(item.parentCallId) &&
      screenToolName(item.toolName) === "task_status"
    ) {
      return [];
    }
    const detail = detailFromOutput(item.output, item.toolName);
    const extensionLabel = extensionToolLabels.get(item.toolName);
    const row = {
      ...makeToolItem(
        item.callId,
        item.toolName,
        item.status,
        extensionLabel === undefined
          ? toolLabel(item.toolName, item.input, item.status !== "running" && ran(item.output))
          : extensionToolRowLabel(extensionLabel, item.input),
        {
          ...(item.parentCallId !== undefined ? { parentCallId: item.parentCallId } : {}),
          ...(detail !== undefined ? { detail } : {}),
          ...(item.input !== undefined ? { input: item.input } : {}),
          ...(item.output !== undefined ? { output: item.output } : {}),
        },
      ),
      id: item.id,
      createdAt: item.createdAt,
    };
    return [row];
  });
}

export function appendUserMessage(
  transcriptCache: Map<string, readonly TranscriptMessage[]>,
  sessionRef: SessionRef,
  text: string,
  attachments: NonNullable<Extract<TranscriptMessage, { kind: "message" }>["attachments"]> = [],
): string {
  const key = sessionKey(sessionRef);
  const transcript = [...(transcriptCache.get(key) ?? [])];
  const message =
    attachments.length > 0
      ? makeTranscriptMessageWithAttachments("user", text, attachments)
      : makeTranscriptMessage("user", text);
  transcript.push(message);
  transcriptCache.set(key, transcript);
  return message.id;
}

export function appendQueuedUserMessage(
  transcriptCache: Map<string, readonly TranscriptMessage[]>,
  sessionRef: SessionRef,
  message: SessionQueuedMessage,
): void {
  const key = sessionKey(sessionRef);
  const transcript = [...(transcriptCache.get(key) ?? [])];
  const existingIndex = transcript.findIndex(
    (item) => item.kind === "message" && item.id === message.id,
  );
  const nextMessage = {
    kind: "message" as const,
    id: message.id,
    role: "user" as const,
    text: message.text,
    createdAt: message.createdAt,
    ...(message.attachments?.length
      ? {
          attachments: message.attachments.map((attachment) => ({ ...attachment })),
        }
      : {}),
  };

  if (existingIndex >= 0) {
    transcript[existingIndex] = nextMessage;
  } else {
    transcript.push(nextMessage);
  }
  transcriptCache.set(key, transcript);
}

export function appendAssistantDelta(
  transcriptCache: Map<string, readonly TranscriptMessage[]>,
  activeAssistantMessageBySession: Map<string, string>,
  sessionRef: SessionRef,
  text: string,
): void {
  const key = sessionKey(sessionRef);
  const transcript = [...(transcriptCache.get(key) ?? [])];
  const activeId = activeAssistantMessageBySession.get(key);

  if (activeId) {
    const index = transcript.findIndex((message) => message.id === activeId);
    const current = index >= 0 ? transcript[index] : undefined;
    if (current?.kind === "message") {
      transcript[index] = {
        ...current,
        text: `${current.text}${text}`,
      };
    } else {
      const message = makeTranscriptMessage("assistant", text);
      transcript.push(message);
      activeAssistantMessageBySession.set(key, message.id);
    }
  } else {
    const message = makeTranscriptMessage("assistant", text);
    endRetrying(transcript);
    transcript.push(message);
    activeAssistantMessageBySession.set(key, message.id);
  }

  transcriptCache.set(key, transcript);
}

const RETRYING_ROW = "retrying";

/** Why no answer came. The window has the words for it, and the label is what came back. */
function failureRow(said: string, { reason, provider }: ModelFailure): TimelineActivity {
  return makeActivityItem(said, { tone: "error", detail: reason, metadata: provider });
}

/** Takes away the line that says that the model is asked again. */
function endRetrying(transcript: TranscriptMessage[]): void {
  const index = transcript.findIndex(({ id }) => id === RETRYING_ROW);
  if (index >= 0) transcript.splice(index, 1);
}

export function clearActiveAssistantMessage(
  activeAssistantMessageBySession: Map<string, string>,
  sessionRef: SessionRef,
): void {
  activeAssistantMessageBySession.delete(sessionKey(sessionRef));
}

export function applyTimelineEvent(
  transcriptCache: Map<string, readonly TranscriptMessage[]>,
  event: SessionDriverEvent,
  state: TimelineRuntimeState,
): void {
  if (event.type === "assistantDelta") {
    return;
  }

  const key = sessionKey(event.sessionRef);
  const previous = transcriptCache.get(key);
  const transcript = [...(previous ?? [])];
  const currentMetrics = state.runMetricsBySession.get(key);

  switch (event.type) {
    case "assistantMessageEnded": {
      const activeId = state.activeAssistantMessageBySession.get(key);
      if (activeId) state.pendingAssistantMessageBySession.set(key, activeId);
      else state.pendingAssistantMessageBySession.delete(key);
      clearActiveAssistantMessage(state.activeAssistantMessageBySession, event.sessionRef);
      return;
    }
    case "assistantMessagePersisted": {
      const endedId = state.pendingAssistantMessageBySession.get(key);
      state.pendingAssistantMessageBySession.delete(key);
      const index = transcript.findIndex((item) => item.id === endedId);
      const ended = transcript[index];
      if (ended?.kind !== "message" || ended.role !== "assistant") return;
      transcript[index] = { ...ended, sourceMessageId: event.sourceMessageId };
      break;
    }
    case "transcriptReplaced": {
      state.pendingAssistantMessageBySession.delete(key);
      clearActiveAssistantMessage(state.activeAssistantMessageBySession, event.sessionRef);
      const onTheirWay = transcript.filter(({ id }) => state.rowsOnTheirWay?.has(id));
      const now = timelineFromDriverTranscript(
        event.transcript,
        state.extensionToolLabels(event.sessionRef),
      );
      transcriptCache.set(key, [...now, ...onTheirWay]);
      return;
    }
    case "sessionOpened":
      state.pendingAssistantMessageBySession.delete(key);
      transcript.push(
        makeActivityItem("Resumed session", { metadata: relativeDetail(event.timestamp) }),
      );
      break;
    case "runRetrying": {
      const { message, modelFailure } = event.error;
      endRetrying(transcript);
      if (modelFailure)
        transcript.push({
          ...failureRow(message, modelFailure),
          id: RETRYING_ROW,
          tone: "neutral",
        });
      break;
    }
    case "sessionUpdated":
      if (event.snapshot.status !== "running") endRetrying(transcript);
      // A Stop publishes only idle, so a new run id (not a missing start) begins a new run.
      if (
        event.snapshot.status === "running" &&
        event.snapshot.runningRunId &&
        (!state.runningSinceBySession.has(key) ||
          (currentMetrics?.runId !== undefined &&
            currentMetrics.runId !== event.snapshot.runningRunId))
      ) {
        state.runningSinceBySession.set(key, event.timestamp);
        state.runMetricsBySession.set(key, {
          startedAt: event.timestamp,
          runId: event.snapshot.runningRunId,
          toolCount: 0,
          searchCount: 0,
          fileCount: 0,
        });
      }
      break;
    case "queuedMessageStarted":
      state.pendingAssistantMessageBySession.delete(key);
      clearActiveAssistantMessage(state.activeAssistantMessageBySession, event.sessionRef);
      appendQueuedUserMessage(transcriptCache, event.sessionRef, event.message);
      return;
    case "queuedMessageReturned": {
      const index = transcript.findIndex((item) => item.id === event.message.id);
      if (index >= 0) transcript.splice(index, 1);
      break;
    }
    case "toolStarted": {
      if (isTaskCheck(transcript, event.callId, event.toolName)) return;
      endRetrying(transcript);
      clearActiveAssistantMessage(state.activeAssistantMessageBySession, event.sessionRef);
      const metrics = currentMetrics ?? {
        startedAt: event.timestamp,
        toolCount: 0,
        searchCount: 0,
        fileCount: 0,
      };
      metrics.toolCount += 1;
      const extensionLabel = state.extensionToolLabels(event.sessionRef).get(event.toolName);
      const screen = surfaceOf(event.toolName) === "screen";
      if (screen) metrics.screenCount = (metrics.screenCount ?? 0) + 1;
      // Screen, extension and thread tools can have names like "list_windows" and "read_thread".
      const nameHeuristics =
        !screen && extensionLabel === undefined && !orchestrationToolNames.has(event.toolName);
      if (nameHeuristics && looksLikeSearch(event.toolName, event.input)) {
        metrics.searchCount += 1;
      }
      if (nameHeuristics && looksLikeFileExplore(event.toolName, event.input)) {
        metrics.fileCount += 1;
      }
      state.runMetricsBySession.set(key, metrics);
      upsertToolRow(
        transcript,
        event.callId,
        event.toolName,
        "running",
        extensionLabel === undefined
          ? toolLabel(event.toolName, event.input, false)
          : extensionToolRowLabel(extensionLabel, event.input),
        undefined,
        event.input,
        undefined,
        event.parentCallId,
      );
      break;
    }
    case "toolUpdated":
      if (isTaskCheck(transcript, event.callId)) return;
      upsertToolRow(
        transcript,
        event.callId,
        undefined,
        "running",
        undefined,
        event.text ?? progressLabel(event.progress),
      );
      break;
    case "toolFinished": {
      if (isTaskCheck(transcript, event.callId)) return;
      const row = toolRow(transcript, event.callId);
      const hasOwnWords =
        !row || state.extensionToolLabels(event.sessionRef).get(row.toolName) !== undefined;
      upsertToolRow(
        transcript,
        event.callId,
        undefined,
        event.success ? "success" : "error",
        hasOwnWords ? undefined : toolLabel(row.toolName, row.input, ran(event.output)),
        detailFromOutput(event.output, row?.toolName),
        undefined,
        event.success && isFastToolLook(transcript, event.callId) ? undefined : event.output,
      );
      break;
    }
    case "runCompleted": {
      endRetrying(transcript);
      const metrics = currentMetrics;
      clearRunState(key, event.sessionRef, state);
      if (metrics) {
        const label = summaryLabel(metrics);
        if (label) {
          transcript.push(makeSummaryItem(label, { presentation: "inline" }));
        }
        // No "Worked for" row here: the renderer derives one per turn from
        // timestamps and places it above the turn's final reply.
      } else {
        transcript.push(
          makeSummaryItem("Completed", {
            presentation: "divider",
            metadata: relativeDetail(event.timestamp),
          }),
        );
      }
      break;
    }
    case "runFailed": {
      endRetrying(transcript);
      const { code, details, message, modelFailure, refusedModel } = event.error;
      if (modelFailure) {
        clearRunState(key, event.sessionRef, state);
        // One that was not sent is in the box again, and that is where this is told.
        if (code === "SEND_FAILED") break;
        const said = refusedModel && typeof details === "string" ? details : message;
        const row = failureRow(said, modelFailure);
        transcript.push({ ...row, id: event.failureId ?? row.id });
        break;
      }
      const metrics = currentMetrics;
      const latestToolError = metrics
        ? latestErrorToolDetail(transcript, metrics.startedAt)
        : undefined;
      const failureLabel = clearerRunFailureLabel(message, latestToolError);
      clearRunState(key, event.sessionRef, state);
      transcript.push(
        makeActivityItem(failureLabel, {
          tone: "error",
          metadata: metrics ? workedForLabel(metrics.startedAt, event.timestamp) : undefined,
          detail: code,
        }),
      );
      break;
    }
    case "sessionClosed":
      clearRunState(key, event.sessionRef, state);
      transcript.push(makeActivityItem("Stopped", { metadata: relativeDetail(event.timestamp) }));
      break;
    case "transcriptItemAppended": {
      // A pin shows above the composer, so it never ends or moves a streaming reply.
      if (event.item.kind === "pin") {
        upsertPin(transcript, event.item);
        break;
      }
      // Same id as the persisted entry, so a transcript reload replaces rather than duplicates it.
      // A keyed card (or a pin's error row) that is already shown updates where it is, as the
      // session file projects it.
      const existingIndex = transcript.findIndex((item) => item.id === event.item.id);
      if (existingIndex >= 0) {
        if (!isCardEntryItem(event.item)) return;
        transcript[existingIndex] = event.item;
        break;
      }
      // pi saves a streaming reply only when it ends, so a card (or its error row) appended
      // mid-reply comes before that reply in the session file. Place it there now so a reload never moves it.
      const streamingId = state.activeAssistantMessageBySession.get(key);
      const streamingIndex =
        isCardEntryItem(event.item) && streamingId
          ? transcript.findIndex((item) => item.id === streamingId)
          : -1;
      if (streamingIndex >= 0) {
        transcript.splice(streamingIndex, 0, event.item);
        break;
      }
      // Otherwise it lands between assistant messages like a tool row: the reply above keeps
      // its row and later text starts a new one below.
      clearActiveAssistantMessage(state.activeAssistantMessageBySession, event.sessionRef);
      transcript.push(event.item);
      break;
    }
    case "hostUiRequest":
      // Notices show as toasts; only errors also stay in the transcript.
      if (event.request.kind === "notify" && event.request.level === "error") {
        transcript.push(
          makeActivityItem(event.request.message, {
            tone: "error",
            metadata: relativeDetail(event.timestamp),
          }),
        );
      }
      break;
    default:
      break;
  }

  // Keep the same array when nothing changed: the window skips publishing an unchanged
  // transcript by identity, and frequent events (title updates, running ticks) change nothing.
  if (previous ? sameItems(previous, transcript) : transcript.length === 0) return;
  transcriptCache.set(key, transcript);
}

function sameItems(a: readonly TranscriptMessage[], b: readonly TranscriptMessage[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

/** Replaces a pin's earlier write, as the projection does; a pin written after removal is new. */
function upsertPin(transcript: TranscriptMessage[], pin: SessionTranscriptPin): void {
  const index = transcript.findIndex((item) => item.id === pin.id);
  const existing = transcript[index];
  if (existing?.kind === "pin" && (existing.card || !pin.card)) {
    transcript[index] = pin;
    return;
  }
  if (index >= 0) transcript.splice(index, 1);
  transcript.push(pin);
}

function upsertToolRow(
  transcript: TranscriptMessage[],
  callId: string,
  toolName?: string,
  status?: "running" | "success" | "error",
  label?: string,
  detail?: string,
  input?: unknown,
  output?: unknown,
  parentCallId?: string,
) {
  const index = transcript.findIndex((item) => item.kind === "tool" && item.callId === callId);
  const existing = index >= 0 ? transcript[index] : undefined;
  const existingTool = existing?.kind === "tool" ? existing : undefined;
  const parent = parentCallId ?? existingTool?.parentCallId;
  const next = makeToolItem(
    callId,
    toolName ?? existingTool?.toolName ?? "tool",
    status ?? existingTool?.status ?? "running",
    label ?? existingTool?.label ?? "Working",
    {
      ...(parent !== undefined ? { parentCallId: parent } : {}),
      detail: detail ?? existingTool?.detail,
      metadata: existingTool?.metadata,
      input: input ?? existingTool?.input,
      output: output ?? existingTool?.output,
    },
  );

  if (index >= 0) {
    transcript[index] = {
      ...next,
      createdAt: existing?.createdAt ?? next.createdAt,
    };
    return;
  }

  transcript.splice(newToolRowIndex(transcript, parentCallId), 0, next);
}

function toolRow(transcript: readonly TranscriptMessage[], callId: string) {
  return transcript.find((item) => item.kind === "tool" && item.callId === callId) as
    TimelineToolCall | undefined;
}

function toolNameOfRow(
  transcript: readonly TranscriptMessage[],
  callId: string,
): string | undefined {
  return toolRow(transcript, callId)?.toolName;
}

const parentCallIdOf = (callId: string) => callId.slice(0, Math.max(0, callId.lastIndexOf("/")));

function isTaskCheck(
  transcript: readonly TranscriptMessage[],
  callId: string,
  startedTool?: string,
): boolean {
  if (toolNameOfRow(transcript, parentCallIdOf(callId)) !== SCREEN_TASK) return false;
  return startedTool === undefined
    ? toolNameOfRow(transcript, callId) === undefined
    : screenToolName(startedTool) === "task_status";
}

function isFastToolLook(transcript: readonly TranscriptMessage[], callId: string): boolean {
  return (
    screenToolName(toolNameOfRow(transcript, callId) ?? "") === "observe" &&
    isFastScreenTool(toolNameOfRow(transcript, parentCallIdOf(callId)) ?? "")
  );
}

/** A nested call goes below its parent's earlier nested calls, where a reload places it. */
function newToolRowIndex(
  transcript: readonly TranscriptMessage[],
  parentCallId: string | undefined,
): number {
  const parentIndex =
    parentCallId === undefined
      ? -1
      : transcript.findIndex((item) => item.kind === "tool" && item.callId === parentCallId);
  if (parentIndex < 0) return transcript.length;
  const end = transcript.findIndex(
    (item, index) => index > parentIndex && !(item.kind === "tool" && item.parentCallId),
  );
  return end < 0 ? transcript.length : end;
}

function clearRunState(key: string, sessionRef: SessionRef, state: TimelineRuntimeState): void {
  clearActiveAssistantMessage(state.activeAssistantMessageBySession, sessionRef);
  state.pendingAssistantMessageBySession.delete(key);
  state.runningSinceBySession.delete(key);
  state.runMetricsBySession.delete(key);
}

/** Whether a finished step certainly ran: it was not held back, and it reported back. */
function ran(output: unknown): boolean {
  return !wasHeldBack(output) && !isUnreported(output);
}

/** A row's words, in the past tense only for a step that ran. "Read" is the same in both. */
function toolLabel(toolName: string, input: unknown, ran: boolean): string {
  const detail = toolInputSummary(input);
  if (toolName === createChildThreadToolName) {
    const words = ran ? "Started child thread" : "Start child thread";
    return detail ? `${words}: ${detail}` : words;
  }
  if (toolName === listThreadsToolName) {
    return ran ? "Listed threads" : "List threads";
  }
  if (toolName === readThreadToolName) {
    return detail ? `Read thread: ${detail}` : "Read thread";
  }
  if (toolName === sendMessageToThreadToolName) {
    const words = ran ? "Sent message to thread" : "Send message to thread";
    return detail ? `${words}: ${detail}` : words;
  }
  if (toolName === archiveChildThreadsToolName) {
    return ran ? "Archived child threads" : "Archive child threads";
  }
  if (looksLikeSearch(toolName, input)) {
    const verb = ran ? "Searched" : "Search";
    return detail ? `${verb} ${detail}` : `${verb} with ${toolName}`;
  }
  if (looksLikeFileExplore(toolName, input)) {
    if (toolName.toLowerCase() === "read") {
      return detail ? `Read ${detail}` : "Read a file";
    }
    const verb = ran ? "Explored" : "Explore";
    return detail ? `${verb} ${detail}` : `${verb} files with ${toolName}`;
  }
  const verb = ran ? "Ran" : "Run";
  return detail ? `${verb} ${toolName}: ${detail}` : `${verb} ${toolName}`;
}

function progressLabel(progress: number | undefined): string | undefined {
  if (progress === undefined) {
    return undefined;
  }
  if (progress <= 1) {
    return `${Math.round(progress * 100)}%`;
  }
  return String(progress);
}

function detailFromOutput(output: unknown, toolName: string | undefined): string | undefined {
  if (isRecord(output)) {
    const directError =
      stringProperty(output, "error") ??
      stringProperty(output, "message") ??
      stringProperty(output, "stderr");
    if (directError) {
      return summarizeToolDetail(directError);
    }
  }
  if (isRecord(output) && Array.isArray(output.content)) {
    const texts = output.content.flatMap((part) =>
      isRecord(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : [],
    );
    // The driver speaks first. Later text is for the model and stays in the full result.
    if (toolName && builtInScreenTool(toolName) !== undefined && texts[0] !== undefined) {
      return summarizeToolDetail(texts[0]);
    }
    const text = texts.join("\n").trim();
    if (text) {
      return summarizeToolDetail(text);
    }
    // The row shows a tool's images itself, so the detail names them rather than dump their data.
    const images = output.content.flatMap((part) =>
      isRecord(part) && part.type === "image"
        ? [`[${stringProperty(part, "mimeType") ?? "image"} image]`]
        : [],
    );
    if (images.length > 0) {
      return summarizeToolDetail(images.join(" "));
    }
  }
  if (typeof output === "string") {
    return summarizeToolDetail(output);
  }
  if (output === undefined || output === null) {
    return undefined;
  }
  return truncate(JSON.stringify(output));
}

function looksLikeSearch(toolName: string, input: unknown): boolean {
  if (toolName.toLowerCase().includes("search")) {
    return true;
  }
  return typeof input === "string" && /https?:\/\/|site:|query|search/i.test(input);
}

function looksLikeFileExplore(toolName: string, input: unknown): boolean {
  if (/(read|glob|ls|list|open)/i.test(toolName)) {
    return true;
  }
  return typeof input === "string" && /\/|\.md|\.ts|file/i.test(input);
}

function summaryLabel(metrics: RunMetrics): string | undefined {
  if (metrics.screenCount && metrics.screenCount === metrics.toolCount) {
    return `${metrics.screenCount} screen step${metrics.screenCount === 1 ? "" : "s"}`;
  }
  const parts: string[] = [];
  if (metrics.fileCount > 0) {
    parts.push(`Explored ${metrics.fileCount} file${metrics.fileCount === 1 ? "" : "s"}`);
  }
  if (metrics.searchCount > 0) {
    parts.push(`${metrics.searchCount} search${metrics.searchCount === 1 ? "" : "es"}`);
  }
  if (parts.length === 0 && metrics.toolCount > 0) {
    parts.push(`Used ${metrics.toolCount} tool${metrics.toolCount === 1 ? "" : "s"}`);
  }
  return parts.length > 0 ? parts.join(", ") : undefined;
}

function workedForLabel(startedAt: string, endedAt: string): string {
  return `Worked for ${formatElapsedDuration(startedAt, endedAt)}`;
}

function relativeDetail(timestamp: string): string {
  return new Date(timestamp).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function summarizeToolDetail(value: string): string {
  return truncate(value);
}

function latestErrorToolDetail(
  transcript: readonly TranscriptMessage[],
  runStartedAt: string,
): string | undefined {
  const runStartedAtMs = Date.parse(runStartedAt);
  for (let index = transcript.length - 1; index >= 0; index -= 1) {
    const item = transcript[index];
    if (!item) {
      continue;
    }
    if (Number.isFinite(runStartedAtMs) && Date.parse(item.createdAt) < runStartedAtMs) {
      break;
    }
    if (item.kind === "tool" && item.status === "error" && item.detail) {
      return item.detail;
    }
  }
  return undefined;
}

function clearerRunFailureLabel(message: string, latestToolError: string | undefined): string {
  if (!latestToolError) {
    return message;
  }
  const normalized = message.trim().toLowerCase();
  if (
    normalized === "terminated" ||
    normalized === "failed" ||
    normalized === "error" ||
    normalized === "run failed"
  ) {
    return latestToolError;
  }
  return message;
}

function stringProperty(
  record: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
