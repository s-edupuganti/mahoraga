import assert from "node:assert/strict";
import fs, { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { copySession, openSession as openHeld, viewSession } from "../dist/session-history.js";
import { keepUnsavedEntries } from "../dist/session-saving.js";
import { transcriptFromSession } from "../dist/session-supervisor-utils.js";

const LOST = "«not saved»";
const UNSURE = "«not saved, order unsure»";

/** For the one that holds the file. */
const openSession = (file: string) => openHeld(file, () => undefined);
const user = (text: string) => ({ role: "user" as const, content: text, timestamp: 1 });
const answer = (text: string, calls: readonly string[] = []) => ({
  role: "assistant" as const,
  content: [
    { type: "text" as const, text },
    ...calls.map((id) => ({ type: "toolCall" as const, id, name: "bash", arguments: { n: id } })),
  ],
  api: "fixture",
  provider: "fixture",
  model: "fixture",
  stopReason: calls.length ? ("toolUse" as const) : ("stop" as const),
  timestamp: 1,
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
});
const result = (id: string, text: string) => ({
  role: "toolResult" as const,
  toolCallId: id,
  toolName: "bash",
  content: [{ type: "text" as const, text }],
  isError: false,
  timestamp: 1,
});

/** A thread saved by Pi itself: a question and an answer for each word. */
function saved(...words: readonly string[]) {
  const folder = mkdtempSync(join(tmpdir(), "history-"));
  const manager = SessionManager.create(folder, folder);
  const say = (word: string) => {
    manager.appendMessage(user(word));
    return manager.appendMessage(answer(`${word}!`));
  };
  words.forEach(say);
  const file = manager.getSessionFile()!;
  const lines = () => readFileSync(file, "utf8").split("\n").filter(Boolean);
  return {
    folder,
    file,
    manager,
    say,
    lines,
    /** Changes the line that holds this text, as a full disk or a bad block does. */
    damage: (text: string, change: (line: string) => string) =>
      writeFileSync(
        file,
        readFileSync(file, "utf8")
          .split(/(?<=\n)/)
          .map((line) => (line.includes(`"${text}"`) ? change(line) : line))
          .join(""),
      ),
  };
}

const entryOf = (line: string) => JSON.parse(line) as SessionEntry;
/** Cut after the entry's own fields, so where it belongs can still be read. */
const half = (line: string) => line.slice(0, line.indexOf('"message":') + 30);
const gone = () => "";
const nothingLeft = (line: string) => `${line.slice(0, 12)}\n`;

function words(message: { readonly content?: unknown; readonly summary?: string }): string {
  const { content, summary } = message;
  const text =
    summary ??
    (typeof content === "string"
      ? content
      : (content as { text?: string }[]).map((part) => part.text ?? "").join(""));
  if (!text.startsWith("Something here could not be saved")) return text;
  return text.includes("not certain") ? UNSURE : LOST;
}
const forModel = (manager: SessionManager) =>
  manager.buildSessionContext().messages.map((message) => words(message as never));
const forPerson = (manager: SessionManager) =>
  transcriptFromSession(manager).flatMap((item) =>
    item.kind === "message" || item.kind === "custom"
      ? [words({ content: item.text })]
      : item.kind === "tool"
        ? [`tool ${item.callId} ${item.status}`]
        : [],
  );

/** Opens it both ways. Nothing in the file may change, and both must see the same. */
async function opened(file: string): Promise<SessionManager> {
  const before = readFileSync(file);
  const viewed = viewSession(file);
  assert.deepEqual(readFileSync(file), before, "viewing leaves the file alone");
  const manager = await openSession(file);
  const after = readFileSync(file);
  assert.deepEqual(after.subarray(0, before.length), before, "opening keeps every byte");
  assert.ok(after.length - before.length <= 1, "at most the end of the last line is added");
  assert.deepEqual(forPerson(viewed), forPerson(manager));
  assert.deepEqual(forModel(viewed), forModel(manager));
  return manager;
}

async function shows(file: string, expected: readonly string[]) {
  const manager = await opened(file);
  assert.deepEqual(forPerson(manager), expected);
  assert.deepEqual(forModel(manager), expected);
  return manager;
}

await test("a whole thread opens exactly as Pi opens it, and is not touched", async () => {
  const chat = saved("one", "two");
  const manager = await shows(chat.file, ["one", "one!", "two", "two!"]);
  assert.deepEqual(manager.getEntries(), SessionManager.open(chat.file).getEntries());
  assert.deepEqual(readdirSync(chat.folder).length, 1);
});

await test("a line that is gone leaves one note, and everything else in its order", async () => {
  const chat = saved("one", "two", "three");
  chat.damage("two!", gone);
  await shows(chat.file, ["one", "one!", "two", UNSURE, "three", "three!"]);
});

await test("a damaged line that still says where it belongs is certain", async () => {
  const chat = saved("one", "two", "three");
  chat.damage("two!", (line) => `${half(line)}\n`);
  await shows(chat.file, ["one", "one!", "two", LOST, "three", "three!"]);
});

await test("a full disk: the half line and the message written right behind it", async () => {
  const chat = saved("one", "two", "three");
  // Pi wrote half of the answer, nothing of its note about the failure, then went on.
  chat.damage("two!", half);
  assert.equal(chat.lines().length, 6, "two entries share a line");
  await shows(chat.file, ["one", "one!", "two", LOST, "three", "three!"]);
});

await test("several losses in a row leave one note", async () => {
  const chat = saved("one", "two", "three");
  chat.damage("two!", half);
  chat.damage("two", half);
  assert.equal(chat.lines().length, 5, "three entries share a line");
  await shows(chat.file, ["one", "one!", LOST, "three", "three!"]);
  const more = saved("one", "two", "three");
  more.damage("two", half);
  more.damage("two!", gone);
  await shows(more.file, ["one", "one!", UNSURE, "three", "three!"]);
});

await test("two gaps", async () => {
  const chat = saved("one", "two", "three", "four");
  chat.damage("one!", (line) => `${half(line)}\n`);
  chat.damage("three", nothingLeft);
  await shows(chat.file, ["one", LOST, "two", "two!", UNSURE, "three!", "four", "four!"]);
});

await test("the very first entries are lost", async () => {
  const chat = saved("one", "two");
  chat.damage("one", gone);
  await shows(chat.file, [UNSURE, "one!", "two", "two!"]);
});

await test("a gap at a branch does not pull in the other branch", async () => {
  const chat = saved("one", "two", "three");
  const two = entryOf(chat.lines()[4]!).id;
  chat.manager.branch(two);
  chat.say("other");
  chat.damage("other", half);
  await shows(chat.file, ["one", "one!", "two", "two!", LOST, "other!"]);
});

await test("without a trace of the branch point more is shown, and it says so", async () => {
  const chat = saved("one", "two");
  chat.manager.branch(entryOf(chat.lines()[2]!).id);
  chat.say("other");
  chat.damage("other", gone);
  await shows(chat.file, ["one", "one!", "two", "two!", UNSURE, "other!"]);
});

await test("a half line before a gap still tells which branch it was", async () => {
  const chat = saved("one", "two");
  chat.manager.branch(entryOf(chat.lines()[2]!).id);
  chat.say("other");
  chat.say("three");
  chat.damage("other", (line) => `${half(line)}\n`);
  chat.damage("other!", gone);
  await shows(chat.file, ["one", "one!", UNSURE, "three", "three!"]);
});

await test("a gap after a saved note hides nothing that was said before the note was saved", async () => {
  const chat = saved("one", "two");
  chat.damage("one!", gone);
  const manager = await opened(chat.file);
  keepUnsavedEntries(manager);
  const note = manager.getEntries().find(({ type }) => type === "custom_message")!;
  manager.appendLabelChange(note.id, "marked");
  manager.appendMessage(user("three"));
  chat.damage("marked", gone);
  await shows(chat.file, ["one", UNSURE, "two", "two!", UNSURE, "three"]);
});

await test("branches from a lost message stay branches", async () => {
  const chat = saved("one", "two");
  const lost = entryOf(chat.lines()[2]!).id;
  chat.manager.branch(lost);
  chat.say("other");
  chat.damage("one!", gone);
  const manager = await shows(chat.file, ["one", UNSURE, "other", "other!"]);
  assert.equal(manager.getChildren(lost).length, 2);
  manager.branch(entryOf(chat.lines()[3]!).id);
  assert.deepEqual(forModel(manager), ["one", UNSURE, "two", "two!"]);
});

await test("zeros or half a line at the end lose nothing else, and the thread goes on", async () => {
  for (const end of ["\0".repeat(5000), '{"type":"message","id":"abc', `${"\0".repeat(100)}\n`]) {
    const chat = saved("one");
    fs.appendFileSync(chat.file, end);
    const manager = await shows(chat.file, ["one", "one!"]);
    manager.appendMessage(user("two"));
    await shows(chat.file, ["one", "one!", "two"]);
  }
});

await test("a message right behind zeros is found", async () => {
  const chat = saved("one", "two");
  chat.damage("two", (line) => `${"\0".repeat(300)}${line}`);
  await shows(chat.file, ["one", "one!", "two", "two!"]);
});

await test("millions of zeros between two entries take no time", async () => {
  const chat = saved("one", "two");
  chat.damage("two", (line) => `${line.trimEnd()}${"\0".repeat(5_000_000)}`);
  await shows(chat.file, ["one", "one!", "two", "two!"]);
});

await test("the last message counts, also when it shares a line with a half one", async () => {
  const chat = saved("one", "two");
  chat.damage("two", half);
  await shows(chat.file, ["one", "one!", LOST, "two!"]);
});

await test("new messages after a gap are saved behind the last one, and it stays right", async () => {
  const chat = saved("one", "two", "three");
  chat.damage("two!", half);
  const before = readFileSync(chat.file);
  const manager = await opened(chat.file);
  manager.appendMessage(user("four"));
  const after = readFileSync(chat.file);
  assert.deepEqual(after.subarray(0, before.length), before);
  assert.equal(after.subarray(before.length).toString().trim().split("\n").length, 1);
  await shows(chat.file, ["one", "one!", "two", LOST, "three", "three!", "four"]);
});

for (const [what, lostText, between] of [
  ["call", '"toolCall"', true],
  ["first result", '"result a"', true],
  ["first result", '"result a"', false],
] as const) {
  await test(`a lost ${what}${between ? " and a title in between" : ""}: no result without its call`, async () => {
    const folder = mkdtempSync(join(tmpdir(), "history-"));
    const pi = SessionManager.create(folder, folder);
    pi.appendMessage(user("do it"));
    pi.appendMessage(answer("doing", ["a", "b"]));
    if (between) pi.appendSessionInfo("A title that came meanwhile");
    pi.appendMessage(result("a", "result a"));
    if (between) pi.appendModelChange("fixture", "fixture");
    pi.appendMessage(result("b", "result b"));
    pi.appendMessage(answer("done"));
    const file = pi.getSessionFile()!;
    const lines = readFileSync(file, "utf8").split(/(?<=\n)/);
    writeFileSync(file, lines.filter((line) => !line.includes(lostText)).join(""));
    const manager = await opened(file);
    const { messages } = manager.buildSessionContext();
    assert.ok(messages.every(({ role }) => role !== "toolResult"));
    const told = messages.map((message) => words(message as never));
    assert.ok(told.some((text) => text.endsWith("result b")) && told.includes(UNSURE));
    assert.ok(forPerson(manager).includes("tool b success"), "the step keeps its own row");
  });
}

await test("a result whose call was lost still reaches the model, in a form a service accepts", async () => {
  const folder = mkdtempSync(join(tmpdir(), "history-"));
  const pi = SessionManager.create(folder, folder);
  pi.appendMessage(user("do it"));
  const call = pi.appendMessage(answer("doing", ["a", "b"]));
  pi.appendMessage(result("a", "result a"));
  pi.appendMessage(result("b", "result b"));
  pi.appendMessage(answer("done"));
  const file = pi.getSessionFile()!;
  const all = readFileSync(file, "utf8");
  writeFileSync(
    file,
    all
      .split("\n")
      .filter((line) => !line.includes(`"id":"${call}"`))
      .join("\n"),
  );
  const manager = await opened(file);
  const { messages } = manager.buildSessionContext();
  assert.deepEqual(
    messages.filter(({ role }) => role === "toolResult"),
    [],
  );
  const told = messages.map((message) => words(message as never));
  assert.deepEqual(told.slice(0, 2), ["do it", UNSURE]);
  assert.match(told[2]!, /bash.*result a$/s);
  assert.match(told[3]!, /bash.*result b$/s);
  assert.deepEqual(told.slice(4), ["done"]);
  assert.deepEqual(forPerson(manager), [
    "do it",
    UNSURE,
    "tool a success",
    "tool b success",
    "done",
  ]);
});

await test("a stray result, told as text, does not leave another result without its call", async () => {
  const chat = saved("one", "two");
  chat.manager.appendMessage(answer("doing", ["a"]));
  chat.manager.appendMessage(result("unknown", "a stray result"));
  chat.manager.appendMessage(result("a", "result a"));
  chat.manager.appendMessage(answer("done"));
  chat.damage("one!", gone);
  const { messages } = (await opened(chat.file)).buildSessionContext();
  assert.deepEqual(
    messages.filter(({ role }) => role === "toolResult"),
    [],
  );
});

await test("what a summary kept is still there when its first message was lost", async () => {
  const chat = saved("one", "two", "three");
  chat.manager.appendCompaction("in short", entryOf(chat.lines()[3]!).id, 10);
  chat.say("four");
  chat.damage("two", gone);
  const kept = ["two!", "three", "three!", "four", "four!"];
  await shows(chat.file, ["in short", UNSURE, ...kept]);
  // Nothing names the first one it kept any more, so all of it is shown.
  chat.damage("two!", gone);
  await shows(chat.file, ["in short", "one", "one!", UNSURE, ...kept.slice(1)]);
});

await test("a copy of a thread with a gap is whole", async () => {
  const chat = saved("one", "two", "three");
  chat.damage("two!", half);
  // Someone else holds the thread, and is in the middle of a line.
  fs.appendFileSync(chat.file, '{"type":"message","id":"half');
  const source = readFileSync(chat.file);
  const target = mkdtempSync(join(tmpdir(), "history-copy-"));
  const last = viewSession(chat.file).getLeafId()!;
  const copy = copySession(chat.file, last, "/a/folder", target);
  const plain = SessionManager.open(copy.getSessionFile()!);
  assert.deepEqual(forPerson(plain), ["one", "one!", "two", LOST, "three", "three!"]);
  assert.equal(plain.getCwd(), "/a/folder");
  assert.equal(plain.getHeader()?.parentSession, chat.file);
  assert.deepEqual(readFileSync(chat.file), source, "the thread itself is only read");
  assert.deepEqual(readdirSync(target).length, 1);
  copy.appendMessage(user("four"));
  assert.deepEqual(readFileSync(chat.file), source, "also when the copy goes on");
});

/** Files as Pi wrote them before entries had ids (1) and before hook messages were renamed (2). */
function older(version: 1 | 2) {
  const chat = saved("one", "two", "three");
  const lines = chat.lines().map((line) => JSON.parse(line) as Record<string, unknown>);
  writeFileSync(
    chat.file,
    lines
      .map((line) => {
        if (line.type === "session") line.version = version === 1 ? undefined : 2;
        else if (version === 1) {
          delete line.id;
          delete line.parentId;
        }
        return `${JSON.stringify(line)}\n`;
      })
      .join(""),
  );
  return chat;
}

for (const version of [1, 2] as const) {
  await test(`a file of version ${version} is brought up to date, and its original is kept`, async () => {
    for (const damaged of [false, true]) {
      const chat = older(version);
      if (damaged) chat.damage("two!", (line) => line.slice(0, line.indexOf('"message":') + 30));
      const original = readFileSync(chat.file);
      const viewed = viewSession(chat.file);
      assert.deepEqual(readFileSync(chat.file), original, "looking at it changes nothing");
      assert.deepEqual(readdirSync(chat.folder).length, 1);
      const manager = await openSession(chat.file);
      const shown = forPerson(manager);
      assert.deepEqual(viewed.getEntries(), manager.getEntries(), "the entries keep their ids");
      const expected = ["one", "one!", "two", ...(damaged ? [] : ["two!"]), "three", "three!"];
      assert.deepEqual(
        shown.filter((text) => text !== LOST),
        expected,
      );
      const kept = readdirSync(chat.folder).filter((name) => !name.endsWith(".jsonl"));
      assert.equal(kept.length, 1);
      assert.deepEqual(readFileSync(join(chat.folder, kept[0]!)), original);
      manager.appendMessage(user("four"));
      assert.deepEqual(forPerson(await openSession(chat.file)), [...shown, "four"]);
      assert.equal(readdirSync(chat.folder).length, 2, "the original is kept once");
    }
  });
}

await test("a summary in a file of version 1 still says from where on the thread was kept", async () => {
  const chat = older(1);
  // Version 1 names the place in the file, counted from its first line.
  const firstKeptEntryIndex = chat.lines().findIndex((line) => line.includes('"three"'));
  const summary = { type: "compaction", timestamp: "", summary: "About one", tokensBefore: 1 };
  fs.appendFileSync(chat.file, `${JSON.stringify({ ...summary, firstKeptEntryIndex })}\n`);
  assert.deepEqual(forModel(viewSession(chat.file)), ["About one", "three", "three!"]);
  assert.deepEqual(forModel(await openSession(chat.file)), ["About one", "three", "three!"]);
});

await test("an older file is not replaced under another writer, and a scratch file of theirs stays", async (t) => {
  for (const version of [1, 2] as const) {
    for (const [when, step] of [
      ["while it is written anew", "fsyncSync"],
      ["right before it is replaced", "linkSync"],
    ] as const) {
      await t.test(`version ${version}, they add to it ${when}`, async (t) => {
        const chat = older(version);
        const theirs = `${JSON.stringify({ type: "message", message: user("From the terminal") })}\n`;
        // As an earlier version of this app, or a kill, leaves it.
        writeFileSync(`${chat.file}.new`, "theirs");
        const real = fs[step] as (...args: unknown[]) => void;
        t.mock.method(fs, step, (...args: unknown[]) => {
          fs.appendFileSync(chat.file, theirs);
          return real(...args);
        });
        syncBuiltinESMExports();
        const before = readFileSync(chat.file, "utf8");
        await assert.rejects(openSession(chat.file), /another program was writing to it/);
        t.mock.restoreAll();
        syncBuiltinESMExports();
        assert.equal(readFileSync(chat.file, "utf8"), before + theirs);
        assert.equal(readdirSync(chat.folder).length, 2, "nothing of this attempt is left");
        assert.equal(readFileSync(`${chat.file}.new`, "utf8"), "theirs");
        assert.ok(forPerson(viewSession(chat.file)).includes("From the terminal"));
        await openSession(chat.file);
      });
    }
  }
});

await test("an older file that was not held to its end is left as it is", async () => {
  const chat = older(1);
  const original = readFileSync(chat.file);
  let asked = 0;
  const lost = () => {
    asked += 1;
    if (asked > 1) throw new Error("Taken over");
  };
  await assert.rejects(openHeld(chat.file, lost), /Taken over/);
  assert.equal(asked, 2);
  assert.deepEqual(readFileSync(chat.file), original);
  assert.equal(readdirSync(chat.folder).length, 1);
});

await test("an older file that is opened three times at once keeps one original", async () => {
  for (const version of [1, 2] as const) {
    const chat = older(version);
    const original = readFileSync(chat.file);
    const all = await Promise.all(
      [viewSession, openSession, openSession, viewSession].map((open) => open(chat.file)),
    );
    for (const each of all) assert.deepEqual(each.getEntries(), all[0]!.getEntries());
    const kept = readdirSync(chat.folder).filter((name) => !name.endsWith(".jsonl"));
    assert.equal(kept.length, 1);
    assert.deepEqual(readFileSync(join(chat.folder, kept[0]!)), original);
  }
});

type Step = "writeFileSync" | "linkSync" | "copyFileSync" | "renameSync";

/** Makes these file operations fail, as a full disk or a kill at that moment does. */
function failing(t: TestContext, ...steps: readonly Step[]) {
  const real = { ...fs };
  for (const step of steps) {
    (fs as Record<string, unknown>)[step] = (target: unknown, text: unknown) => {
      if (step === "writeFileSync") real.writeFileSync(target as number, String(text).slice(0, 40));
      throw Object.assign(new Error("ENOSPC: no space, '/a/path'"), { code: "ENOSPC" });
    };
  }
  syncBuiltinESMExports();
  const restore = () => {
    for (const step of steps) (fs as Record<string, unknown>)[step] = real[step];
    syncBuiltinESMExports();
  };
  t.after(restore);
  return restore;
}

await test("a disk that has no second names for a file keeps a copy of the original", async (t) => {
  const chat = older(1);
  const original = readFileSync(chat.file);
  failing(t, "linkSync");
  await openSession(chat.file);
  const kept = readdirSync(chat.folder).filter((name) => !name.endsWith(".jsonl"));
  assert.equal(kept.length, 1);
  assert.deepEqual(readFileSync(join(chat.folder, kept[0]!)), original);
});

for (const steps of [["writeFileSync"], ["linkSync", "copyFileSync"], ["renameSync"]] as const) {
  await test(`bringing a file up to date that stops at ${steps.at(-1)} loses nothing`, async (t) => {
    const chat = older(1);
    const original = readFileSync(chat.file);
    const restore = failing(t, ...steps);
    await assert.rejects(openSession(chat.file), (error: Error) => {
      assert.match(error.message, /no room left on the disk/);
      assert.doesNotMatch(error.message, /\/|ENOSPC/);
      return true;
    });
    const all = ["one", "one!", "two", "two!", "three", "three!"];
    assert.deepEqual(forPerson(viewSession(chat.file)), all, "it can still be read");
    restore();
    assert.deepEqual(readFileSync(chat.file), original);
    await openSession(chat.file);
    const kept = readdirSync(chat.folder).filter((name) => !name.endsWith(".jsonl"));
    assert.equal(kept.length, 1);
    assert.deepEqual(readFileSync(join(chat.folder, kept[0]!)), original);
  });
}

await test("a damaged first line: the rest can be read, and the file is left alone", async () => {
  const chat = saved("one");
  const before = `{"type":"sess\n${chat.lines().slice(1).join("\n")}\n`;
  writeFileSync(chat.file, before);
  assert.deepEqual(forPerson(viewSession(chat.file)), ["one", "one!"]);
  await assert.rejects(openSession(chat.file), /the start of its file is damaged[^/]*$/);
  assert.equal(readFileSync(chat.file, "utf8"), before);
});

await test("entries that follow each other in a circle are all shown", async () => {
  const chat = saved("one", "two", "three");
  const parentOf: Record<string, string> = { two: "three", three: "two!", "two!": "two" };
  const entries = chat.lines().map((line) => JSON.parse(line) as Record<string, unknown>);
  const idOf = (text: string) =>
    entries.find((entry) => JSON.stringify(entry).includes(`"${text}"`))?.id;
  for (const [text, parent] of Object.entries(parentOf)) {
    const entry = entries.find(({ id }) => id === idOf(text))!;
    entry.parentId = idOf(parent);
  }
  writeFileSync(chat.file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  const manager = await opened(chat.file);
  assert.deepEqual(forPerson(manager), ["one", "one!", "two", "two!", "three", "three!"]);
});

/** Whether every entry in the file has its parent there, as any program reads it. */
function parentsAreThere(file: string): boolean {
  const entries = readFileSync(file, "utf8")
    .split("\n")
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as SessionEntry];
      } catch {
        return [];
      }
    });
  return entries.every(({ parentId }) => !parentId || entries.some(({ id }) => id === parentId));
}

await test("going on from a note saves the note first, once, and the thread stays the same", async () => {
  const chat = saved("one", "two");
  chat.damage("one!", gone);
  const manager = await opened(chat.file);
  keepUnsavedEntries(manager);
  const note = manager.getEntries().find(({ type }) => type === "custom_message")!;
  manager.branch(note.id);
  manager.appendMessage(user("other"));
  manager.branch(note.id);
  manager.appendMessage(user("another"));
  assert.equal(chat.lines().filter((line) => line.includes(`"id":"${note.id}"`)).length, 1);
  assert.ok(parentsAreThere(chat.file));
  const expected = ["one", UNSURE, "another"];
  assert.deepEqual(forModel(SessionManager.open(chat.file)), expected, "also for Pi alone");
  for (let times = 0; times < 2; times += 1) {
    const again = await shows(chat.file, expected);
    assert.equal(again.getChildren(note.id).length, 3);
    assert.deepEqual(again.getEntries(), manager.getEntries());
  }
});

for (const [what, note, damage] of [
  ["certain", LOST, half],
  ["not certain", UNSURE, nothingLeft],
] as const) {
  await test(`half of a saved note, ${what}: the thread opens, with everything in its place`, async () => {
    const chat = saved("one", "two", "three");
    // The answer was cut, and the message after it is on the same line.
    chat.damage("two!", half);
    chat.damage("two", (line) => (damage === half ? line : damage(line)));
    const start = damage === half ? ["one", "one!", "two"] : ["one", "one!"];
    const expected = [...start, note, "three", "three!"];
    const manager = await shows(chat.file, expected);
    // The person writes "three" anew, and there is room for a part of the note only.
    const lost = manager.getEntries().find(({ type }) => type === "custom_message")!;
    const added = JSON.stringify(lost);
    const before = readFileSync(chat.file);
    for (let room = 0; room < added.length; room += 10) {
      writeFileSync(chat.file, Buffer.concat([before, Buffer.from(added.slice(0, room))]));
      const again = await shows(chat.file, expected);
      assert.deepEqual(again.getEntries(), manager.getEntries());
      again.branch(lost.id);
      again.appendMessage(user("three, but better"));
      await shows(chat.file, [...start, note, "three, but better"]);
    }
  });
}

await test("thousands of half lines in a row open", async () => {
  const chat = saved("one", "two");
  const [header, one, answered, two] = chat.lines() as [string, string, string, string];
  const lines = Array.from({ length: 20_000 }, (_, index) => {
    const parentId = index === 0 ? entryOf(answered).id : `lost-${index - 1}`;
    return JSON.stringify({ ...entryOf(two), id: `lost-${index}`, parentId }).slice(0, -30);
  });
  const last = JSON.stringify({ ...entryOf(two), parentId: "lost-19999" });
  writeFileSync(chat.file, `${[header, one, answered, ...lines, last].join("\n")}\n`);
  await shows(chat.file, ["one", "one!", LOST, "two"]);
});

await test("a note still counts as damage when the half line itself is gone", async () => {
  const folder = mkdtempSync(join(tmpdir(), "history-"));
  const pi = SessionManager.create(folder, folder);
  pi.appendMessage(user("do it"));
  pi.appendMessage(answer("doing", ["a"]));
  pi.appendMessage(result("a", "result a"));
  const file = pi.getSessionFile()!;
  const lines = () => readFileSync(file, "utf8").split(/(?<=\n)/);
  writeFileSync(
    file,
    lines()
      .map((line) => (line.includes('"toolCall"') ? half(line) : line))
      .join(""),
  );
  const manager = await opened(file);
  keepUnsavedEntries(manager);
  manager.appendMessage(user("go on"));
  // Another program wrote the file anew, with the lines that it could read.
  writeFileSync(
    file,
    lines()
      .filter((line) => !line.includes('"toolCall"') && !line.includes('"message":{"role":"assi'))
      .join(""),
  );
  const again = await opened(file);
  assert.deepEqual(forModel(again), forModel(manager));
  assert.ok(again.buildSessionContext().messages.every(({ role }) => role !== "toolResult"));
});

await test("going on from a message that only we can read saves a copy of it first", async () => {
  const chat = saved("one", "two");
  chat.damage("two", half);
  const manager = await opened(chat.file);
  keepUnsavedEntries(manager);
  manager.appendMessage(user("three"));
  await shows(chat.file, ["one", "one!", LOST, "two!", "three"]);
  assert.ok(parentsAreThere(chat.file));
  assert.deepEqual(forModel(SessionManager.open(chat.file)), [
    "one",
    "one!",
    LOST,
    "two!",
    "three",
  ]);
});

await test("a loop in a damaged file ends", async () => {
  const chat = saved("one", "two");
  const [header, first] = chat.lines();
  const lost = (id: string, parent: string) =>
    `{"type":"message","id":"${id}","parentId":"${parent}","timest\n`;
  const last = { ...entryOf(first!), id: "z", parentId: "x" };
  writeFileSync(
    chat.file,
    `${header}\n${lost("x", "y")}${lost("y", "x")}${JSON.stringify(last)}\n`,
  );
  assert.deepEqual(forPerson(viewSession(chat.file)), [UNSURE, "one"]);
});
