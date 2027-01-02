import { expect, test } from "@playwright/test";
import {
  createConversationOwner,
  NOT_STOPPED,
} from "../../electron/conversation/app-store-composer";
import { NEW_THREAD_PLACEHOLDER_TITLE } from "../../electron/conversation/thread-title-constants";
import { createWorkspaceOwner } from "../../electron/workspace/app-store-workspace";
import type { RefreshStateOptions } from "../../electron/application/refresh-state-options";

const shown = { workspaceId: "w", sessionId: "shown" };
const other = { workspaceId: "w", sessionId: "other" };

/**
 * Two threads that each have a message above their box. The window shows the first. `whileWorking`
 * runs while the app waits for the driver.
 */
function fixture(
  status: "idle" | "running",
  whileWorking?: () => unknown,
  whileOpening?: () => unknown,
) {
  const errors = new Map<string, string>([
    ["w:shown", "Not stopped."],
    ["w:other", "Not sent."],
  ]);
  const told: string[] = [];
  let lastError = errors.get("w:shown");
  const edits = new Map<string, unknown>();
  const publish = () => {
    lastError = errors.get("w:shown");
    return {};
  };
  /** The app says this in the thread. */
  const say = (thread: typeof shown, text: string) => {
    errors.set(`w:${thread.sessionId}`, text);
    if (thread.sessionId === shown.sessionId) lastError = text;
  };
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
        await whileWorking?.();
      },
      changeQueuedMessages: async (
        _ref: unknown,
        change: (waiting: readonly unknown[]) => readonly unknown[],
      ) => {
        told.push(`${change([{ id: "waiting", text: "Wait" }]).length} waiting`);
        whileWorking?.();
      },
      cancelCurrentRun: async () => {
        whileWorking?.();
        return true;
      },
      holdQueuedMessage: async (_ref: unknown, id: string) => {
        whileWorking?.();
        return { id, text: "Wait", mode: "followUp", createdAt: "", updatedAt: "" };
      },
    },
    runtimeForWorkspace: () => undefined,
    isSelectedSession: ({ sessionId }: typeof shown) => sessionId === shown.sessionId,
    clearConversationError: () => {
      errors.delete("w:shown");
      lastError = undefined;
    },
    sessionFromState: () => ({ status, title: "", updatedAt: "" }),
    ensureSessionReady: async () => whileOpening?.(),
    newsShown: async () => undefined,
    persistComposerAttachments: async () => undefined,
    getLearnedRuntimeCommandCompatibility: () => undefined,
    beginRuntimeCommandExecution: () => undefined,
    finishRuntimeCommandExecution: () => undefined,
    refreshSessionCommandsFor: async () => undefined,
    setComposerDraftForSession: () => undefined,
    hasOtherWindows: () => false,
    getQueuedComposerMessages: () => [],
    getQueuedComposerEditState: ({ sessionId }: typeof shown) => edits.get(sessionId),
    setQueuedComposerEditState: ({ sessionId }: typeof shown, edit: unknown) =>
      edits.set(sessionId, edit),
    recordUserMessageRecency: () => true,
    publishSelectedTranscriptFor: () => undefined,
    schedulePersistUiState: () => undefined,
    // A window is given what the app says in its thread each time.
    emit: publish,
    // As the app does it: of the thread in view, whichever had the change.
    refreshState: async ({ clearLastError }: RefreshStateOptions) => {
      if (clearLastError) errors.delete("w:shown");
      lastError = errors.get("w:shown");
      return {};
    },
    withSessionError: async (_ref: unknown, error: unknown) => {
      throw error;
    },
  } as never);
  return {
    owner,
    errors,
    told,
    say,
    inSight: () => lastError,
    end: () => (status = "idle"),
    publish,
    startEdit: ({ sessionId }: typeof shown) =>
      edits.set(sessionId, { messageId: "waiting", restoreDraft: "", restoreAttachments: [] }),
  };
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
  for (const change of [
    "removeQueuedComposerMessage",
    "steerQueuedComposerMessage",
    "editQueuedComposerMessage",
  ] as const) {
    const { owner, errors } = fixture("running");
    await owner[change](other, "waiting");
    expect([...errors]).toEqual([["w:shown", "Not stopped."]]);
    await owner[change](shown, "waiting");
    expect([...errors]).toEqual([]);
  }
});

type Act = (owner: ReturnType<typeof fixture>["owner"], thread: typeof shown) => Promise<unknown>;
const ACTIONS = {
  edit: (owner, thread) => owner.editQueuedComposerMessage(thread, "waiting"),
  remove: (owner, thread) => owner.removeQueuedComposerMessage(thread, "waiting"),
  steer: (owner, thread) => owner.steerQueuedComposerMessage(thread, "waiting"),
  stop: (owner, thread) => owner.cancelCurrentRun(thread, "run", "Too late."),
  "send to wait": (owner, thread) => owner.submitComposer(thread, "Go on"),
  "typed command": (owner, thread) => owner.submitComposer(thread, "/go"),
} satisfies Record<string, Act>;

for (const [name, act] of Object.entries(ACTIONS)) {
  for (const thread of [shown, other]) {
    test(`what comes up while the driver is at a ${name} in the thread ${thread === shown ? "in view" : "not in view"} is still there after that`, async () => {
      const key = `w:${thread.sessionId}`;
      const was = fixture("running").errors.get(key)!;
      // Also if it says the same as what was there when the person did it.
      for (const newer of ["Not stopped, the second.", was]) {
        const { owner, errors, say, inSight } = fixture("running", () => say(thread, newer));
        await act(owner, thread);
        expect(errors.get(key)).toBe(newer);
        expect(inSight()).toBe(thread === shown ? newer : "Not stopped.");
      }
      // And nothing that came up leaves nothing.
      const { owner, errors } = fixture("running");
      await act(owner, thread);
      expect([...errors.keys()]).toEqual([thread === shown ? "w:other" : "w:shown"]);
    });
  }
}

test("what comes up while a thread opens for a message, or works on it, is still there", async () => {
  const comesUp = (): unknown => errors.set("w:shown", "Not stopped, the second.");
  let { owner, errors } = fixture("idle", comesUp);
  await owner.submitComposer(shown, "Go on");
  expect(errors.get("w:shown")).toBe("Not stopped, the second.");
  ({ owner, errors } = fixture("idle", undefined, comesUp));
  await owner.submitComposer(shown, "Go on");
  expect(errors.get("w:shown")).toBe("Not stopped, the second.");
});

for (const name of ["remove", "edit"] as const)
  test(`a ${name} that fails leaves what the app says`, async () => {
    const fail = () => {
      throw new Error("The thread cannot be opened.");
    };
    const { owner, errors, inSight, publish } = fixture("running", () => {
      // Something else in the app changes meanwhile, and the window is told.
      publish();
      fail();
    });
    await expect(ACTIONS[name](owner, shown)).rejects.toThrow();
    expect(errors.get("w:shown")).toBe("Not stopped.");
    expect(inSight()).toBe("Not stopped.");

    const newer = fixture("running", () => {
      newer.errors.set("w:shown", "Not stopped, the second.");
      fail();
    });
    await expect(ACTIONS[name](newer.owner, shown)).rejects.toThrow();
    expect(newer.errors.get("w:shown")).toBe("Not stopped, the second.");
  });

for (const thread of [shown, other])
  test(`a remove that fails while the message is edited in the thread ${thread === shown ? "in view" : "not in view"} leaves what the window shows`, async () => {
    const { owner, errors, inSight, startEdit } = fixture("running", () => {
      throw new Error("The thread cannot be opened.");
    });
    const before = [...errors];
    startEdit(thread);
    await expect(ACTIONS.remove(owner, thread)).rejects.toThrow();
    expect(new Map(errors)).toEqual(new Map(before));
    expect(inSight()).toBe("Not stopped.");
  });

test("that a Stop came too late is not said again after an action that failed, if its run has ended", async () => {
  for (const ended of [false, true]) {
    const { owner, errors, say, end } = fixture("running", () => {
      if (ended) end();
      throw new Error("The thread cannot be opened.");
    });
    say(shown, NOT_STOPPED);
    await expect(ACTIONS.remove(owner, shown)).rejects.toThrow();
    expect(errors.get("w:shown")).toBe(ended ? undefined : NOT_STOPPED);
  }
});

test("typing takes away the message of the thread it was typed in, also when the window went on", async () => {
  const { owner, errors, inSight } = fixture("idle");
  await owner.updateComposerDraft(other, "G");
  expect([...errors]).toEqual([["w:shown", "Not stopped."]]);
  expect(inSight()).toBe("Not stopped.");
  await owner.updateComposerDraft(shown, "G");
  expect([...errors]).toEqual([]);
  expect(inSight()).toBeUndefined();
});

test("what comes up while a message waits for the turn that is just starting is still there", async () => {
  const { owner, errors, told, say } = fixture("idle", async () => {
    // It is sent while the first one is still on its way, and has to wait for that.
    if (told.length > 1) return;
    second = owner.submitComposer(shown, "And this");
    await new Promise(setImmediate);
    say(shown, "About the first");
  });
  let second: Promise<unknown> | undefined;
  await owner.submitComposer(shown, "Go on");
  await second;
  expect(told).toEqual(["Go on", "And this"]);
  expect(errors.get("w:shown")).toBe("About the first");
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
