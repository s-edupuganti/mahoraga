import { expect, test } from "@playwright/test";
import type { SessionQueuedMessage } from "@pi-gui/session-driver";
import {
  acceptComposerAttachments,
  attachmentsWithRoom,
  COMPOSER_IMAGE_MAX_BYTES,
} from "../../contracts/composer-attachments";
import { withReturnedText } from "../../contracts/composer-commands";
import type { ComposerAttachment, QueuedComposerMessage } from "../../contracts/desktop-state";
import { createConversationOwner } from "../../electron/conversation/app-store-composer";

const sessionRef = { workspaceId: "workspace", sessionId: "session" };
const key = "workspace:session";

const picture = (id: string, bytes = 3): ComposerAttachment => ({
  id,
  kind: "image",
  name: `${id}.png`,
  mimeType: "image/png",
  data: Buffer.alloc(bytes).toString("base64"),
});
const note: ComposerAttachment = {
  id: "note",
  kind: "file",
  name: "note.txt",
  mimeType: "text/plain",
  fsPath: "/note.txt",
};
const ids = (attachments: readonly { readonly id: string }[]) => attachments.map(({ id }) => id);

/** A thread's box in the main process. Each `on` runs while the app waits for that. */
function box(on: {
  readonly opening?: () => void;
  readonly sending?: () => void;
  readonly queueing?: () => void;
  readonly saving?: () => void;
  readonly telling?: () => void;
  readonly status?: "idle" | "running";
  readonly waiting?: readonly QueuedComposerMessage[];
}) {
  const drafts = new Map<string, string>();
  const attachments = new Map<string, ComposerAttachment[]>();
  const saved: string[][] = [];
  const queued: string[][] = [];
  let editing: { readonly messageId: string } | undefined;
  const owner = createConversationOwner({
    initialize: async () => undefined,
    conversationState: {
      activeAssistantMessageBySession: new Map(),
      composerAttachmentsBySession: attachments,
      composerDraftsBySession: drafts,
      loadedTranscriptKeys: new Set(),
      sessionCommandsBySession: new Map([[key, [{ name: "terminal", source: "extension" }]]]),
      sessionConfigBySession: new Map(),
      sessionErrorsBySession: new Map(),
      transcriptCache: new Map(),
    },
    driver: {
      sendUserMessage: async () => on.sending?.(),
      replaceQueuedMessages: async (_ref: unknown, messages: readonly SessionQueuedMessage[]) => {
        queued.push(messages.map(({ text }) => text));
        on.queueing?.();
      },
    },
    runtimeForWorkspace: () => undefined,
    sessionFromState: () => ({ status: on.status ?? "idle", title: "", updatedAt: "" }),
    ensureSessionReady: async () => on.opening?.(),
    persistComposerAttachments: async (_key: string, all: readonly ComposerAttachment[]) => {
      saved.push(ids(all));
      on.saving?.();
    },
    withSessionError: async () => {
      on.telling?.();
      return {};
    },
    getLearnedRuntimeCommandCompatibility: () => ({ status: "terminal-only", message: "No" }),
    setComposerDraftForSession: (_ref: unknown, draft: string) => drafts.set(key, draft),
    getQueuedComposerMessages: () => on.waiting ?? [],
    getQueuedComposerEditState: () => editing,
    setQueuedComposerEditState: (_ref: unknown, state: typeof editing) => (editing = state),
    recordUserMessageRecency: () => true,
    publishSelectedTranscriptFor: () => undefined,
    publishComposerAttachments: () => undefined,
    schedulePersistUiState: () => undefined,
    refreshState: async () => ({}),
    emit: () => ({}),
  } as never);
  return {
    owner,
    drafts,
    attachments,
    saved,
    queued,
    edit: (messageId: string) => (editing = { messageId }),
    editing: () => editing,
  };
}

const fail = () => {
  throw new Error("no room");
};

test("a message that comes back goes before what was written since, once", () => {
  expect(withReturnedText("Second", "")).toBe("Second");
  expect(withReturnedText("Second", "Later")).toBe("Second\n\nLater");
  expect(withReturnedText("Second", "Second\n\nLater")).toBe("Second\n\nLater");
  expect(withReturnedText("Second", "Second")).toBe("Second");
  expect(withReturnedText("Second", "Second thoughts")).toBe("Second\n\nSecond thoughts");
  expect(withReturnedText("", "Later")).toBe("Later");
});

test("pictures that are too much together wait, and files always fit", () => {
  const big = ["a", "b", "c", "d"].map((id) => picture(id, COMPOSER_IMAGE_MAX_BYTES));
  const all = [...big, note, picture("small")];
  const { inBox, waiting } = attachmentsWithRoom(all);
  expect(ids(inBox)).toEqual(["a", "b", "c", "note"]);
  expect(ids(waiting)).toEqual(["d", "small"]);
  expect(ids(attachmentsWithRoom(all.slice(1)).waiting)).toEqual(["small"]);
  expect(acceptComposerAttachments(all, [note]).ok).toBe(true);
  expect(acceptComposerAttachments(all, [picture("more")]).ok).toBe(false);
});

for (const moment of ["saving", "telling"] as const)
  test(`a box saved without the message that comes back does not replace it while ${moment}`, async () => {
    let failed = false;
    const thread = box({
      sending: () => {
        failed = true;
        fail();
      },
      [moment]: () => {
        if (failed) thread.drafts.set(key, "Later");
      },
    });
    thread.attachments.set(key, [picture("a")]);
    expect(await thread.owner.submitComposer(sessionRef, "Second")).toMatchObject({
      notSent: true,
    });
    expect(thread.drafts.get(key)).toBe("Second\n\nLater");
    expect(ids(thread.attachments.get(key)!)).toEqual(["a"]);
  });

test("what is written and attached while the thread is still opening stays in the box", async () => {
  const thread = box({
    opening: () => {
      thread.drafts.set(key, "Later");
      thread.attachments.set(key, [...thread.attachments.get(key)!, picture("b")]);
    },
  });
  thread.drafts.set(key, "Second");
  thread.attachments.set(key, [picture("a")]);
  expect(await thread.owner.submitComposer(sessionRef, "Second")).not.toHaveProperty("notSent");
  expect(thread.drafts.get(key)).toBe("Later");
  expect(ids(thread.attachments.get(key)!)).toEqual(["b"]);
  expect(thread.saved.at(-1)).toEqual(["b"]);
});

test("a picture added while a message is put in the queue is saved", async () => {
  const thread = box({
    status: "running",
    queueing: () => {
      thread.attachments.set(key, [...thread.attachments.get(key)!, picture("b")]);
    },
  });
  thread.attachments.set(key, [picture("a")]);
  await thread.owner.submitComposer(sessionRef, "Second");
  expect(thread.queued).toEqual([["Second"]]);
  expect(thread.saved.at(-1)).toEqual(["b"]);
});

test("a removed picture is not read again from the disk when that could not be saved", async () => {
  const thread = box({ saving: fail });
  thread.attachments.set(key, [picture("a")]);
  await expect(thread.owner.removeComposerAttachment(sessionRef, "a")).rejects.toThrow("no room");
  expect(thread.attachments.get(key)).toEqual([]);
});

test("a command that does not run here leaves the pictures that wait", async () => {
  const thread = box({});
  const all = ["a", "b", "c", "d"].map((id) => picture(id, COMPOSER_IMAGE_MAX_BYTES));
  thread.attachments.set(key, all);
  expect(await thread.owner.submitComposer(sessionRef, "/terminal")).toMatchObject({
    notSent: true,
  });
  expect(ids(thread.attachments.get(key)!)).toEqual(["a", "b", "c", "d"]);
  expect(thread.drafts.get(key)).toBe("/terminal");
});

test("an incomplete command is still there after its error", async () => {
  const thread = box({});
  expect(await thread.owner.submitComposer(sessionRef, "/name")).toMatchObject({ notSent: true });
});

test("an agent's message does not replace the waiting one that a person is changing", async () => {
  const waiting: QueuedComposerMessage = {
    id: "waiting",
    text: "Mine",
    mode: "followUp",
    attachments: [],
    createdAt: "",
    updatedAt: "",
  };
  const thread = box({ status: "running", waiting: [waiting] });
  thread.edit("waiting");
  await thread.owner.submitComposerToSession(sessionRef, "From an agent", [], {
    allowCommands: false,
  });
  expect(thread.queued).toEqual([["Mine", "From an agent"]]);
  expect(thread.editing()).toEqual({ messageId: "waiting" });
  await thread.owner.submitComposer(sessionRef, "Mine, changed");
  expect(thread.queued.at(-1)).toEqual(["Mine, changed"]);
  expect(thread.editing()).toBeUndefined();
});
