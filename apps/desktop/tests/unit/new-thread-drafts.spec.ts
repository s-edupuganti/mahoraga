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
  new NewThreadDrafts(home, thatFit);
/** Lets no file be put in its place whose path the test names. */
function fullFor(isMeant: (to: string) => boolean) {
  const rename = files.rename;
  return mock.method(files, "rename", async (from: string, to: string) => {
    if (isMeant(to)) throw Object.assign(new Error("No space left"), { code: "ENOSPC" });
    return rename(from, to);
  });
}
const NOT_SAVED = expect.stringContaining("could not be saved on this Mac");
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
interface Entry {
  readonly type: string;
  readonly id: string;
  readonly parentId: string | null;
  readonly message?: object;
}
/**
 * What Pi does with a message: asks the handlers, may change it, appends it to its thread and then
 * to the file, and only then asks the model. When it cannot save it, it ends the run.
 */
function pi(drafts: NewThreadDrafts, sessionId = thread.sessionId) {
  const handlers: Record<string, ((event: object, ctx: object) => unknown)[]> = {};
  drafts.watch({
    on: (name: string, handler: never) => void (handlers[name] ??= []).push(handler),
  } as never);
  const entries: Entry[] = [];
  let leaf: string | null = null;
  const sessionManager = {
    getSessionId: () => sessionId,
    getLeafId: () => leaf,
    getSessionFile: () => {
      reads += 1;
      return sessionFile(sessionId);
    },
    getBranch: () => {
      const branch: Entry[] = [];
      for (let id = leaf; id !== null; id = branch[0]!.parentId)
        branch.unshift(entries.find((entry) => entry.id === id)!);
      return branch;
    },
  };
  const emit = async (type: string, event: object = {}) => {
    for (const handler of handlers[type] ?? [])
      await handler({ type, ...event }, { sessionManager });
  };
  const append = (entry: Omit<Entry, "id" | "parentId">) => {
    const whole = { ...entry, id: randomUUID().slice(0, 8), parentId: leaf };
    entries.push(whole);
    leaf = whole.id;
    return whole;
  };
  const write = (line: string) => writeFile(sessionFile(sessionId), line, { flag: "a" });
  const save = (entry: Entry) => write(`${JSON.stringify(entry)}\n`);
  let clock = 1_000;
  return {
    emit,
    append,
    save,
    leaveTo: (id: string | null) => void (leaf = id),
    say: async (
      said: Said,
      {
        saves = "whole",
        asks = saves === "whole",
        change = (given: Said) => given,
      }: {
        readonly saves?: "whole" | "half" | "nothing";
        readonly asks?: boolean;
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
      const entry = append({ type: "message", message });
      if (saves === "whole") await save(entry);
      if (saves === "half") await write(JSON.stringify(entry).slice(0, -20));
      if (asks) await emit("context");
      await emit("turn_end");
      return entry;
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
  markSent(drafts, draft);
  return draft;
}
function gate() {
  let open = () => {};
  const wait = new Promise<void>((done) => (open = done));
  return { open, wait };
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
      markSent(drafts, { ...draft, prompt: "The last of it" });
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
    const isOver = markSent(drafts, draft);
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
    await thisPi.say(same, { saves: "half", asks: true });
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

  test("it goes before the model is asked, so nothing stays while that works or is killed", async () => {
    const drafts = opened();
    await sent(drafts, { attachments: [picture()] });
    const asked: string[][] = [];
    const thisPi = pi(drafts);
    // Behind ours, as the request itself.
    const { emit } = thisPi;
    await emit("input", { source: "interactive", ...same });
    await emit("message_end", { message: { role: "user" } });
    await thisPi.save(thisPi.append({ type: "message", message: { role: "user" } }));
    expect(await onDisk()).not.toEqual([]);
    await emit("context");
    asked.push(await onDisk());
    expect(asked).toEqual([[]]);
    expect(await take(opened())).toBeUndefined();
  });

  test("one that Pi could not save was never sent, also when its line is saved later", async () => {
    for (const isTakenBack of [true, false]) {
      const drafts = opened();
      const draft = written({ attachments: [picture()] });
      await drafts.save(draft, FIRST);
      const isOver = markSent(drafts, draft);
      const thisPi = pi(drafts);
      const unsaved = await thisPi.say(same, { saves: "nothing" });
      isOver();
      // There is room again. What waited goes to the file, and so does a note that it was not sent.
      await thisPi.save(unsaved);
      if (isTakenBack) {
        thisPi.leaveTo(unsaved.parentId);
        await thisPi.save(thisPi.append({ type: "custom" }));
      }
      await thisPi.say({ text: "Something else" });
      await thisPi.emit("context");
      await stays(drafts, draft);
      await rm(root(), { recursive: true });
      await rm(sessionFile(thread.sessionId));
    }
  });

  test("a line that may not have reached the disk is no proof, until it has", async () => {
    mock.method(console, "error", () => {});
    const drafts = opened();
    const draft = await sent(drafts, { attachments: [picture()] });
    const thisPi = pi(drafts);
    const probe = await files.open(home, "r");
    await probe.close();
    const broken = mock.method(Object.getPrototypeOf(probe) as typeof probe, "sync", async () => {
      throw new Error("The disk is broken");
    });
    await thisPi.say(same);
    expect(broken.mock.callCount()).toBe(1);
    broken.mock.restore();
    expect(await take(opened())).toEqual(draft);
    // The next time that the model is asked in this run.
    await thisPi.emit("context");
    expect(await onDisk()).toEqual([]);
  });

  test("one that is sent again needs a new proof", async () => {
    const drafts = opened();
    const draft = await sent(drafts, { attachments: [picture()] });
    await pi(drafts).say(same, { saves: "nothing" });
    const again = opened();
    expect(await take(again)).toEqual(draft);
    const next = { ...thread, sessionId: "next" };
    markSent(again, draft, next);
    await pi(again).say(same);
    await stays(again, draft);
    const third = opened();
    expect(await take(third)).toEqual(draft);
    markSent(third, draft, next);
    await pi(third, next.sessionId).say(same);
    expect(await onDisk()).toEqual([]);
  });

  test("a thread's file is read once, and never for what comes later", async () => {
    const drafts = opened();
    await sent(drafts, { attachments: [picture()] });
    const thisPi = pi(drafts);
    await thisPi.say(same);
    expect(reads).toBe(1);
    for (let word = 0; word < 50; word += 1) await thisPi.emit("message_update");
    await thisPi.emit("context");
    await thisPi.say({ text: "Something else" });
    expect(reads).toBe(1);
  });
});

test("words never come back with the pictures of another save, wherever the app was stopped", async () => {
  mock.method(console, "error", () => {});
  for (const stoppedAt of ["attachments", "draft"] as const) {
    const drafts = opened();
    // As many pictures as before, so a count would not tell.
    const old = written({ prompt: "Old words", attachments: [picture("OLD1"), picture("OLD2")] });
    await drafts.save(old, FIRST);
    const stop = fullFor((to) => basename(to).startsWith(stoppedAt));
    const next = { ...old, prompt: "New words", attachments: [picture("NEW1"), picture("NEW2")] };
    expect(await drafts.save(next, FIRST)).toEqual(NOT_SAVED);
    expect(await take(opened()), stoppedAt).toEqual(old);
    stop.mock.restore();
    // An app that lives on saves it all with the next try.
    await drafts.save(next, FIRST);
    expect(await take(opened()), stoppedAt).toEqual(next);
    await rm(root(), { recursive: true });
  }
});

test("words that are saved after their pictures failed bring the pictures along", async () => {
  mock.method(console, "error", () => {});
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
  expect(await failed).toEqual(NOT_SAVED);
  // The page leaves out the pictures, for main has them.
  expect(await drafts.save(words, FIRST)).toBeUndefined();
  expect(await take(opened())).toEqual({ ...words, attachments: next.attachments });
  expect((await onDisk()).filter((name) => name.includes("attachments"))).toHaveLength(1);
});

test("quitting is told whether the disk has every first message", async () => {
  mock.method(console, "error", () => {});
  const drafts = opened();
  const full = fullFor(() => true);
  await drafts.save(written(), FIRST);
  expect(await drafts.settled()).toBe(false);
  full.mock.restore();
  expect(await drafts.settled()).toBe(true);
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
  await mkdir(sessionFile(thread.sessionId));
  await pi(drafts).say(
    { text: SECRET, images: imagesOf([picture()]) },
    { saves: "nothing", asks: true },
  );
  const other = written({ prompt: "Typed as the app quits", rootWorkspaceId: "other" });
  const saving = drafts.save(other, SECOND);
  await drafts.settled();
  await saving;
  const next = opened();
  expect(await take(next, { rootWorkspaceId: "folder", onlyThere: true })).toEqual(draft);
  expect(await take(next, { rootWorkspaceId: "other", onlyThere: true })).toEqual(other);
  expect(logged.mock.calls).toHaveLength(1);
  expect(logged.mock.calls.flatMap(({ arguments: given }) => given).join()).not.toContain(SECRET);
});

test.describe("what the disk does not take stays with the app, which says so", () => {
  let logged: ReturnType<typeof mock.method>;
  test.beforeEach(() => {
    logged = mock.method(console, "error", () => {});
  });
  const old = () => written({ prompt: "Old words", attachments: [picture("OLD")] });

  for (const stops of ["attachments", "draft", ""])
    test(`it is saved on quitting, although the page has another one: ${stops || "all"} fails`, async () => {
      const drafts = opened();
      const draft = old();
      await drafts.save(draft, FIRST);
      const full = fullFor((to) => basename(to).startsWith(stops));
      const next = { ...draft, prompt: "New words", attachments: [picture("NEW")] };
      expect(await drafts.save(next, FIRST)).toEqual(NOT_SAVED);
      // Nothing of the older one is given up for it.
      expect(await take(opened())).toEqual(draft);
      await drafts.save(written({ prompt: "Another folder", rootWorkspaceId: "other" }), FIRST);
      // It is all still here, also the pictures.
      expect(await take(drafts, { rootWorkspaceId: "folder" })).toEqual({
        ...next,
        problem: NOT_SAVED,
      });
      full.mock.restore();
      await drafts.settled();
      expect(await take(opened(), { rootWorkspaceId: "folder" })).toEqual(next);
      const names = await readdir(join(root(), draft.draftId));
      expect(names.filter((name) => name.startsWith("attachments"))).toHaveLength(1);
      expect(names.filter((name) => name.endsWith(".tmp"))).toEqual([]);
      expect(await take(drafts, { rootWorkspaceId: "folder" })).toEqual(next);
      const lines = logged.mock.calls.flatMap(({ arguments: words }) => words).join("\n");
      expect(lines).toContain("ENOSPC");
      expect(lines).not.toContain("words");
      expect(lines).not.toContain(home);
    });

  test("a save failure follows an empty folder and its own saved message until retry", async () => {
    const drafts = opened();
    const first = old();
    const second = written({ rootWorkspaceId: "other", prompt: "Other words" });
    const from = { rootWorkspaceId: "other", onlyThere: true };
    const full = fullFor((to) => to.includes(first.draftId));
    expect(await drafts.save(first, FIRST)).toEqual(NOT_SAVED);
    expect(await take(drafts, from)).toEqual({
      rootWorkspaceId: "other",
      environment: "local",
      problem: NOT_SAVED,
    });
    expect(await drafts.save(second, FIRST)).toEqual(NOT_SAVED);
    expect(await take(drafts, from)).toEqual({ ...second, problem: NOT_SAVED });
    full.mock.restore();
    await drafts.settled();
    expect(await take(drafts, from)).toEqual(second);
    expect(await drafts.save(second, FIRST)).toBeUndefined();
  });

  test("it is tried again while the app is open, also when nothing is typed", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const until = async (isSo: () => boolean | Promise<boolean>) => {
      while (!(await isSo())) await new Promise((next) => setImmediate(next));
    };
    const drafts = opened();
    const draft = old();
    const full = fullFor(() => true);
    await drafts.save(draft, FIRST);
    mock.timers.tick(60_000);
    // It fails again, so there is another try.
    await until(() => full.mock.callCount() === 2);
    await drafts.save(written({ prompt: "Later" }), FIRST);
    // Once for each, and not for every try.
    expect(logged.mock.calls).toHaveLength(2);
    full.mock.restore();
    mock.timers.tick(60_000);
    await until(
      async () => (await onDisk()).filter((name) => name.endsWith("draft.json")).length === 2,
    );
    expect(await allKept()).toEqual(["Later", "Old words"]);
  });

  test("a save that a newer one overtook does not say that it is on disk when neither is", async () => {
    const drafts = opened();
    const draft = old();
    await drafts.save(draft, FIRST);
    fullFor((to) => to.includes(draft.draftId));
    const both = ["New words", "Newer words"].map((prompt) =>
      drafts.save({ ...draft, prompt }, FIRST),
    );
    expect(await Promise.all(both)).toEqual([NOT_SAVED, NOT_SAVED]);
    expect(await take(opened())).toEqual(draft);
  });

  test("what was cleared goes as soon as that is possible, and does not come back meanwhile", async () => {
    const drafts = opened();
    const draft = old();
    await drafts.save(draft, FIRST);
    const full = fullFor((to) => to.endsWith(".removed"));
    expect(await drafts.save({ ...draft, prompt: "", attachments: [] }, FIRST)).toContain(
      "could not be removed",
    );
    expect(await take(drafts)).toBeUndefined();
    full.mock.restore();
    await drafts.settled();
    expect(await onDisk()).toEqual([]);
  });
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
  // The page says it once, and only of the one that has words.
  const problem = expect.stringContaining("cannot be read");
  expect(await take(drafts)).toEqual({ ...good, problem });
  expect(await take(drafts)).toEqual(good);
  await drafts.settled();
  for (const [name, words] of Object.entries(there))
    expect(await readFile(join(root(), name), "utf8"), name).toBe(words);
  expect(await onDisk()).not.toContain(basename(removed));
  const lines = logged.mock.calls.map(({ arguments: words }) => words.map(String).join(" "));
  expect(lines).toHaveLength(3);
  expect(lines.join("\n")).not.toContain(SECRET);

  const elsewhere = { rootWorkspaceId: "other", onlyThere: true };
  expect(await take(opened(), elsewhere)).toMatchObject({ rootWorkspaceId: "other", problem });
  await rm(join(root(), damaged), { recursive: true });
  expect(await take(opened(), elsewhere)).toBeUndefined();
});

test("when none can be read at all, the page says so", async () => {
  mock.method(console, "error", () => {});
  await writeFile(root(), "not a folder");
  const problem = expect.stringContaining("cannot be read");
  expect(await take(opened())).toMatchObject({ problem });
});

test("quitting right after the start saves what was typed before all were read", async () => {
  await opened().save(written(), FIRST);
  const drafts = opened();
  const saving = drafts.save(written({ prompt: "Typed at once" }), FIRST);
  await drafts.settled();
  expect(await allKept()).toEqual(["Typed at once", SECRET]);
  await saving;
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
    markSent(drafts, draft);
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

test.describe("a message whose thread is being started, when that fails", () => {
  /** Starts a thread with a kept message, which fails once it is told to. */
  async function failing(drafts: NewThreadDrafts) {
    const old = written({ attachments: [picture("OLD")] });
    await drafts.save(old, FIRST);
    const { open, wait } = gate();
    const start = drafts.whileStarting(old.draftId, async () => {
      await wait;
      throw new Error("No thread");
    });
    const fail = async () => {
      open();
      await expect(start).rejects.toThrow("No thread");
    };
    return { old, fail };
  }
  const clear = (drafts: NewThreadDrafts, draft: ReturnType<typeof written>) =>
    drafts.save({ ...draft, prompt: "", attachments: [] }, FIRST);
  const other = () => written({ prompt: "Another message", attachments: [picture()] });

  test("both stay when another one was written meanwhile", async () => {
    const drafts = opened();
    const { old, fail } = await failing(drafts);
    const next = other();
    await drafts.save(next, FIRST);
    await fail();
    expect(await allKept()).toEqual(["Another message", SECRET]);
    // The page has the newer one, so the older one is free.
    expect(await take(drafts, {}, [])).toMatchObject({ draftId: next.draftId });
    expect(await drafts.take({ onlyThere: false }, SECOND, () => true)).toEqual(old);
  });

  test("the first one stays also when the other one is never saved, however often that is tried", async () => {
    mock.method(console, "error", () => {});
    const drafts = opened();
    const { old, fail } = await failing(drafts);
    const next = other();
    const full = fullFor((to) => to.includes(next.draftId));
    const saves = ["Another", "Another message"].map((prompt) =>
      drafts.save({ ...next, prompt }, FIRST),
    );
    await fail();
    expect(await Promise.all(saves)).toEqual([NOT_SAVED, NOT_SAVED]);
    expect(await take(opened())).toEqual(old);
    full.mock.restore();
    await drafts.settled();
    expect(await allKept()).toEqual(["Another message", SECRET]);
  });

  test("it stays cleared when it was cleared, but only once that is sure", async () => {
    const drafts = opened();
    const { old, fail } = await failing(drafts);
    await clear(drafts, old);
    // It can still be sent, or the app can end.
    expect(await take(opened())).toEqual(old);
    const quitting = drafts.settled();
    const failed = fail();
    await quitting;
    expect(await onDisk()).toEqual([]);
    await failed;
    expect(await take(drafts)).toBeUndefined();
  });

  test("quitting saves what waits before it waits for a start that may never end", async () => {
    mock.method(console, "error", () => {});
    const drafts = opened();
    const { fail } = await failing(drafts);
    const full = fullFor(() => true);
    expect(await drafts.save(other(), FIRST)).toEqual(NOT_SAVED);
    full.mock.restore();
    const quitting = drafts.settled();
    await expect.poll(allKept).toEqual(["Another message", SECRET]);
    await fail();
    await quitting;
  });

  test("one that was cleared after that is cleared at once", async () => {
    const drafts = opened();
    const { old, fail } = await failing(drafts);
    await fail();
    await clear(drafts, old);
    expect(await onDisk()).toEqual([]);
  });

  test("one that was only cleared to write another one stays", async () => {
    const drafts = opened();
    const { old, fail } = await failing(drafts);
    await clear(drafts, old);
    await drafts.save(old, FIRST);
    await drafts.save(other(), FIRST);
    await fail();
    expect(await allKept()).toEqual(["Another message", SECRET]);
  });

  test("one that was cleared and sent goes only once it is in its thread", async () => {
    const drafts = opened();
    const draft = written();
    await drafts.save(draft, FIRST);
    const { open, wait } = gate();
    const start = drafts.whileStarting(draft.draftId, async () => {
      await wait;
      markSent(drafts, draft);
    });
    await clear(drafts, draft);
    open();
    await start;
    expect(await take(opened())).toEqual(draft);
    await pi(drafts).say({ text: SECRET });
    expect(await onDisk()).toEqual([]);
  });
});

test("quitting waits for a first message that is being saved, not for one that is not", async () => {
  const drafts = opened();
  const draft = await sent(drafts);
  await drafts.settled();
  const thisPi = pi(drafts);
  await thisPi.emit("input", { source: "interactive", text: SECRET });
  await drafts.settled();
  const message = { role: "user", content: SECRET };
  await thisPi.emit("message_end", { message });
  let settled = false;
  const settling = drafts.settled().then(() => (settled = true));
  await thisPi.save(thisPi.append({ type: "message", message }));
  await new Promise((next) => setImmediate(next));
  expect(settled).toBe(false);
  expect(await take(opened())).toEqual(draft);
  await thisPi.emit("context");
  await settling;
  expect(await onDisk()).toEqual([]);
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
    expect(
      () => expectStartThreadInput({ rootWorkspaceId: "x", environment: "local", draftId: id }),
      String(id),
    ).toThrow();
  }
});
