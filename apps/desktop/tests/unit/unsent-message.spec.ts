import { expect, test } from "@playwright/test";
import type { SessionMessageInput, SessionQueuedMessage } from "@pi-gui/session-driver";
import {
  acceptComposerAttachments,
  attachmentsWithRoom,
  COMPOSER_IMAGE_MAX_BYTES,
} from "../../contracts/composer-attachments";
import { withBoxChange, withReturnedText } from "../../contracts/composer-commands";
import type {
  BoxChange,
  ComposerAttachment,
  TranscriptMessage,
} from "../../contracts/desktop-state";
import { createConversationOwner } from "../../electron/conversation/app-store-composer";
import { applyTimelineEvent } from "../../electron/conversation/app-store-timeline";
import type { QueuedComposerEditState } from "../../electron/conversation/session-state-map";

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
  /** Its history is shown already. */
  isLoaded?: boolean;
  readonly opening?: () => void | Promise<void>;
  readonly sending?: () => void | Promise<void>;
  readonly queueing?: () => void | Promise<void>;
  readonly holding?: () => void | Promise<void>;
  /** The app is not told of changes to what waits. */
  readonly untold?: boolean;
  /** Pi has the message that is on its way. */
  readonly begun?: boolean;
  readonly saving?: () => void | Promise<void>;
  readonly telling?: () => void | Promise<void>;
  readonly status?: "idle" | "running";
  /** The texts of the messages that wait. Each is also the name of its message. */
  readonly waiting?: readonly string[];
}) {
  const drafts = new Map<string, string>();
  const attachments = new Map<string, ComposerAttachment[]>();
  const changes = new Map<string, readonly BoxChange[]>();
  const transcripts = new Map<string, readonly TranscriptMessage[]>();
  const rowsOnTheirWay = new Set<string>();
  const saved: string[][] = [];
  const kept: string[] = [];
  let waiting: readonly SessionQueuedMessage[] = (on.waiting ?? []).map((text) => ({
    id: text,
    text,
    mode: "followUp",
    createdAt: "",
    updatedAt: "",
  }));
  const atFirst = waiting;
  const shown: string[] = [];
  let editing: QueuedComposerEditState | undefined;
  const owner = createConversationOwner({
    initialize: async () => undefined,
    conversationState: {
      activeAssistantMessageBySession: new Map(),
      composerAttachmentsBySession: attachments,
      composerDraftsBySession: drafts,
      loadedTranscriptKeys: new Set(on.isLoaded ? [key] : []),
      boxChangesBySession: changes,
      messagesOnTheirWay: new Set(),
      rowsOnTheirWay,
      sessionCommandsBySession: new Map([
        [key, ["terminal", "broken"].map((name) => ({ name, source: "extension" }))],
      ]),
      sessionConfigBySession: new Map(),
      sessionErrorsBySession: new Map(),
      transcriptCache: transcripts,
    },
    driver: {
      stopSending: () => new Set(on.begun ? [key] : []),
      sendUserMessage: async (_ref: unknown, { onKept }: SessionMessageInput) => {
        kept.push("kept");
        await onKept?.(() => kept.push("forgotten"));
        kept.push("sent");
        await on.sending?.();
      },
      holdQueuedMessage: async (_ref: unknown, messageId: string, held: boolean) => {
        if (on.holding) await on.holding();
        waiting = waiting.map(({ held: before, ...message }) =>
          (message.id === messageId ? held : before) ? { ...message, held: true } : message,
        );
        return waiting.find(({ id }) => id === messageId);
      },
      changeQueuedMessages: async (
        _ref: unknown,
        change: (all: readonly SessionQueuedMessage[]) => readonly SessionQueuedMessage[],
      ) => {
        if (on.queueing) await on.queueing();
        waiting = change(waiting);
      },
    },
    runtimeForWorkspace: () => undefined,
    sessionFromState: () => ({ status: on.status ?? "idle", title: "", updatedAt: "" }),
    ensureSessionReady: async () => on.opening?.(),
    newsShown: async () => undefined,
    persistComposerAttachments: async (_key: string, all: readonly ComposerAttachment[]) => {
      saved.push(ids(all));
      kept.push(drafts.get(key) || ids(all).length > 0 ? "box saved" : "empty box saved");
      await on.saving?.();
    },
    withSessionError: async () => {
      await on.telling?.();
      return {};
    },
    getLearnedRuntimeCommandCompatibility: (_id: string, { name }: { readonly name: string }) =>
      name === "terminal" ? { status: "terminal-only", message: "No" } : undefined,
    beginRuntimeCommandExecution: () => undefined,
    finishRuntimeCommandExecution: () => undefined,
    setComposerDraftForSession: (_ref: unknown, draft: string) => {
      drafts.set(key, draft);
      shown.push(draft);
    },
    isSelectedSession: () => true,
    clearConversationError: () => undefined,
    hasOtherWindows: () => false,
    getQueuedComposerMessages: () =>
      (on.untold ? atFirst : waiting).map((message) => ({
        ...message,
        attachments: (message.attachments ?? []).map((each) => ({ ...each, id: each.name })),
      })),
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
    /** What was done for a message from the box, in order. */
    kept,
    /** What every page of the thread puts in front of what its box shows. */
    returned: () => (changes.get(key) ?? []).flatMap(({ text, taken }) => (taken ? [] : [text])),
    /** What waits, and a star for one that is not sent before the person is done with it. */
    waiting: () => waiting.map(({ text, held }) => (held ? `${text}*` : text)),
    modes: () => waiting.map(({ mode }) => mode),
    pictures: () => waiting.map(({ attachments }) => (attachments ?? []).map(({ name }) => name)),
    /** As when the app closed before this one was sent. */
    leaveOver: (id: string) => {
      waiting = waiting.map((each) => (each.id === id ? { ...each, leftOver: "notSent" } : each));
    },
    leftOver: () => waiting.flatMap(({ text, leftOver }) => (leftOver ? [text] : [])),
    rows: () => (transcripts.get(key) ?? []).map((row) => ("text" in row ? row.text : "")),
    /** Another program went on with the thread, so it is shown anew. */
    goOnElsewhere: (text: string) =>
      applyTimelineEvent(
        transcripts,
        {
          type: "transcriptReplaced",
          sessionRef,
          timestamp: "",
          transcript: [{ kind: "message", id: text, role: "user", text, createdAt: "" }],
        },
        {
          runMetricsBySession: new Map(),
          runningSinceBySession: new Map(),
          activeAssistantMessageBySession: new Map(),
          pendingAssistantMessageBySession: new Map(),
          extensionToolLabels: () => new Map(),
          rowsOnTheirWay,
        },
      ),
    /** What a page was told to show in its box instead of what it shows. */
    shown,
    editing: () => editing?.messageId,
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

test("a sent message is taken out of a box that shows it, and out of no other", () => {
  const taken = { text: "Second", taken: true, nonce: 1 } as const;
  expect(withBoxChange("Second", taken)).toBe("");
  expect(withBoxChange("Second thoughts", taken)).toBe("Second thoughts");
  expect(withBoxChange("Later", { text: "Second", nonce: 2 })).toBe("Second\n\nLater");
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
      [moment]: async () => {
        // From a page that has not seen anything come back.
        if (failed) await thread.owner.updateComposerDraft(sessionRef, "Later", 0);
      },
    });
    thread.attachments.set(key, [picture("a")]);
    expect(await thread.owner.submitComposer(sessionRef, "Second")).toMatchObject({
      notSent: true,
    });
    expect(thread.drafts.get(key)).toBe("Second\n\nLater");
    expect(ids(thread.attachments.get(key)!)).toEqual(["a"]);
    expect(thread.returned()).toEqual(["Second"]);
    // And from one that has: it can remove the text again.
    await thread.owner.updateComposerDraft(sessionRef, "Later, changed", Infinity);
    expect(thread.drafts.get(key)).toBe("Later, changed");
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

for (const end of ["sent", "refused", "not opened", "stopped"] as const)
  test(`a row stays from the moment it is shown while another program goes on, until it is ${end}`, async () => {
    let goOn = () => {};
    const opened = new Promise<void>((resolve) => (goOn = resolve));
    const thread = box({
      isLoaded: true,
      opening: async () => {
        await opened;
        if (end === "not opened") fail();
      },
      sending: end === "refused" || end === "stopped" ? fail : async () => undefined,
    });
    const sending = thread.owner.submitComposer(sessionRef, "Mine");
    await expect.poll(thread.rows).toEqual(["Mine"]);
    thread.goOnElsewhere("Theirs");
    expect(thread.rows()).toEqual(["Theirs", "Mine"]);
    if (end === "stopped") await thread.owner.stopSending();
    goOn();
    await sending;
    expect(thread.rows()).toEqual(end === "sent" ? ["Theirs", "Mine"] : ["Theirs"]);
    // It is in the file by now, or back in the box, so nothing holds it any longer.
    thread.goOnElsewhere("Theirs, later");
    expect(thread.rows()).toEqual(["Theirs, later"]);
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
  expect(thread.waiting()).toEqual(["Second"]);
  expect(thread.saved.at(-1)).toEqual(["b"]);
});

test("a removed picture is not read again from the disk when that could not be saved, which is said", async () => {
  let told = 0;
  const thread = box({ saving: fail, telling: () => void (told += 1) });
  thread.attachments.set(key, [picture("a")]);
  await thread.owner.removeComposerAttachment(sessionRef, "a");
  expect(thread.attachments.get(key)).toEqual([]);
  expect(told).toBe(1);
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
  expect(thread.returned()).toEqual(["/name"]);
});

for (const command of ["/name", "/terminal", "/broken"])
  test(`${command} stays in the box where it was typed, also in place of a waiting message`, async () => {
    const thread = await changing({ sending: fail });
    const answer = await thread.owner.submitComposer(sessionRef, command, { editing: "Mine" });
    expect(answer).toMatchObject({ notSent: true });
    expect(thread.drafts.get(key)).toContain(command);
    expect(thread.returned()).toEqual([command]);
    expect(thread.waiting()).toEqual(["Mine*", "Other"]);
    await thread.owner.cancelQueuedComposerEdit(sessionRef);
    expect(thread.drafts.get(key)).toBe("Draft");
  });

test("an agent's message touches neither the box nor the waiting message that a person changes", async () => {
  const thread = box({ status: "running", waiting: ["Mine"] });
  thread.drafts.set(key, "Draft");
  thread.attachments.set(key, [picture("a")]);
  const agent = { allowCommands: false, leaveBox: true } as const;
  await thread.owner.submitComposerToSession(sessionRef, "From an agent", [], agent);
  expect(thread.waiting()).toEqual(["Mine", "From an agent"]);
  expect(thread.drafts.get(key)).toBe("Draft");
  expect(ids(thread.attachments.get(key)!)).toEqual(["a"]);

  await thread.owner.editQueuedComposerMessage(sessionRef, "Mine");
  await thread.owner.submitComposerToSession(sessionRef, "Another one", [], agent);
  expect(thread.waiting()).toEqual(["Mine*", "From an agent", "Another one"]);
  expect(thread.editing()).toBe("Mine");
});

for (const status of ["idle", "running"] as const)
  test(`an agent's message that is not sent leaves the box of a thread that is ${status} alone`, async () => {
    const thread = box({ status, sending: fail, queueing: fail });
    thread.drafts.set(key, "Draft");
    const answer = await thread.owner.submitComposerToSession(sessionRef, "From an agent", [], {
      allowCommands: false,
      leaveBox: true,
    });
    expect(answer).toMatchObject({ notSent: true });
    expect(thread.drafts.get(key)).toBe("Draft");
  });

/** A thread with a draft and a picture in its box, and a waiting message in it to be changed. */
async function changing(on: Parameters<typeof box>[0] = {}) {
  const thread = box({ status: "running", waiting: ["Mine", "Other"], ...on });
  thread.drafts.set(key, "Draft");
  thread.attachments.set(key, [picture("a")]);
  await thread.owner.editQueuedComposerMessage(sessionRef, "Mine");
  expect(thread.waiting()).toEqual(["Mine*", "Other"]);
  expect(thread.drafts.get(key)).toBe("Mine");
  expect(thread.attachments.get(key)).toEqual([]);
  return thread;
}

test("what was in the box before a waiting message was changed is there again", async () => {
  const thread = await changing();
  // Written after Enter, and before the page has the answer.
  const answer = thread.owner.submitComposer(sessionRef, "Changed", { editing: "Mine" });
  await Promise.resolve();
  thread.drafts.set(key, "Later");
  await answer;
  expect(thread.returned()).toEqual(["Draft"]);
  expect(thread.waiting()).toEqual(["Changed", "Other"]);
  expect(thread.editing()).toBeUndefined();
  expect(thread.drafts.get(key)).toBe("Draft\n\nLater");
  expect(ids(thread.attachments.get(key)!)).toEqual(["a"]);
  expect(thread.saved.at(-1)).toEqual(["a"]);
});

for (const [what, end] of [
  ["not changed after all", "cancelQueuedComposerEdit"],
  ["removed", "removeQueuedComposerMessage"],
] as const)
  test(`the box and the queue are right when a message is ${what}, also while nothing can be saved`, async () => {
    const thread = await changing({ saving: fail });
    await thread.owner[end](sessionRef, "Mine");
    expect(thread.waiting()).toEqual(what === "removed" ? ["Other"] : ["Mine", "Other"]);
    expect(thread.editing()).toBeUndefined();
    expect(thread.drafts.get(key)).toBe("Draft");
    expect(ids(thread.attachments.get(key)!)).toEqual(["a"]);
  });

test("a change that is not taken is still a change of that message", async () => {
  const thread = await changing({ queueing: fail });
  expect(
    await thread.owner.submitComposer(sessionRef, "Changed", { editing: "Mine" }),
  ).toMatchObject({ notSent: true });
  expect(thread.waiting()).toEqual(["Mine*", "Other"]);
  expect(thread.editing()).toBe("Mine");
  expect(thread.drafts.get(key)).toBe("Changed");
});

test("only one waiting message is changed at a time, and it is not sent as it was", async () => {
  const thread = await changing();
  await thread.owner.editQueuedComposerMessage(sessionRef, "Other");
  await thread.owner.editQueuedComposerMessage(sessionRef, "Mine");
  await thread.owner.steerQueuedComposerMessage(sessionRef, "Mine");
  expect(thread.waiting()).toEqual(["Mine*", "Other"]);
  expect(thread.modes()).toEqual(["followUp", "followUp"]);
  expect(thread.editing()).toBe("Mine");
  expect(thread.drafts.get(key)).toBe("Mine");
});

test("a page that did not know of the change yet sends its own text, and changes nothing", async () => {
  const thread = await changing();
  // One of the waiting message, which the page did not show either.
  thread.attachments.set(key, [picture("of the waiting message")]);
  expect(await thread.owner.submitComposer(sessionRef, "Draft")).not.toHaveProperty("notSent");
  expect(thread.returned()).toEqual([]);
  expect(thread.waiting()).toEqual(["Mine", "Other", "Draft"]);
  expect(thread.editing()).toBeUndefined();
  // It shows the waiting message by now, which is not in its box any more.
  expect(thread.shown.at(-1)).toBe("");
  expect(thread.attachments.get(key)).toEqual([]);
});

test("a page that did not know yet that a change was given up sends nothing", async () => {
  const thread = await changing();
  await thread.owner.cancelQueuedComposerEdit(sessionRef);
  // The page has the text again, and the person can send it or not.
  expect(
    await thread.owner.submitComposer(sessionRef, "Changed", { editing: "Mine" }),
  ).toMatchObject({ notSent: true });
  expect(thread.waiting()).toEqual(["Mine", "Other"]);
  expect(thread.drafts.get(key)).toBe("Changed\n\nDraft");
  expect(thread.returned()).toEqual(["Changed"]);
});

test("a message that is just being sent is not changed, and the person is told", async () => {
  let told: unknown;
  const thread = box({ status: "running", waiting: ["Mine"], telling: () => (told = true) });
  thread.owner.steerQueuedComposerMessage(sessionRef, "Gone").catch(() => undefined);
  await expect.poll(() => told).toBe(true);
  expect(thread.waiting()).toEqual(["Mine"]);
  expect(thread.editing()).toBeUndefined();
});

test("a message is changed as it is by now, also if the app was not told of that yet", async () => {
  const thread = await changing({ untold: true });
  const answer = thread.owner.submitComposer(sessionRef, "Changed", { editing: "Mine" });
  await thread.owner.editQueuedComposerMessage(sessionRef, "Mine");
  await answer;
  expect(thread.waiting()).toEqual(["Changed*", "Other"]);
  expect(thread.drafts.get(key)).toBe("Changed");
});

test("a message that comes back is not mixed with a waiting one that is being changed by then", async () => {
  let fails: () => void = () => undefined;
  const thread = box({
    waiting: ["Mine"],
    sending: () => new Promise((_resolve, reject) => (fails = () => reject(new Error("no room")))),
  });
  thread.drafts.set(key, "Second");
  thread.attachments.set(key, [picture("a")]);
  const answer = thread.owner.submitComposer(sessionRef, "Second");
  await expect.poll(() => thread.saved.length).toBe(1);
  thread.drafts.set(key, "Draft");
  await thread.owner.editQueuedComposerMessage(sessionRef, "Mine");
  fails();
  expect(await answer).toMatchObject({ notSent: true });
  // No page may put it into its box either.
  expect(thread.returned()).toEqual([]);
  expect(thread.drafts.get(key)).toBe("Mine");
  expect(thread.attachments.get(key)).toEqual([]);
  await thread.owner.cancelQueuedComposerEdit(sessionRef);
  expect(thread.drafts.get(key)).toBe("Second\n\nDraft");
  expect(ids(thread.attachments.get(key)!)).toEqual(["a"]);
});

for (const when of ["before", "after"] as const)
  test(`a change that is not taken is not lost ${when} the next one begins`, async () => {
    let [queueing, holding] = [async () => {}, async () => {}];
    const thread = await changing({ queueing: () => queueing(), holding: () => holding() });
    let fails: () => void = () => undefined;
    queueing = () =>
      new Promise((_resolve, reject) => (fails = () => reject(new Error("no room"))));
    const answer = thread.owner.submitComposer(sessionRef, "Changed", { editing: "Mine" });
    await expect.poll(() => thread.drafts.has(key)).toBe(false);
    if (when === "before") {
      holding = async () => {
        holding = async () => {};
        fails();
        await answer;
      };
    }
    await thread.owner.editQueuedComposerMessage(sessionRef, "Other");
    fails();
    const goesOn = when === "before";
    expect(await answer).toMatchObject({ notSent: true });
    expect(thread.returned()).toEqual(goesOn ? ["Changed"] : []);
    expect(thread.waiting()).toEqual(goesOn ? ["Mine*", "Other"] : ["Mine", "Other*"]);
    expect(thread.drafts.get(key)).toBe(goesOn ? "Changed" : "Other");
    await thread.owner.cancelQueuedComposerEdit(sessionRef);
    expect(thread.waiting()).toEqual(["Mine", "Other"]);
    expect(thread.drafts.get(key)).toBe(goesOn ? "Draft" : "Changed\n\nDraft");
    expect(ids(thread.attachments.get(key)!)).toEqual(["a"]);
  });

for (const begun of [false, true])
  test(`a message on its way ${begun ? "is not back in the box" : "is in the box again"} when the app quits`, async () => {
    const thread = box({ begun, sending: () => new Promise(() => undefined) });
    thread.drafts.set(key, "Second");
    thread.attachments.set(key, [picture("a")]);
    thread.owner.submitComposer(sessionRef, "Second").catch(() => undefined);
    await expect.poll(() => thread.saved.length).toBe(1);
    thread.drafts.set(key, "Later");
    await thread.owner.stopSending();
    expect(thread.drafts.get(key)).toBe(begun ? "Later" : "Second\n\nLater");
    expect(thread.saved.at(-1)).toEqual(begun ? [] : ["a"]);
    // At no moment nobody has it: neither its box nor the file beside its thread.
    const sending = ["kept", "empty box saved", "sent"];
    expect(thread.kept).toEqual(begun ? sending : [...sending, "box saved", "forgotten"]);
  });

test("a message stays kept beside its thread when its box cannot be saved as the app quits", async () => {
  let full = false;
  let refuse: (error: Error) => void = () => {};
  const thread = box({
    sending: () => new Promise((_resolve, reject) => (refuse = reject)),
    saving: () => (full ? fail() : undefined),
  });
  const sending = thread.owner.submitComposer(sessionRef, "Second");
  await expect.poll(() => thread.kept).toContain("sent");
  full = true;
  await thread.owner.stopSending();
  expect(thread.kept).not.toContain("forgotten");
  expect(thread.drafts.get(key)).toBe("Second");
  // The driver refuses it a moment later.
  refuse(new Error("Mahoraga is quitting, so this was not sent."));
  await sending;
  expect(thread.kept).not.toContain("forgotten");
});

test("a message that was refused stays kept beside its thread until its box is saved with it", async () => {
  const thread = box({ sending: fail });
  thread.attachments.set(key, [picture("a")]);
  await thread.owner.submitComposer(sessionRef, "Second");
  expect(thread.drafts.get(key)).toBe("Second");
  expect(thread.kept).toEqual(["kept", "empty box saved", "sent", "box saved", "forgotten"]);
});

test("one that was left over is sent as it is, and any other that waits steers", async () => {
  const thread = box({ waiting: ["Left", "Other"] });
  thread.leaveOver("Left");
  await thread.owner.steerQueuedComposerMessage(sessionRef, "Left");
  await thread.owner.steerQueuedComposerMessage(sessionRef, "Other");
  expect(thread.modes()).toEqual(["followUp", "steer"]);
  expect(thread.leftOver()).toEqual([]);
  expect(thread.rows()).toEqual(["Other"]);
});

/** A first message is on its way, and the app does not know yet that the thread works on it. */
async function starting(isLoaded = false) {
  const on: {
    status: "idle" | "running";
    sending: () => Promise<void>;
    readonly isLoaded: boolean;
  } = {
    isLoaded,
    status: "idle",
    sending: async () => undefined,
  };
  let end = (_failed?: boolean) => {};
  const ended = new Promise<void>((resolve, reject) => {
    end = (failed) => (failed ? reject(new Error("no room")) : resolve());
  });
  on.sending = () => ended;
  const thread = box(on);
  const first = thread.owner.submitComposer(sessionRef, "First");
  await expect.poll(thread.rows).toEqual(["First"]);
  const began = () => {
    on.status = "running";
    thread.owner.noteRunning(sessionRef);
  };
  return { ...thread, on, first, began, end };
}

test("what is sent before the app knows that the thread works waits, with its own pictures", async () => {
  const thread = await starting();
  thread.drafts.set(key, "Second");
  thread.attachments.set(key, [picture("a")]);
  const second = thread.owner.submitComposer(sessionRef, "Second");
  await Promise.resolve();
  thread.attachments.set(key, [...thread.attachments.get(key)!, picture("b")]);
  const third = thread.owner.submitComposer(sessionRef, "Third");
  await Promise.resolve();
  thread.drafts.set(key, "Later");
  thread.attachments.set(key, [...thread.attachments.get(key)!, picture("c")]);
  expect(thread.waiting()).toEqual([]);
  thread.began();
  await Promise.all([second, third]);
  expect(thread.waiting()).toEqual(["Second", "Third"]);
  expect(thread.pictures()).toEqual([["a.png"], ["b.png"]]);
  expect(thread.rows()).toEqual(["First"]);
  expect(thread.drafts.get(key)).toBe("Later");
  expect(ids(thread.attachments.get(key)!)).toEqual(["c"]);
  thread.end();
  await thread.first;
});

test("when the first message is not sent after all, the next ones are sent one after the other", async () => {
  const thread = await starting();
  const second = thread.owner.submitComposer(sessionRef, "Second");
  const third = thread.owner.submitComposer(sessionRef, "Third");
  await Promise.resolve();
  const secondEnds = new Promise<void>(
    (resolve) =>
      (thread.on.sending = () => {
        setTimeout(() => {
          thread.began();
          resolve();
        });
        return secondEnds;
      }),
  );
  thread.end(true);
  expect(await thread.first).toMatchObject({ notSent: true });
  await Promise.all([second, third]);
  expect(thread.rows()).toEqual(["Second"]);
  expect(thread.waiting()).toEqual(["Third"]);
});

for (const wasLoaded of [true, false])
  test(`what was written while a message waited stays when that one is sent after all, in a thread that was ${wasLoaded ? "" : "not "}loaded`, async () => {
    const thread = await starting(wasLoaded);
    const second = thread.owner.submitComposer(sessionRef, "Second");
    await Promise.resolve();
    thread.drafts.set(key, "Later");
    thread.on.sending = async () => undefined;
    thread.end(true);
    expect(await thread.first).toMatchObject({ notSent: true });
    await second;
    expect(thread.rows()).toEqual(["Second"]);
    // The first one is back too.
    expect(thread.drafts.get(key)).toBe("First\n\nLater");
  });

test("quitting before the app knows that the thread works keeps what is sent then, once", async () => {
  const thread = await starting();
  thread.attachments.set(key, [picture("a")]);
  const second = thread.owner.submitComposer(sessionRef, "Second");
  await Promise.resolve();
  await thread.owner.stopSending();
  thread.began();
  expect(await second).toMatchObject({ notSent: true });
  expect(thread.waiting()).toEqual([]);
  expect(thread.drafts.get(key)).toContain("Second");
  expect(ids(thread.attachments.get(key)!)).toEqual(["a"]);
  thread.end();
  await thread.first;
});
