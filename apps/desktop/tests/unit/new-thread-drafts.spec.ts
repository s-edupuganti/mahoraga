import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
const picture: ComposerAttachment = {
  id: "picture",
  kind: "image",
  name: "shot.png",
  mimeType: "image/png",
  data: "AAAA",
};
const file: ComposerAttachment = {
  id: "file",
  kind: "file",
  name: "notes.txt",
  mimeType: "text/plain",
  fsPath: "/gone/notes.txt",
};

let home: string;
test.beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "nt-"));
  arrived = new Set();
});
test.afterEach(async () => {
  mock.restoreAll();
  mock.timers.reset();
  await rm(home, { recursive: true, force: true });
});

const root = () => join(home, "new-thread-drafts");
const onDisk = () => readdir(root(), { recursive: true }).catch(() => []);
/** The threads whose first message is on disk. */
let arrived: Set<string>;
/** Also as after the app was opened again: nothing is remembered but what is on disk. */
const opened = () => new NewThreadDrafts(home, async ({ sessionId }) => arrived.has(sessionId));
const thread = { workspaceId: "folder", sessionId: "thread" };
const written = (change: Partial<StartThreadInput> = {}) => ({
  draftId: randomUUID(),
  rootWorkspaceId: "folder",
  environment: "local" as const,
  prompt: SECRET,
  attachments: [],
  ...change,
});
const anywhere = { onlyThere: false };
const take = (drafts: NewThreadDrafts, input = {}, open: readonly number[] = [FIRST, SECOND]) =>
  drafts.take({ ...anywhere, ...input }, FIRST, (id) => open.includes(id));

test("everything written for a new thread comes back after the app is opened again", async () => {
  const draft = written({
    environment: "worktree",
    attachments: [picture, file],
    provider: "openai",
    modelId: "gpt",
    thinkingLevel: "high",
    extensionFlags: { plan: true, name: "x" },
  });
  await opened().save(draft, FIRST);
  const drafts = opened();
  expect(await take(drafts)).toEqual(draft);
  // Only the window that has it gets it.
  expect(await drafts.take(anywhere, SECOND, () => true)).toBeUndefined();
});

test("a save without attachments leaves the ones that are there", async () => {
  const { attachments, ...words } = written({ attachments: [picture] });
  const drafts = opened();
  await drafts.save({ ...words, attachments }, FIRST);
  await drafts.save({ ...words, prompt: "" }, FIRST);
  expect(await take(opened())).toEqual({ ...words, prompt: "", attachments });
});

test("a picture that is taken off is nowhere on disk", async () => {
  const drafts = opened();
  const draft = written({ attachments: [picture, file] });
  await drafts.save(draft, FIRST);
  await drafts.save({ ...draft, attachments: [file] }, FIRST);
  for (const name of await onDisk()) {
    if (name.endsWith(".json") || name.endsWith(".bak"))
      expect(await readFile(join(root(), name), "utf8")).not.toContain("shot.png");
  }
  await drafts.save({ ...draft, attachments: [] }, FIRST);
  expect((await onDisk()).filter((name) => name.includes("attachments"))).toEqual([]);
  expect((await take(opened()))?.attachments).toEqual([]);
});

for (const how of ["cleared", "sent"] as const) {
  test(`nothing stays of a draft that was ${how}, and a save on its way does not bring it back`, async () => {
    const drafts = opened();
    const draft = written({ attachments: [picture] });
    await drafts.save(draft, FIRST);
    await drafts.save({ ...draft, prompt: "More of it" }, FIRST);
    const last = drafts.save({ ...draft, prompt: "The last of it" }, FIRST);
    const gone =
      how === "sent"
        ? drafts.markSent(draft.draftId, thread)
        : drafts.save({ ...draft, prompt: " \n", attachments: [] }, FIRST);
    const late = how === "sent" ? drafts.save(draft, FIRST) : undefined;
    await Promise.all([last, gone, late]);
    arrived.add(thread.sessionId);
    await drafts.removeArrived(thread);
    expect(await onDisk()).toEqual([]);
    expect(await take(drafts)).toBeUndefined();
    expect(await take(opened())).toBeUndefined();
  });
}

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
  const asked = async (input: object) => (await take(opened(), input))?.draftId;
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
  await drafts.save(written({ prompt: "" }), FIRST);
  expect((await drafts.take(anywhere, SECOND, () => true))?.draftId).toBe(draft.draftId);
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

for (const arrives of [true, false]) {
  test(`a message sent as the app ends ${arrives ? "is only in its thread" : "that never arrived is a draft again"}`, async () => {
    const drafts = opened();
    const draft = written({ attachments: [picture] });
    await drafts.save(draft, FIRST);
    await drafts.markSent(draft.draftId, thread);
    // Until it has arrived it is neither offered nor gone.
    await drafts.removeArrived({ ...thread, sessionId: "another" });
    expect(await take(drafts)).toBeUndefined();
    if (arrives) arrived.add(thread.sessionId);
    // The first is a normal quit, which looks once more. The second is one that was killed.
    if (arrives) {
      await cp(root(), join(home, "copy"), { recursive: true });
      await drafts.settled();
      expect(await onDisk()).toEqual([]);
      await cp(join(home, "copy"), root(), { recursive: true });
    } else await drafts.settled();
    expect(await take(opened())).toEqual(arrives ? undefined : draft);
    expect((await onDisk()).length > 0).toBe(!arrives);
  });
}

test("damaged files cost no other draft, no text, and are not written to the log", async () => {
  const logged = mock.method(console, "error", () => {});
  const drafts = opened();
  const [good, damaged] = [written({ attachments: [picture] }), written()];
  await drafts.save(good, FIRST);
  await drafts.save(damaged, FIRST);
  await writeFile(join(root(), damaged.draftId, "draft.json"), `{"prompt": "${SECRET}`);
  await writeFile(join(root(), good.draftId, "attachments.json"), `["${SECRET}`);
  // Left by an app that was killed in its first save.
  const half = join(root(), randomUUID());
  await mkdir(half);
  await writeFile(join(half, "draft.json.1.tmp"), SECRET);

  const after = opened();
  expect(await take(after)).toEqual({ ...good, attachments: [] });
  expect(await onDisk()).toContain(join(damaged.draftId, "draft.json"));
  expect(await onDisk()).not.toContain(join(half.slice(root().length + 1)));
  const lines = logged.mock.calls.map(({ arguments: words }) => words.map(String).join(" "));
  expect(lines).toHaveLength(2);
  expect(lines.join("\n")).not.toContain(SECRET);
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
    if (id !== undefined)
      expect(() =>
        expectStartThreadInput({ rootWorkspaceId: "x", environment: "local", draftId: id }),
      ).toThrow();
  }
});
