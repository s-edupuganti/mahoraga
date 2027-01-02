import { expect, test } from "@playwright/test";
import {
  sessionKey,
  type SessionDriver,
  type SessionQueuedMessage,
  type SessionRef,
} from "@pi-gui/session-driver";
import type { DesktopAppState } from "../../contracts/desktop-state";
import { mergeQueuedComposerMessages } from "../../electron/application/app-store-utils";
import { createConversationOwner } from "../../electron/conversation/app-store-composer";

const first = { workspaceId: "work", sessionId: "first" };
const other = { workspaceId: "work", sessionId: "other" };
const request = 'Save "Hello World!" in a new plain-text document.';
type Host = Parameters<typeof createConversationOwner>[0];

function fixture(status: "idle" | "running") {
  const state: Host["conversationState"] = {
    transcriptCache: new Map(),
    activeAssistantMessageBySession: new Map(),
    boxChangesBySession: new Map(),
    messagesOnTheirWay: new Set(),
    rowsOnTheirWay: new Set(),
    composerAttachmentsBySession: new Map(),
    composerDraftsBySession: new Map(),
    sessionCommandsBySession: new Map(),
    sessionConfigBySession: new Map(),
    sessionErrorsBySession: new Map(),
    loadedTranscriptKeys: new Set(),
  };
  const queues = new Map<string, ReturnType<Host["getQueuedComposerMessages"]>>();
  const edits = new Map<string, ReturnType<Host["getQueuedComposerEditState"]>>();
  const sends: Parameters<SessionDriver["sendUserMessage"]>[] = [];
  /** What waits in a thread after each change. */
  const updates: [SessionRef, readonly SessionQueuedMessage[]][] = [];
  const rows = (ref: SessionRef) => state.transcriptCache.get(sessionKey(ref)) ?? [];
  const queue = (ref: SessionRef) => queues.get(sessionKey(ref)) ?? [];
  const driver: Pick<
    SessionDriver,
    "sendUserMessage" | "changeQueuedMessages" | "holdQueuedMessage"
  > = {
    async sendUserMessage(ref, { onKept, ...message }) {
      sends.push(structuredClone([ref, message]));
      await onKept?.(() => undefined);
    },
    async changeQueuedMessages(ref, change) {
      const messages = change(queue(ref));
      updates.push(structuredClone([ref, messages]));
      queues.set(sessionKey(ref), mergeQueuedComposerMessages(queue(ref), messages));
    },
    async holdQueuedMessage(ref, messageId) {
      return queue(ref).find(({ id }) => id === messageId);
    },
  };
  const host: Partial<Omit<Host, "driver">> & { driver: typeof driver } = {
    driver,
    conversationState: state,
    initialize: async () => {},
    ensureSessionReady: async () => {},
    newsShown: async () => {},
    sessionFromState: () => ({ status, title: "Document", updatedAt: "2026-01-01T00:00:00Z" }),
    runtimeForWorkspace: () => undefined,
    recordUserMessageRecency: () => true,
    publishSelectedTranscriptFor: () => {},
    isSelectedSession: () => true,
    clearConversationError: () => {},
    hasOtherWindows: () => false,
    schedulePersistUiState: () => {},
    persistComposerAttachments: async () => {},
    setComposerDraftForSession: (ref, text) => {
      state.composerDraftsBySession.set(sessionKey(ref), text);
    },
    getQueuedComposerMessages: queue,
    getQueuedComposerEditState: (ref) => edits.get(sessionKey(ref)),
    setQueuedComposerEditState: (ref, edit) => {
      edits.set(sessionKey(ref), edit);
    },
    emit: () => ({}) as DesktopAppState,
    refreshState: async () => ({}) as DesktopAppState,
    withSessionError: async (_ref, error) => {
      throw error;
    },
  };
  return { owner: createConversationOwner(host as Host), driver, sends, updates, rows, queue };
}

test("identical immediate requests reach the driver once per submission on their own thread", async () => {
  const { owner, sends, updates, rows } = fixture("idle");
  await owner.submitComposer(first, request);
  expect(sends).toHaveLength(1);
  const background = await owner.deliverBackgroundInstruction(first, request);
  expect(sends).toHaveLength(2);
  await owner.submitComposer(other, request);
  await owner.deliverBackgroundInstruction(other, request);
  await owner.submitComposer(first, request);

  expect(sends.map(([ref]) => ref)).toEqual([first, first, other, other, first]);
  for (const [, input] of sends) expect(input).toMatchObject({ text: request, attachments: [] });
  expect(updates).toHaveLength(0);
  expect(rows(first)).toHaveLength(3);
  expect(rows(other)).toHaveLength(2);
  expect(rows(first)[1]?.id).toBe(background);
  expect(new Set([...rows(first), ...rows(other)].map((row) => row.id)).size).toBe(5);
});

test("an optimistic row can precede a refused send and rollback removes only that row", async () => {
  const { owner, driver, sends, rows } = fixture("idle");
  await owner.submitComposer(first, request);
  const original = rows(first)[0]!;
  const record = driver.sendUserMessage;
  driver.sendUserMessage = async (...args) => {
    await record(...args);
    expect(rows(first)).toHaveLength(2);
    expect(rows(first)[1]?.id).not.toBe(original.id);
    throw new Error("Synthetic refusal");
  };
  await expect(
    owner.deliverBackgroundInstruction(first, request, { rollbackOnError: true }),
  ).rejects.toThrow("Synthetic refusal");
  expect(rows(first)).toEqual([original]);
  expect(sends).toHaveLength(2);
});

// These are the changes handed to the driver. Draining Pi's queue is separate.
test("edits and cancellation target one queued submission even when the other texts match", async () => {
  const { owner, sends, updates, queue } = fixture("running");
  await owner.submitComposer(first, request);
  await owner.deliverBackgroundInstruction(first, request);
  await owner.submitComposer(first, request);
  await owner.submitComposer(other, request);
  await owner.deliverBackgroundInstruction(other, request);
  const typed = queue(first)[0]!;
  const background = queue(first)[1]!;
  const repeat = queue(first)[2]!;
  const elsewhere = structuredClone(queue(other));
  const initial = [...queue(first), ...elsewhere];
  const ids = initial.map((message) => message.id);
  expect(new Set(ids).size).toBe(5);
  for (const message of initial) {
    expect(message).toMatchObject({ text: request, mode: "followUp" });
  }

  await owner.editQueuedComposerMessage(first, typed.id);
  await owner.cancelQueuedComposerEdit(first);
  expect(updates).toHaveLength(5);
  await owner.editQueuedComposerMessage(first, typed.id);
  await owner.submitComposer(first, "Change the destination.", { editing: typed.id });
  expect(queue(first)[0]).toMatchObject({ id: typed.id, text: "Change the destination." });
  await owner.removeQueuedComposerMessage(first, typed.id);
  expect(queue(first)).toEqual([background, repeat]);
  await owner.removeQueuedComposerMessage(first, background.id);
  // A cancelled or foreign ID must not turn the next submission into
  // an edit of the remaining follow-up.
  for (const id of [typed.id, elsewhere[0]!.id]) {
    await expect(owner.editQueuedComposerMessage(first, id)).rejects.toMatch("being sent");
  }
  await owner.submitComposer(first, request);
  const next = queue(first)[1]!;
  expect(ids).not.toContain(next.id);
  expect(next).toMatchObject({ text: request, mode: "followUp" });
  expect(queue(first)).toEqual([repeat, next]);
  expect(queue(other)).toEqual(elsewhere);
  expect(sends).toHaveLength(0);
  expect(updates.map(([ref, messages]) => [ref, messages.map((message) => message.id)])).toEqual([
    [first, [typed.id]],
    [first, [typed.id, background.id]],
    [first, [typed.id, background.id, repeat.id]],
    [other, [elsewhere[0]!.id]],
    [other, elsewhere.map((message) => message.id)],
    [first, [typed.id, background.id, repeat.id]],
    [first, [background.id, repeat.id]],
    [first, [repeat.id]],
    [first, [repeat.id, next.id]],
  ]);
});
