import { expect, test } from "@playwright/test";
import type { SessionMessageInput } from "@pi-gui/session-driver";
import type { TranscriptMessage } from "../../contracts/desktop-state";
import type { RefreshStateOptions } from "../../electron/application/refresh-state-options";
import { createConversationOwner } from "../../electron/conversation/app-store-composer";

const sessionRef = { workspaceId: "workspace", sessionId: "session" };
const key = "workspace:session";
const createdAt = "2026-10-02T10:00:00.000Z";
const PICTURE = { kind: "image", mimeType: "image/png", data: "AAAA", name: "dot.png" } as const;

const message = (text: string): TranscriptMessage => ({
  kind: "message",
  role: "user",
  id: text,
  text,
  attachments: [PICTURE],
  createdAt,
});
const row = (id: string): TranscriptMessage => ({
  kind: "activity",
  id,
  label: "401: no",
  tone: "error",
  detail: "keyRefused",
  metadata: "acme",
  createdAt,
});
/** A thread that ends with A and its failure. Each `on` runs while the app waits for that. */
function thread(
  on: {
    readonly opening?: (of: { readonly goOn: () => void }) => void;
    readonly refreshing?: () => void;
    readonly switching?: (of: { readonly goOn: () => void }) => void;
    readonly unarchiving?: (of: { readonly goOn: () => void }) => void | Promise<void>;
    readonly sending?: (of: { readonly goOn: () => void }) => void;
    /** An extension went to another branch, and only the driver knows. */
    readonly elsewhere?: boolean;
    readonly archived?: boolean;
  } = {},
) {
  const transcripts = new Map<string, readonly TranscriptMessage[]>([
    [key, [message("A"), row("failure:a")]],
  ]);
  let last = on.elsewhere ? undefined : "failure:a";
  const models: string[] = [];
  const sent: SessionMessageInput[] = [];
  const errors: string[] = [];
  const seenBy: string[] = [];
  /** What the app says above the box. */
  const above = new Map<string, string>([[key, "Not sent."]]);
  // Another window sent B, and B got no answer either.
  const goOn = () => {
    transcripts.set(key, [...transcripts.get(key)!, message("B"), row("failure:b")]);
    last = "failure:b";
  };
  // Another program did, so the driver shows the thread anew, and the row on its way stays.
  const goOnElsewhere = () => {
    const onItsWay = transcripts.get(key)!.slice(-1);
    transcripts.set(key, [message("A"), row("failure:a"), message("B"), ...onItsWay]);
  };
  const owner = createConversationOwner({
    initialize: async () => undefined,
    conversationState: {
      activeAssistantMessageBySession: new Map(),
      composerAttachmentsBySession: new Map(),
      composerDraftsBySession: new Map(),
      loadedTranscriptKeys: new Set([key]),
      messagesOnTheirWay: new Set(),
      rowsOnTheirWay: new Set(),
      sessionConfigBySession: new Map([[key, { provider: "other", modelId: "one" }]]),
      sessionErrorsBySession: above,
      transcriptCache: transcripts,
    },
    driver: {
      canSendAgain: async (_ref: unknown, failure: string) => failure === last,
      setSessionModel: async (_ref: unknown, { provider }: { readonly provider: string }) => {
        models.push(provider);
        on.switching?.({ goOn });
      },
      unarchiveSession: async () => on.unarchiving?.({ goOn }),
      sendUserMessage: async (_ref: unknown, input: SessionMessageInput) => {
        sent.push(input);
        on.sending?.({ goOn: goOnElsewhere });
      },
    },
    sessionFromState: () => ({
      status: "failed",
      title: "",
      updatedAt: "",
      ...(on.archived ? { archivedAt: createdAt } : {}),
    }),
    ensureSessionReady: async () => on.opening?.({ goOn }),
    withSessionError: async (_ref: unknown, error: Error) => {
      errors.push(error.message);
      return {};
    },
    applyLocalSessionUpdate: () => undefined,
    isSelectedSession: () => true,
    newsShown: async () => undefined,
    personIsIn: () => seenBy.push("person"),
    recordUserMessageRecency: () => true,
    publishSelectedTranscriptFor: () => undefined,
    schedulePersistUiState: () => undefined,
    refreshState: async (options: RefreshStateOptions) => {
      if (options.clearLastError) above.clear();
      on.refreshing?.();
      return {};
    },
    emit: () => ({}),
  } as never);
  return {
    press: (failure = "failure:a") => owner.resendWithModel(sessionRef, "acme", "one", failure),
    goOn,
    models,
    sent,
    errors,
    seenBy,
    above,
    rows: () =>
      transcripts.get(key)!.flatMap((each) => {
        if (each.kind === "message") return [each.text];
        return each.kind === "activity" && each.detail ? [each.id] : [];
      }),
  };
}

const GONE_ON = [expect.stringContaining("so it was not sent again")];

test("the message of the failure is sent once with its picture, and names that failure", async () => {
  const of = thread();
  await Promise.all([of.press(), of.press()]);
  await of.press();
  expect(of.models).toEqual(["acme"]);
  expect(of.sent).toEqual([{ text: "A", attachments: [PICTURE], again: "failure:a" }]);
  expect(of.errors).toEqual([]);
  expect(of.rows()).toEqual(["A"]);
});

test("sending it again takes away what the app said before, and not what it says since", async () => {
  const of = thread();
  await of.press();
  expect([...of.above]).toEqual([]);
  const later = thread({ sending: () => later.above.set(key, "Not stopped.") });
  await later.press();
  expect([...later.above]).toEqual([[key, "Not stopped."]]);
});

test("what the app says while sending it again is prepared stays, and a late press takes nothing away", async () => {
  const of = thread({ switching: () => of.above.set(key, "Not saved.") });
  await of.press();
  expect(of.sent).toHaveLength(1);
  expect([...of.above]).toEqual([[key, "Not saved."]]);

  const late = thread();
  await late.press();
  late.goOn();
  late.above.set(key, "Not saved.");
  await late.press();
  expect([...late.above]).toEqual([[key, "Not saved."]]);
});

test("two presses send it once also while the thread is brought back from the archive", async () => {
  let second: Promise<void> | undefined;
  let getsThere = () => {};
  const of = thread({
    archived: true,
    // The first press waits here until the second one has ended or waits here too.
    unarchiving: () => {
      if (second) return getsThere();
      const there = new Promise<void>((resolve) => (getsThere = resolve));
      second = of.press().then(getsThere);
      return there;
    },
  });
  await of.press();
  await second;
  expect(of.sent.map(({ text }) => text)).toEqual(["A"]);
  expect(of.errors).toEqual([]);
});

test("a newer message is never sent in its place, and the model stays", async () => {
  const of = thread({ opening: ({ goOn }) => goOn() });
  await of.press();
  expect(of.models).toEqual([]);
  expect(of.sent).toEqual([]);
  expect(of.errors).toEqual(GONE_ON);
  expect(of.rows()).toEqual(["A", "failure:a", "B", "failure:b"]);
});

test("a press in a window that still shows an older failure is about that one alone", async () => {
  const of = thread();
  of.goOn();
  await of.press("failure:a");
  expect(of.models).toEqual([]);
  expect(of.sent).toEqual([]);
  expect(of.errors).toEqual(GONE_ON);
  expect(of.rows()).toEqual(["A", "failure:a", "B", "failure:b"]);

  await of.press("failure:b");
  expect(of.sent.map(({ text, again }) => [text, again])).toEqual([["B", "failure:b"]]);
});

test("once a message was sent again, a late press for its old failure does and says nothing", async () => {
  const of = thread();
  await of.press();
  // It got no answer once more, and then the other window went on.
  of.goOn();
  await of.press();
  expect(of.sent.map(({ text }) => text)).toEqual(["A"]);
  expect(of.errors).toEqual([]);
});

test("nothing that fails after it was sent makes a late press say to write it once more", async () => {
  let fails = "the list cannot be read";
  const fail = (now: string) => () => {
    if (fails === now) throw new Error(now);
  };
  const of = thread({
    refreshing: fail("the list cannot be read"),
    opening: fail("the thread does not open"),
  });
  await of.press();
  fails = "the thread does not open";
  await of.press();
  fails = "";
  await of.press();
  expect(of.sent.map(({ text }) => text)).toEqual(["A"]);
  expect(of.errors).toEqual(["the list cannot be read", "the thread does not open"]);
});

test("one that came while the model was set or the thread left the archive is not sent either", async () => {
  for (const on of [
    { switching: ({ goOn }) => goOn() },
    { archived: true, unarchiving: ({ goOn }) => goOn() },
  ] satisfies Parameters<typeof thread>[0][]) {
    const of = thread(on);
    await of.press();
    expect(of.sent).toEqual([]);
    expect(of.errors).toEqual(GONE_ON);
    expect(of.rows()).toEqual(["A", "failure:a", "B", "failure:b"]);
  }
});

test("when an extension went to another branch, neither the model nor the thread changes", async () => {
  const of = thread({ elsewhere: true });
  await of.press();
  expect(of.models).toEqual([]);
  expect(of.sent).toEqual([]);
  expect(of.errors).toEqual(GONE_ON);
  expect(of.rows()).toEqual(["A", "failure:a"]);
});

test("when it cannot be sent, its rows are back", async () => {
  const of = thread({
    sending: () => {
      throw new Error("no room");
    },
  });
  await of.press();
  expect(of.errors).toEqual(["no room"]);
  expect(of.rows()).toEqual(["A", "failure:a"]);
});

test("when the thread was shown anew before that, its rows are there once", async () => {
  const of = thread({
    sending: ({ goOn }) => {
      goOn();
      throw new Error("no longer the last");
    },
  });
  await of.press();
  expect(of.errors).toEqual(["no longer the last"]);
  expect(of.rows()).toEqual(["A", "failure:a", "B"]);
});

test("to press it is to have seen the thread, also when nobody chose that after the start", async () => {
  const of = thread();
  await of.press();
  expect(of.seenBy).toEqual(["person"]);
});
