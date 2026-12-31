import { randomUUID } from "node:crypto";
import files, { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { mock } from "node:test";
import { expect, test } from "@playwright/test";
import type { ComposerAttachment, StartThreadInput } from "../../contracts/desktop-state";
import {
  expectNewThreadDraft,
  expectStartThreadInput,
} from "../../electron/ipc/request-validation";
import { NewThreadDrafts } from "../../electron/persistence/new-thread-drafts";

const SECRET = "words that belong to nobody else";
const [FIRST, SECOND] = [1, 2];
const picture = (data = "AAAA"): ComposerAttachment => ({
  id: `picture-${data}`,
  kind: "image",
  name: "shot.png",
  mimeType: "image/png",
  data,
});
const file: ComposerAttachment = {
  id: "file",
  kind: "file",
  name: "notes.txt",
  mimeType: "text/plain",
  fsPath: "/gone/notes.txt",
};

let home: string;
/** How often a thread's file was asked for. */
let reads: number;
test.beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "nt-"));
  reads = 0;
});
test.afterEach(async () => {
  mock.timers.reset();
  mock.restoreAll();
  await rm(home, { recursive: true, force: true });
});

const root = () => join(home, "new-thread-drafts");
const onDisk = async () => (await readdir(root(), { recursive: true }).catch(() => [])).sort();
const sessionFile = (sessionId: string) => join(home, `${sessionId}.jsonl`);
/** Also as after the app was opened again: nothing is remembered but what is on disk. */
const opened = (thatFit = (all: readonly ComposerAttachment[]) => all) =>
  new NewThreadDrafts(
    home,
    async ({ sessionId }) => {
      reads += 1;
      return sessionFile(sessionId);
    },
    thatFit,
  );
const written = (change: Partial<StartThreadInput> = {}) => ({
  draftId: randomUUID(),
  rootWorkspaceId: "folder",
  environment: "local" as const,
  prompt: SECRET,
  attachments: [] as readonly ComposerAttachment[],
  ...change,
});
const take = (drafts: NewThreadDrafts, from = {}, open: readonly number[] = [FIRST, SECOND]) =>
  drafts.take({ onlyThere: false, ...from }, FIRST, (id) => open.includes(id));
const thread = { workspaceId: "folder", sessionId: "thread" };

interface Said {
  readonly text: string;
  readonly source?: "interactive" | "extension";
  readonly images?: readonly { readonly type: "image"; data: string; mimeType: string }[];
}
/** What Pi does with a message: asks the handlers, may change it, and then appends it to its file. */
function pi(drafts: NewThreadDrafts, sessionId = thread.sessionId) {
  const handlers: Record<string, ((event: object, ctx: object) => unknown)[]> = {};
  drafts.watch({
    on: (name: string, handler: never) => void (handlers[name] ??= []).push(handler),
  } as never);
  const ctx = { sessionManager: { getSessionId: () => sessionId } };
  const emit = async (type: string, event: object = {}) => {
    for (const handler of handlers[type] ?? []) await handler({ type, ...event }, ctx);
  };
  let clock = 1_000;
  return {
    emit,
    say: async (
      said: Said,
      {
        saves = "whole",
        change = (given: Said) => given,
      }: {
        readonly saves?: "whole" | "half" | "nothing" | "before the app ends";
        readonly change?: (given: Said) => Said;
      } = {},
    ) => {
      await emit("input", { source: "interactive", ...said });
      const { text, images = [] } = change(said);
      const message = {
        role: "user",
        content: [{ type: "text", text }, ...images],
        timestamp: (clock += 1),
      };
      await emit("message_end", { message });
      const line = JSON.stringify({ type: "message", id: `${clock}`, message });
      if (saves !== "nothing") {
        const half = line.slice(0, line.length - 20);
        await writeFile(sessionFile(sessionId), saves === "half" ? half : `${line}\n`, {
          flag: "a",
        });
      }
      if (saves !== "before the app ends") await emit("turn_end");
      // The check at the end of a turn is not waited for by Pi.
      await drafts.removeArrived(sessionId);
    },
  };
}
const imagesOf = (attachments: readonly ComposerAttachment[]) =>
  attachments.flatMap((each) =>
    each.kind === "file"
      ? []
      : [{ type: "image" as const, data: each.data, mimeType: each.mimeType }],
  );
/** As Pi gets it. The driver puts attached files before the words, with all that is known of them. */
function given(text: string, attachments: readonly ComposerAttachment[]) {
  const files = attachments
    .filter(({ kind }) => kind === "file")
    .map(({ id: _id, ...rest }) => rest);
  return {
    text: files.length > 0 ? `<files>${JSON.stringify(files)}</files>\n${text}` : text,
    images: imagesOf(attachments),
  };
}
const markSent = (
  drafts: NewThreadDrafts,
  draft: { draftId: string; prompt: string; attachments: readonly ComposerAttachment[] },
  to = thread,
) => drafts.markSent(draft.draftId, to, given(draft.prompt, draft.attachments));
/** A draft that is kept and then sent to the thread. */
async function sent(drafts: NewThreadDrafts, change: Partial<StartThreadInput> = {}) {
  const draft = written(change);
  await drafts.save(draft, FIRST);
  await markSent(drafts, draft);
  return draft;
}
function gate() {
  let open = () => {};
  const wait = new Promise<void>((done) => (open = done));
  return { open, wait };
}
/**
 * A draft that arrived, although nobody could see that before the app was opened again. `look.file`
 * says where its thread is.
 */
async function arrivedUnseen() {
  const before = opened();
  const draft = await sent(before, { attachments: [picture()] });
  before.removeArrived = () => Promise.resolve();
  await pi(before).say(given(SECRET, draft.attachments));
  const look = { file: async (): Promise<string | undefined> => undefined };
  return {
    draft,
    drafts: new NewThreadDrafts(
      home,
      () => look.file(),
      (all) => all,
    ),
    look,
  };
}
/** Every draft that is there for an app that is opened now, each in a window of its own. */
async function allKept() {
  const drafts = opened();
  const found: (string | undefined)[] = [];
  for (let windowId = 100; ; windowId += 1) {
    const next = await drafts.take({ onlyThere: false }, windowId, () => true);
    if (!next) return found.sort();
    found.push(next.prompt);
  }
}

test("everything written for a new thread comes back after the app is opened again", async () => {
  const draft = written({
    environment: "worktree",
    attachments: [picture(), file],
    provider: "openai",
    modelId: "gpt",
    thinkingLevel: "high",
    extensionFlags: { plan: true, name: "x" },
  });
  await opened().save(draft, FIRST);
  const drafts = opened();
  expect(await take(drafts)).toEqual(draft);
  // Only the window that has it gets it.
  expect(await drafts.take({ onlyThere: false }, SECOND, () => true)).toBeUndefined();
});

test("a save without attachments leaves the ones that are there", async () => {
  const { attachments, ...words } = written({ attachments: [picture()] });
  const drafts = opened();
  await drafts.save({ ...words, attachments }, FIRST);
  await drafts.save({ ...words, prompt: "" }, FIRST);
  expect(await take(opened())).toEqual({ ...words, prompt: "", attachments });
});

test("a picture that is taken off is nowhere on disk", async () => {
  const drafts = opened();
  const draft = written({ attachments: [picture(), file] });
  await drafts.save(draft, FIRST);
  await drafts.save({ ...draft, attachments: [file] }, FIRST);
  const kept = (await onDisk()).filter((name) => /\.(?:json|bak|tmp)$/.test(name));
  expect(kept).toHaveLength(3);
  for (const name of kept)
    expect(await readFile(join(root(), name), "utf8")).not.toContain("shot.png");
  await drafts.save({ ...draft, attachments: [] }, FIRST);
  expect((await onDisk()).filter((name) => name.includes("attachments"))).toEqual([]);
  expect((await take(opened()))?.attachments).toEqual([]);
});

for (const how of ["cleared", "sent"] as const) {
  test(`nothing stays of a draft that was ${how}, and a save on its way does not bring it back`, async () => {
    const drafts = opened();
    const draft = written({ attachments: [picture()] });
    await drafts.save(draft, FIRST);
    const last = drafts.save({ ...draft, prompt: "The last of it" }, FIRST);
    if (how === "sent") {
      await markSent(drafts, { ...draft, prompt: "The last of it" });
      await pi(drafts).say({ text: "The last of it", images: imagesOf(draft.attachments) });
      await drafts.save(draft, FIRST);
    } else await drafts.save({ ...draft, prompt: " \n", attachments: [] }, FIRST);
    await last;
    expect(await onDisk()).toEqual([]);
    expect(await take(drafts)).toBeUndefined();
    expect(await take(opened())).toBeUndefined();
  });
}

test.describe("a sent message goes only when it is found in its thread", () => {
  const same = { text: SECRET, images: imagesOf([picture()]) };
  const stays = async (drafts: NewThreadDrafts, draft: StartThreadInput) => {
    await drafts.settled();
    // Sent in this run, so it is not offered again before the next.
    expect(await take(drafts)).toBeUndefined();
    expect(await take(opened())).toEqual(draft);
  };

  test("another message that gets through is no proof", async () => {
    for (const other of [
      { text: "Something else" },
      { text: `${SECRET}!`, images: same.images },
      { text: SECRET },
      // The same words with another picture, as after trying again.
      { text: SECRET, images: imagesOf([picture("BBBB")]) },
    ]) {
      const drafts = opened();
      const draft = await sent(drafts, { attachments: [picture()] });
      const thisPi = pi(drafts);
      await thisPi.say(same, { saves: "nothing" });
      await thisPi.say(other);
      await stays(drafts, draft);
      await rm(root(), { recursive: true });
      await rm(sessionFile(thread.sessionId));
    }
  });

  test("the same words with another picture are another message", async () => {
    const drafts = opened();
    const draft = await sent(drafts, { attachments: [picture()] });
    // The first try failed before Pi was asked.
    await pi(drafts).say({ text: SECRET, images: imagesOf([picture("BBBB")]) });
    await stays(drafts, draft);
  });

  test("a message that Pi never took up is not mistaken for the next", async () => {
    const drafts = opened();
    const draft = await sent(drafts, { attachments: [picture()] });
    const thisPi = pi(drafts);
    // As when another extension answers it itself.
    await thisPi.emit("input", same);
    await thisPi.say({ text: "Something else" });
    await stays(drafts, draft);
  });

  test("a later message with the same file is another message", async () => {
    for (const [prompt, later] of [
      ["Look at this", "And then: Look at this"],
      ["", "Something else"],
      ["", ""],
    ] as const) {
      for (const seen of [true, false]) {
        const drafts = opened();
        const draft = await sent(drafts, { prompt, attachments: [file] });
        const thisPi = pi(drafts);
        // Another extension answers it, after or before ours is asked.
        if (seen) await thisPi.emit("input", { source: "interactive", ...given(prompt, [file]) });
        const others = later === "" ? [file, { ...file, id: "more", name: "more.txt" }] : [file];
        await thisPi.say(given(later, others));
        await stays(drafts, draft);
        await rm(root(), { recursive: true });
        await rm(sessionFile(thread.sessionId));
      }
    }
  });

  test("files in another order are another message", async () => {
    const more: ComposerAttachment = { ...file, id: "more", name: "more.txt" };
    const drafts = opened();
    const draft = await sent(drafts, { attachments: [file, more] });
    await pi(drafts).say(given(SECRET, [more, file]));
    await stays(drafts, draft);
  });

  test("once its own send is over, even the same words are another message", async () => {
    const drafts = opened();
    const draft = written({ attachments: [picture()] });
    await drafts.save(draft, FIRST);
    // An extension before ours answered it, so ours was never asked.
    const isOver = await markSent(drafts, draft);
    isOver();
    await pi(drafts).say(same);
    await stays(drafts, draft);
  });

  test("what an extension says meanwhile does not hide it, and is not taken for it", async () => {
    const drafts = opened();
    await sent(drafts, { attachments: [picture()] });
    const thisPi = pi(drafts);
    await thisPi.say({ text: "From an extension", source: "extension" });
    expect(await onDisk()).not.toEqual([]);
    await thisPi.say(same);
    expect(await onDisk()).toEqual([]);

    const draft = await sent(drafts, { attachments: [picture()] });
    // Pi has it, and an extension puts something else in before Pi saves it.
    await thisPi.emit("input", { source: "interactive", ...same });
    await thisPi.say({ text: "In between", source: "extension" });
    await stays(drafts, draft);
  });

  test("half a line is no proof", async () => {
    const drafts = opened();
    const draft = await sent(drafts, { attachments: [picture()] });
    const thisPi = pi(drafts);
    await thisPi.say(same, { saves: "half" });
    await thisPi.say({ text: "Something else" });
    await stays(drafts, draft);
  });

  test("words and pictures that Pi changed on the way are still found", async () => {
    const drafts = opened();
    await sent(drafts, { attachments: [picture(), file] });
    await pi(drafts).say(given(SECRET, [picture(), file]), {
      change: (asked) => ({
        text: `${asked.text}\n\n[Image: made smaller]`,
        images: imagesOf([picture("smaller")]) as never,
      }),
    });
    expect(await onDisk()).toEqual([]);
  });

  test("the next start finds what arrived just before the app was killed", async () => {
    const drafts = opened();
    await sent(drafts, { attachments: [picture()] });
    // This app never gets to look.
    drafts.removeArrived = () => Promise.resolve();
    await pi(drafts).say(same, { saves: "before the app ends" });
    expect(await onDisk()).not.toEqual([]);
    expect(await take(opened())).toBeUndefined();
    expect(await onDisk()).toEqual([]);
  });

  test("one that is sent again needs a new proof", async () => {
    const drafts = opened();
    const draft = await sent(drafts, { attachments: [picture()] });
    await pi(drafts).say(same, { saves: "nothing" });
    const again = opened();
    expect(await take(again)).toEqual(draft);
    const next = { ...thread, sessionId: "next" };
    await markSent(again, draft, next);
    const saved = await readFile(join(root(), draft.draftId, "draft.json"), "utf8");
    expect(saved).toContain('"next"');
    expect(saved).not.toContain("sentAs");
    await stays(again, draft);
  });

  test("a thread's file is read once at the end of a turn, not while words arrive", async () => {
    const drafts = opened();
    await sent(drafts, { attachments: [picture()] });
    const thisPi = pi(drafts);
    await thisPi.say(same, { saves: "nothing" });
    reads = 0;
    for (let word = 0; word < 50; word += 1) await thisPi.emit("message_update");
    expect(reads).toBe(0);
    await Promise.all([
      thisPi.emit("turn_end"),
      thisPi.emit("turn_end"),
      drafts.removeArrived(thread.sessionId),
    ]);
    expect(reads).toBe(1);
    await drafts.removeArrived("another");
    expect(reads).toBe(1);
  });
});

test("words never come back with the pictures of another save, wherever the app was stopped", async () => {
  const rename = files.rename;
  for (const stoppedAt of ["attachments", "draft"] as const) {
    const drafts = opened();
    // As many pictures as before, so a count would not tell.
    const old = written({ prompt: "Old words", attachments: [picture("OLD1"), picture("OLD2")] });
    await drafts.save(old, FIRST);
    const stop = mock.method(files, "rename", async (from: string, to: string) => {
      if (basename(to).startsWith(stoppedAt)) throw new Error("The app was killed here");
      return rename(from, to);
    });
    const next = { ...old, prompt: "New words", attachments: [picture("NEW1"), picture("NEW2")] };
    await expect(drafts.save(next, FIRST)).rejects.toThrow("killed");
    expect(await take(opened()), stoppedAt).toEqual(old);
    stop.mock.restore();
    // An app that lives on saves it all with the next try.
    await drafts.save(next, FIRST);
    expect(await take(opened()), stoppedAt).toEqual(next);
    await rm(root(), { recursive: true });
  }
});

test("words that are saved after their pictures failed bring the pictures along", async () => {
  const drafts = opened();
  const old = written({ prompt: "Old words", attachments: [picture("OLD")] });
  await drafts.save(old, FIRST);
  const rename = files.rename;
  let full = true;
  mock.method(files, "rename", async (from: string, to: string) => {
    if (full && basename(to).startsWith("attachments")) {
      full = false;
      throw new Error("No space left");
    }
    return rename(from, to);
  });
  const next = { ...old, prompt: "New words", attachments: [picture("NEW")] };
  const { attachments: _same, ...words } = { ...next, prompt: "New words, and more" };
  const failed = drafts.save(next, FIRST);
  // The page does not know yet that the pictures before did not get there.
  const later = failed.catch(() => drafts.save(words, FIRST));
  await expect(failed).rejects.toThrow("No space left");
  await later;
  expect(await take(opened())).toEqual({ ...words, attachments: next.attachments });
  expect((await onDisk()).filter((name) => name.includes("attachments"))).toHaveLength(1);
});

test("what is on disk never names pictures that are not there, however fast it changes", async () => {
  const drafts = opened();
  const draft = written();
  const rename = files.rename;
  let checked = 0;
  mock.method(files, "rename", async (from: string, to: string) => {
    await rename(from, to);
    if (basename(to) !== "draft.json") return;
    checked += 1;
    const { attachmentsIn } = JSON.parse(await readFile(to, "utf8")) as { attachmentsIn: string };
    expect(await readdir(join(to, ".."))).toContain(attachmentsIn);
  });
  const saves = ["ONE", "TWO", "THREE"].map((name) =>
    drafts.save({ ...draft, prompt: name, attachments: [picture(name)] }, FIRST),
  );
  await Promise.all(saves);
  expect(checked).toBeGreaterThan(0);
  expect(await take(opened())).toMatchObject({ prompt: "THREE", attachments: [picture("THREE")] });
});

test("a thread's file that cannot be read is no proof, and does not stop the rest", async () => {
  const logged = mock.method(console, "error", () => {});
  const drafts = opened();
  const draft = await sent(drafts, { attachments: [picture()] });
  await pi(drafts).say({ text: SECRET, images: imagesOf([picture()]) }, { saves: "nothing" });
  await mkdir(sessionFile(thread.sessionId));
  const other = written({ prompt: "Typed as the app quits", rootWorkspaceId: "other" });
  const saving = drafts.save(other, SECOND);
  await drafts.settled();
  await saving;
  const next = opened();
  expect(await take(next, { rootWorkspaceId: "folder", onlyThere: true })).toEqual(draft);
  expect(await take(next, { rootWorkspaceId: "other", onlyThere: true })).toEqual(other);
  expect(logged.mock.calls.flatMap(({ arguments: given }) => given).join()).not.toContain(SECRET);
});

test("nothing is removed that is not known to be done with", async () => {
  const logged = mock.method(console, "error", () => {});
  const good = written({ attachments: [picture()] });
  await opened().save(good, FIRST);
  const [onlyPictures, half, damaged] = [randomUUID(), randomUUID(), randomUUID()];
  const there: Record<string, string> = {
    "Somebody's folder/letter.txt": SECRET,
    [`${onlyPictures}/attachments-${randomUUID()}.json`]: JSON.stringify([picture()]),
    [`${half}/draft.json.1.tmp`]: SECRET,
    [`${damaged}/draft.json`]: `{"prompt": "${SECRET}`,
    [`${randomUUID()}.removed/mine.txt`]: SECRET,
  };
  for (const [name, words] of Object.entries(there)) {
    await mkdir(join(root(), name, ".."), { recursive: true });
    await writeFile(join(root(), name), words);
  }
  // A removal that the end of the app interrupted. It is named so before anything goes.
  const removed = join(root(), `${randomUUID()}.${randomUUID()}.removed`);
  await mkdir(removed);
  await writeFile(join(removed, "draft.json"), SECRET);

  const drafts = opened();
  expect(await take(drafts)).toEqual(good);
  await drafts.settled();
  for (const [name, words] of Object.entries(there))
    expect(await readFile(join(root(), name), "utf8"), name).toBe(words);
  expect(await onDisk()).not.toContain(basename(removed));
  const lines = logged.mock.calls.map(({ arguments: words }) => words.map(String).join(" "));
  expect(lines).toHaveLength(3);
  expect(lines.join("\n")).not.toContain(SECRET);
});

test("pictures that cannot be read are not passed over in silence, and stay", async () => {
  const logged = mock.method(console, "error", () => {});
  const draft = written({ attachments: [picture()] });
  await opened().save(draft, FIRST);
  const pictures = (await onDisk()).find((name) => name.includes("attachments"))!;
  await writeFile(join(root(), pictures), `["${SECRET}`);
  const drafts = opened();
  expect(await take(drafts)).toMatchObject({
    prompt: SECRET,
    attachments: [],
    problem: expect.stringContaining("could not be read"),
  });
  const { attachments: _none, ...words } = draft;
  await drafts.save({ ...words, prompt: "Only the words were changed" }, FIRST);
  await drafts.save({ ...draft, attachments: [picture("NEW")] }, FIRST);
  // Also when the app was opened again before the person clears it.
  const again = opened();
  const cleared = { ...draft, prompt: "", attachments: [] };
  await again.save(cleared, FIRST);
  // The page still has the same id, and writes and clears another message under it.
  await again.save({ ...draft, prompt: "Another", attachments: [picture("LATER")] }, FIRST);
  await again.save(cleared, FIRST);
  await opened().settled();
  const left = (await onDisk()).filter((name) => name.endsWith(".json"));
  expect(left.map((name) => basename(name))).toEqual([basename(pictures)]);
  expect(await readFile(join(root(), left[0]!), "utf8")).toBe(`["${SECRET}`);
  expect(logged.mock.calls.flatMap(({ arguments: given }) => given).join()).not.toContain(SECRET);
});

test.describe("what is too large is named, and everything else is kept", () => {
  const large: ComposerAttachment = { ...picture("LARGE"), name: "wide.png" };
  const small = (all: readonly ComposerAttachment[]) =>
    all.filter((each) => each.name !== "wide.png");

  test("when it comes back", async () => {
    const draft = written({ attachments: [picture(), large, file] });
    await opened().save(draft, FIRST);
    const drafts = opened(small);
    expect(await take(drafts)).toEqual({
      ...draft,
      attachments: [picture(), file],
      problem: "“wide.png” is too large and did not come back.",
    });
    // The page changes only the words, and then the pictures too.
    const { attachments: _all, ...words } = draft;
    await drafts.save({ ...words, prompt: "Newer words" }, FIRST);
    expect(await take(opened())).toEqual({ ...draft, prompt: "Newer words" });
    await drafts.save({ ...draft, attachments: [picture()] }, FIRST);
    await opened(small).save({ ...draft, prompt: "", attachments: [] }, FIRST);
    const left = (await onDisk()).filter((name) => name.endsWith(".json"));
    expect(await Promise.all(left.map((name) => readFile(join(root(), name), "utf8")))).toEqual([
      JSON.stringify(draft.attachments),
    ]);
  });

  test("when it is saved", async () => {
    const drafts = opened(small);
    const draft = written({ attachments: [picture(), large, { ...large, id: "other" }] });
    expect(await drafts.save(draft, FIRST)).toBe(
      "“wide.png” and “wide.png” are too large to be kept here. The rest is saved.",
    );
    expect(await take(opened())).toEqual({ ...draft, attachments: [picture()] });
    // Alone it is nothing to keep, but no reason to forget what was there.
    const alone = { ...draft, prompt: "", attachments: [large] };
    expect(await drafts.save(alone, FIRST)).toContain("too large");
    expect(await take(opened())).toEqual({ ...draft, attachments: [picture()] });
    expect(await drafts.save({ ...draft, attachments: [picture()] }, FIRST)).toBeUndefined();
  });
});

test("the asked folder comes first, then the newest, and only there means only there", async () => {
  mock.timers.enable({ apis: ["Date"] });
  const [here, there, newest] = [
    written({ rootWorkspaceId: "here" }),
    written({ rootWorkspaceId: "there" }),
    written({ rootWorkspaceId: "other" }),
  ];
  const drafts = opened();
  for (const draft of [here, there, newest]) {
    mock.timers.tick(1_000);
    await drafts.save(draft, FIRST);
  }
  const asked = async (from: object) => (await take(opened(), from))?.draftId;
  expect(await asked({ rootWorkspaceId: "here" })).toBe(here.draftId);
  expect(await asked({ rootWorkspaceId: "here", onlyThere: true })).toBe(here.draftId);
  expect(await asked({ rootWorkspaceId: "nowhere" })).toBe(newest.draftId);
  expect(await asked({})).toBe(newest.draftId);
  expect(await asked({ rootWorkspaceId: "nowhere", onlyThere: true })).toBeUndefined();
});

test("a draft is with one window until that window closes or shows another", async () => {
  const drafts = opened();
  const draft = written();
  await drafts.save(draft, SECOND);
  expect(await take(drafts)).toBeUndefined();
  expect((await take(drafts, {}, [FIRST]))?.draftId).toBe(draft.draftId);
  // Asking again gives up the one it had, so a page that was loaded again finds it.
  expect((await take(drafts))?.draftId).toBe(draft.draftId);
  await drafts.save(written({ prompt: "Another" }), FIRST);
  const other = await drafts.take({ onlyThere: false }, SECOND, () => true);
  expect(other?.draftId).toBe(draft.draftId);
});

test("a message whose thread is being started is not offered again unless that fails", async () => {
  const drafts = opened();
  const draft = written();
  await drafts.save(draft, FIRST);
  let fail = () => {};
  const start = drafts.whileStarting(
    draft.draftId,
    () => new Promise<void>((_, reject) => (fail = () => reject(new Error("No thread")))),
  );
  expect(await take(drafts)).toBeUndefined();
  let settled = false;
  const settling = drafts.settled().then(() => (settled = true));
  await new Promise((next) => setImmediate(next));
  expect(settled).toBe(false);
  fail();
  await expect(start).rejects.toThrow("No thread");
  await settling;
  expect((await take(drafts))?.draftId).toBe(draft.draftId);
});

test("one message starts one thread, however often it is asked for", async () => {
  const drafts = opened();
  const draft = written();
  await drafts.save(draft, FIRST);
  const { open, wait } = gate();
  let starts = 0;
  const start = async () => {
    starts += 1;
    await wait;
    await markSent(drafts, draft);
    return "started";
  };
  const first = drafts.whileStarting(draft.draftId, start);
  await expect(drafts.whileStarting(draft.draftId, start)).rejects.toThrow("already started");
  expect(await take(drafts)).toBeUndefined();
  open();
  await expect(first).resolves.toBe("started");
  await expect(drafts.whileStarting(draft.draftId, start)).rejects.toThrow("already started");
  expect(starts).toBe(1);
  expect(await allKept()).toEqual([SECRET]);
});

test.describe("a message that is changed while its thread is being started", () => {
  const newer = () => written({ prompt: "Newer words", attachments: [picture()] });
  const failed = (drafts: NewThreadDrafts, id: string, wait: Promise<void>) =>
    drafts.whileStarting(id, async () => {
      await wait;
      throw new Error("No thread");
    });

  for (const saved of ["before", "after"] as const)
    for (const how of ["changed", "cleared"] as const)
      test(`only the newer one stays when that fails: ${how}, and saved ${saved} it does`, async () => {
        const drafts = opened();
        const old = written({ attachments: [picture("OLD")] });
        await drafts.save(old, FIRST);
        const { open, wait } = gate();
        const start = failed(drafts, old.draftId, wait);
        const cleared = { prompt: "", attachments: [] };
        const change = { ...newer(), ...(how === "cleared" ? cleared : {}) };
        const save = () => drafts.save({ ...change, insteadOf: old.draftId }, FIRST);
        if (saved === "before") {
          await save();
          // It can still succeed, or the app can end, so nothing is given up yet.
          expect(await allKept()).toEqual(how === "cleared" ? [SECRET] : ["Newer words", SECRET]);
        }
        open();
        await expect(start).rejects.toThrow("No thread");
        if (saved === "after") await save();
        expect(await allKept()).toEqual(how === "cleared" ? [] : ["Newer words"]);
      });

  test("the older one stays until the newer one is on disk", async () => {
    const drafts = opened();
    const [old, change] = [written(), newer()];
    await drafts.save(old, FIRST);
    const rename = files.rename;
    const full = mock.method(files, "rename", async (from: string, to: string) => {
      if (to.includes(change.draftId)) throw new Error("No space left");
      return rename(from, to);
    });
    const { open, wait } = gate();
    const start = failed(drafts, old.draftId, wait);
    const save = () => drafts.save({ ...change, insteadOf: old.draftId }, FIRST);
    await expect(save()).rejects.toThrow("No space left");
    open();
    await expect(start).rejects.toThrow("No thread");
    expect(await allKept()).toEqual([SECRET]);
    full.mock.restore();
    await save();
    expect(await allKept()).toEqual(["Newer words"]);
  });

  test("the older one stays when it was sent, and when another window shows it", async () => {
    const drafts = opened();
    const old = await sent(drafts);
    await drafts.save({ ...newer(), insteadOf: old.draftId }, FIRST);
    expect(await allKept()).toEqual(["Newer words", SECRET]);

    const again = opened();
    const shown = await again.take({ onlyThere: false }, SECOND, () => true);
    await again.save({ ...written({ prompt: "Third" }), insteadOf: shown!.draftId! }, FIRST);
    expect(await allKept()).toEqual(["Newer words", "Third", SECRET]);
  });
});

test("an arrival that was looked for earlier does not remove what was written since", async () => {
  const { draft, drafts, look } = await arrivedUnseen();
  expect(await take(drafts)).toEqual(draft);
  const { open, wait } = gate();
  look.file = async () => {
    await wait;
    return sessionFile(thread.sessionId);
  };
  const looking = drafts.removeArrived();
  await drafts.save({ ...draft, prompt: "Newer words" }, FIRST);
  // The window shows another one by now, so this one is on no page.
  await drafts.save(written({ prompt: "Another", rootWorkspaceId: "other" }), FIRST);
  open();
  await looking;
  expect(await take(opened(), { rootWorkspaceId: "folder" })).toEqual({
    ...draft,
    prompt: "Newer words",
  });
});

test("a draft that is on a page stays whole, also when it turns out to have arrived", async () => {
  const { draft, drafts, look } = await arrivedUnseen();
  expect(await take(drafts)).toEqual(draft);
  look.file = async () => sessionFile(thread.sessionId);
  await drafts.settled();
  // The page has the pictures from main, so it only brings the words.
  const { attachments, ...words } = draft;
  await drafts.save({ ...words, prompt: "Newer words" }, FIRST);
  expect(await take(opened())).toEqual({ ...draft, prompt: "Newer words", attachments });
});

test("a window that asks twice gets only what it asked for last", async () => {
  const drafts = opened();
  const [one, two] = ["one", "two"].map((folder) =>
    written({ rootWorkspaceId: folder, prompt: folder, attachments: [picture(folder)] }),
  );
  await drafts.save(one!, FIRST);
  await drafts.save(two!, FIRST);
  const [first, second] = await Promise.all([
    take(drafts, { rootWorkspaceId: "one" }),
    take(drafts, { rootWorkspaceId: "two" }),
  ]);
  expect(first).toBeUndefined();
  expect(second).toEqual(two);
  // So another window can have the first one, and only that.
  expect(await drafts.take({ onlyThere: false }, SECOND, () => true)).toEqual(one);
  expect(await allKept()).toEqual(["one", "two"]);
});

test("a very long first message is kept whole", async () => {
  const prompt = "0123456789".repeat(200_000);
  await opened().save(written({ prompt }), FIRST);
  expect((await take(opened()))?.prompt === prompt).toBe(true);
});

test("an id that could name another folder is refused", () => {
  const good = written();
  expect(expectNewThreadDraft(good)).toMatchObject(good);
  expect(expectNewThreadDraft({ ...good, insteadOf: good.draftId })).toMatchObject({
    insteadOf: good.draftId,
  });
  for (const id of [
    "../../elsewhere",
    "",
    `${good.draftId}/..`,
    `${good.draftId}\n`,
    7,
    undefined,
  ]) {
    expect(() => expectNewThreadDraft({ ...good, draftId: id }), String(id)).toThrow();
    if (id === undefined) continue;
    expect(() => expectNewThreadDraft({ ...good, insteadOf: id }), String(id)).toThrow();
    expect(
      () => expectStartThreadInput({ rootWorkspaceId: "x", environment: "local", draftId: id }),
      String(id),
    ).toThrow();
  }
});
