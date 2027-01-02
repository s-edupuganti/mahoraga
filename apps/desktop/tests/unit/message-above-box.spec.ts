import { expect, test } from "@playwright/test";
import { createConversationOwner } from "../../electron/conversation/app-store-composer";
import { NEW_THREAD_PLACEHOLDER_TITLE } from "../../electron/conversation/thread-title-constants";
import { createWorkspaceOwner } from "../../electron/workspace/app-store-workspace";
import type { RefreshStateOptions } from "../../electron/application/refresh-state-options";

const shown = { workspaceId: "w", sessionId: "shown" };
const other = { workspaceId: "w", sessionId: "other" };

/** Two threads that each have a message above their box. The window shows the first. */
function fixture(status: "idle" | "running", whileWorking?: () => unknown) {
  const errors = new Map<string, string>([
    ["w:shown", "Not stopped."],
    ["w:other", "Not sent."],
  ]);
  const told: string[] = [];
  const owner = createConversationOwner({
    initialize: async () => undefined,
    conversationState: {
      activeAssistantMessageBySession: new Map(),
      boxChangesBySession: new Map(),
      composerAttachmentsBySession: new Map(),
      composerDraftsBySession: new Map(),
      loadedTranscriptKeys: new Set(),
      messagesOnTheirWay: new Set(),
      rowsOnTheirWay: new Set(),
      sessionCommandsBySession: new Map([
        ["w:shown", [{ name: "go", source: "extension" }]],
        ["w:other", [{ name: "go", source: "extension" }]],
      ]),
      sessionErrorsBySession: errors,
      transcriptCache: new Map(),
    },
    driver: {
      sendUserMessage: async (_ref: unknown, { text }: { readonly text: string }) => {
        told.push(text);
        whileWorking?.();
      },
      changeQueuedMessages: async (
        _ref: unknown,
        change: (waiting: readonly unknown[]) => readonly unknown[],
      ) => {
        told.push(`${change([{ id: "waiting", text: "Wait" }]).length} waiting`);
      },
    },
    runtimeForWorkspace: () => undefined,
    sessionFromState: () => ({ status, title: "", updatedAt: "" }),
    ensureSessionReady: async () => undefined,
    newsShown: async () => undefined,
    persistComposerAttachments: async () => undefined,
    getLearnedRuntimeCommandCompatibility: () => undefined,
    beginRuntimeCommandExecution: () => undefined,
    finishRuntimeCommandExecution: () => undefined,
    refreshSessionCommandsFor: async () => undefined,
    setComposerDraftForSession: () => undefined,
    hasOtherWindows: () => false,
    getQueuedComposerEditState: () => undefined,
    recordUserMessageRecency: () => true,
    publishSelectedTranscriptFor: () => undefined,
    schedulePersistUiState: () => undefined,
    emit: () => ({}),
    // As the app does it: of the thread in view, whichever had the change.
    refreshState: async ({ clearLastError }: RefreshStateOptions) => {
      if (clearLastError) errors.delete("w:shown");
      return {};
    },
    withSessionError: async (_ref: unknown, error: unknown) => {
      throw error;
    },
  } as never);
  return { owner, errors, told };
}

for (const status of ["idle", "running"] as const) {
  test(`what an agent or a schedule writes into ${status} threads leaves the messages above the box`, async () => {
    const { owner, errors, told } = fixture(status);
    const before = [...errors];
    for (const thread of [shown, other]) {
      await owner.deliverBackgroundInstruction(thread, "Go on");
      await owner.submitComposerToSession(thread, "Go on", [], {
        allowCommands: false,
        leaveBox: true,
      });
    }
    expect(told).toHaveLength(4);
    expect([...errors]).toEqual(before);
  });

  test(`what a person sends in ${status} threads takes away the message of that thread only`, async () => {
    for (const text of ["Go on", "/go"]) {
      const { owner, errors } = fixture(status);
      await owner.submitComposer(other, text);
      expect([...errors]).toEqual([["w:shown", "Not stopped."]]);
      await owner.submitComposer(shown, text);
      expect([...errors]).toEqual([]);
    }
  });
}

test("what a person changes about waiting messages takes away the message of that thread only", async () => {
  for (const change of ["removeQueuedComposerMessage", "steerQueuedComposerMessage"] as const) {
    const { owner, errors } = fixture("running");
    await owner[change](other, "waiting");
    expect([...errors]).toEqual([["w:shown", "Not stopped."]]);
    await owner[change](shown, "waiting");
    expect([...errors]).toEqual([]);
  }
});

test("a message that comes up while a sent one is worked on is still there after that", async () => {
  const { owner, errors } = fixture("idle", (): unknown =>
    errors.set("w:shown", "Not stopped, the second."),
  );
  await owner.submitComposer(shown, "Go on");
  expect(errors.get("w:shown")).toBe("Not stopped, the second.");
});

test("the title that a new thread gets by itself leaves the message above the box", async () => {
  const title: string[] = [];
  const refreshes: RefreshStateOptions[] = [];
  let pending: unknown;
  let titled = () => {};
  const isTitled = new Promise<void>((resolve) => (titled = resolve));
  const owner = createWorkspaceOwner({
    initialize: async () => undefined,
    workspaceRefFromState: () => ({ workspaceId: "w", path: "/w" }),
    withErrorHandling: (work: () => unknown) => work(),
    resolveExtensionFlags: async () => ({ applied: {}, chosen: {} }),
    buildCreateSessionOptions: async () => undefined,
    driver: {
      createSession: async () => ({ ref: shown }),
      generateThreadTitle: async () => "A title",
      renameSession: async (_ref: unknown, name: string) => title.push(name),
    },
    seedSession: () => undefined,
    recordExtensionFlags: () => undefined,
    setActiveSession: () => undefined,
    setPendingAutoTitle: (_ref: unknown, each: unknown) => (pending = each),
    getPendingAutoTitle: () => pending,
    clearPendingAutoTitle: () => (pending = undefined),
    sessionFromState: () => ({ title: NEW_THREAD_PLACEHOLDER_TITLE }),
    sendMessageToSession: async () => undefined,
    refreshState: async (options: RefreshStateOptions = {}) => {
      refreshes.push(options);
      if (title.length > 0) titled();
      return {};
    },
  } as never);
  await owner.startThread({ rootWorkspaceId: "w", environment: "local", prompt: "Go on" });
  await isTitled;
  expect(title).toEqual(["A title"]);
  // A person starts the thread, and nobody asks for its title.
  expect(refreshes.map(({ clearLastError }) => clearLastError ?? false)).toEqual([true, false]);
});
