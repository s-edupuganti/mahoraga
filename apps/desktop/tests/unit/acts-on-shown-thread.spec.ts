import { expect, test } from "@playwright/test";
import { desktopIpc } from "../../contracts/ipc";
import { createConversationOwner } from "../../electron/conversation/app-store-composer";
import type { RegisterDesktopIpcOptions } from "../../electron/ipc/register-desktop-ipc";

/** What the page shows, while its window is at `other` already. */
const shown = { workspaceId: "w", sessionId: "shown" };
const other = { workspaceId: "w2", sessionId: "other" };
const note = {
  id: "a",
  kind: "file",
  name: "note.txt",
  mimeType: "text/plain",
  fsPath: "/note.txt",
};

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;

const handlers = new Map<string, Handler>();
const asked: unknown[][] = [];
const picks: unknown[] = [];

const owner = new Proxy(
  {},
  {
    get:
      (_, name) =>
      (...given: unknown[]) => {
        asked.push([name, ...given]);
        return Promise.resolve({});
      },
  },
);

const filesOf = (sessionId: string) => ({
  composerAttachments: [{ ...note, id: `of ${sessionId}` }],
});

test.beforeAll(() => {
  const loadedBefore = new Set(Object.keys(require.cache));
  const stubs = {
    electron: {
      ipcMain: {
        handle: (name: string, handler: Handler) => handlers.set(name, handler),
        on: () => undefined,
      },
    },
    // It can only be imported, and none of these actions use it.
    "@pi-gui/extension-ui/browser": {},
  };
  for (const [name, exports] of Object.entries(stubs)) {
    require.cache[require.resolve(name)] = { exports } as NodeJS.Module;
  }
  const { registerDesktopIpc } =
    require("../../electron/ipc/register-desktop-ipc") as typeof import("../../electron/ipc/register-desktop-ipc");
  for (const path of Object.keys(require.cache)) {
    if (!loadedBefore.has(path)) delete require.cache[path];
  }

  const act = (_window: unknown, action: () => Promise<unknown>) => action();
  registerDesktopIpc({
    windows: {
      windowForSender: () => ({}),
      viewForSender: () => ({
        selectedWorkspaceId: other.workspaceId,
        selectedSessionId: other.sessionId,
      }),
      targetForSender: () => other,
      stateForWindow: () => Promise.resolve(filesOf("other")),
      runStateAction: act,
      runImmediateStateAction: act,
    },
    owners: {
      state: {
        getStateForView: ({ selectedSessionId }: { selectedSessionId: string }) =>
          Promise.resolve(filesOf(selectedSessionId)),
      },
      conversation: new Proxy(owner, {
        get: (target, name): unknown =>
          name === "composerSubmitNeedsSenderView" ? () => false : Reflect.get(target, name),
      }),
      settings: owner,
      extensionViews: { subscribe: () => undefined },
    },
    capabilities: {
      pickComposerAttachments: (_window: unknown, existing: unknown) => {
        picks.push(existing);
        return Promise.resolve([note]);
      },
      validateComposerAttachments: (attachments: unknown) => attachments,
    },
  } as unknown as RegisterDesktopIpcOptions);
});

const press = async (channel: string, ...args: readonly unknown[]) => {
  asked.length = 0;
  await handlers.get(channel)!({ sender: {} }, ...args);
  return asked;
};

for (const [what, action, args] of [
  ["a message", "submitComposer", ["Hi", { deliverAs: undefined, editing: undefined }]],
  ["a message to wait", "submitComposer", ["Hi", { deliverAs: "followUp", editing: undefined }]],
  ["a change of a waiting message", "editQueuedComposerMessage", ["m"]],
  ["the end of such a change", "cancelQueuedComposerEdit", []],
  ["the removal of a waiting message", "removeQueuedComposerMessage", ["m"]],
  ["a waiting message sent at once", "steerQueuedComposerMessage", ["m"]],
  ["an added file", "addComposerAttachments", [[note]]],
  ["the removal of a file", "removeComposerAttachment", ["a"]],
] as const) {
  test(`${what} is for the thread that the page showed`, async () => {
    expect(await press(desktopIpc[action], shown, ...args)).toEqual([[action, shown, ...args]]);
  });
}

test("nothing that was loaded over the stand-ins stays for a later test file", () => {
  const left = Object.keys(require.cache).filter(
    (path) => path.includes("/electron/ipc/") || path.includes("extension-ui"),
  );
  expect(left).toEqual([]);
});

test("a picked file is for the thread that the page showed, and counts with the files there", async () => {
  expect(await press(desktopIpc.pickComposerAttachments, shown)).toEqual([
    ["addComposerAttachments", shown, [note]],
  ]);
  expect(picks).toEqual([filesOf("shown").composerAttachments]);
});

test("a file or a change for another thread leaves the error of the one in sight", async () => {
  let cleared = 0;
  const conversation = createConversationOwner({
    initialize: () => Promise.resolve(),
    driver: { holdQueuedMessage: () => Promise.resolve() },
    conversationState: {
      composerAttachmentsBySession: new Map(),
      sessionErrorsBySession: new Map(),
    },
    sessionFromState: () => ({ status: "running" }),
    isSelectedSession: ({ sessionId }: typeof shown) => sessionId === other.sessionId,
    clearConversationError: () => (cleared += 1),
    publishComposerAttachments: () => undefined,
    persistComposerAttachments: () => Promise.resolve(),
    setComposerDraftForSession: () => undefined,
    getQueuedComposerEditState: () => ({
      messageId: "m",
      restoreDraft: "",
      restoreAttachments: [],
    }),
    setQueuedComposerEditState: () => undefined,
    schedulePersistUiState: () => undefined,
    emit: () => ({}),
  } as never);
  const file = { ...note, kind: "file" } as const;
  for (const [thread, times] of [
    [shown, 0],
    [other, 2],
  ] as const) {
    await conversation.addComposerAttachments(thread, [file]);
    await conversation.cancelQueuedComposerEdit(thread);
    expect(cleared).toBe(times);
  }
});

test("an answer names its thread and its question, and the level is one for the whole app", async () => {
  const yes = { requestId: "q", confirmed: true };
  expect(await press(desktopIpc.respondToHostUiRequest, "w", "shown", yes)).toEqual([
    ["respondToHostUiRequest", shown, yes],
  ]);
  expect(await press(desktopIpc.setPermissionLevel, "look")).toEqual([
    ["setPermissionLevel", "look"],
  ]);
});
