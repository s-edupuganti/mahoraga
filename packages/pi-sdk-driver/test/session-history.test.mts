import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { chmodSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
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

const sessionIdOf = (file: string) => viewSession(file).getSessionId();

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
        ? // A row of a step whose ID was used again has more behind it.
          [`tool ${item.callId.split("#")[0]} ${item.status}`]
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
    const steps = forPerson(manager).filter((row) => row === UNSURE || row.startsWith("tool "));
    // The result can be of a later step that is lost. So it is shown, but at no step before it.
    const asked = lostText === '"toolCall"' ? [] : ["tool a error", "tool b error"];
    const shown = lostText === '"toolCall"' ? ["tool a success"] : [];
    assert.deepEqual(steps, [...asked, UNSURE, ...shown, "tool b success"]);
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
  const copy = copySession(chat.file, sessionIdOf(chat.file), last, "/a/folder", target);
  const plain = SessionManager.open(copy.getSessionFile()!);
  assert.deepEqual(forPerson(plain), ["one", "one!", "two", LOST, "three", "three!"]);
  assert.equal(plain.getCwd(), "/a/folder");
  assert.equal(plain.getHeader()?.parentSession, chat.file);
  assert.deepEqual(readFileSync(chat.file), source, "the thread itself is only read");
  assert.deepEqual(readdirSync(target).length, 1);
  copy.appendMessage(user("four"));
  assert.deepEqual(readFileSync(chat.file), source, "also when the copy goes on");
});

const LOOKALIKE = {
  ...{ type: "message", id: "0ther1d5", parentId: "0ther1d4", timestamp: "2026-01-01" },
  message: { role: "user", content: "Not said", timestamp: 1 },
};
type Chat = ReturnType<typeof saved>;
/** What a step can hold: something that looks like a part of a thread, or is a copy of one. */
const LOOKALIKES: readonly (readonly [string, (chat: Chat) => unknown])[] = [
  ["an entry", () => LOOKALIKE],
  ["a first entry", () => ({ ...LOOKALIKE, parentId: null })],
  ["a message without an ID", () => ({ type: "message", role: "user", content: "Not said" })],
  ["an entry of version 1", () => ({ ...LOOKALIKE, id: undefined, parentId: undefined })],
  ["the start of a thread", () => ({ type: "session", version: 3, id: "other", cwd: "/" })],
  ["the first entry of this thread", (chat) => entryOf(chat.lines()[1]!)],
];

/** One word was said, then this was saved in one of these places of a step, then something follows. */
function holding(make: (chat: Chat) => unknown, place: "alone" | "last of a list" | "data") {
  const chat = saved("one");
  const value = make(chat);
  const before = readFileSync(chat.file, "utf8");
  if (place === "data") chat.manager.appendCustomEntry("mine", value);
  else {
    const calls = answer("doing, then", ["a"]);
    const step = calls.content[1] as { arguments: unknown };
    step.arguments = place === "alone" ? { value } : { values: [{ type: "text", n: 1 }, value] };
    chat.manager.appendMessage(calls);
  }
  const whole = readFileSync(chat.file, "utf8").slice(before.length).trimEnd();
  const added = () => readFileSync(chat.file, "utf8").slice(before.length + whole.length + 1);
  return { ...chat, value: JSON.stringify(value), before, whole, added };
}

for (const place of ["alone", "last of a list", "data"] as const) {
  await test(`half a step that saves what looks like an entry, ${place}: nothing is made up of it`, async () => {
    for (const [name, make] of LOOKALIKES) {
      const chat = holding(make, place);
      const { before, whole, value } = chat;
      chat.say("two");
      const rest = chat.added();
      // Wherever the disk was full, and whether or not the line was ended before the next entry.
      for (let fits = 1; fits < whole.length; fits += 1) {
        for (const end of ["", "\n"]) {
          const where = `${name}, ${fits} bytes: …${whole.slice(Math.max(0, fits - 30), fits)}`;
          writeFileSync(chat.file, `${before}${whole.slice(0, fits)}${end}${rest}`);
          const shown = forPerson(viewSession(chat.file));
          assert.equal(shown.length, 5, `${where} ${shown.join(", ")}`);
          assert.ok(shown[2] === LOST || shown[2] === UNSURE, where);
          assert.deepEqual(
            [...shown.slice(0, 2), ...shown.slice(3)],
            ["one", "one!", "two", "two!"],
          );
        }
        // Nothing follows. Where it cannot be told, one line says that something may be missing.
        writeFileSync(chat.file, `${before}${whole.slice(0, fits)}`);
        const shown = forPerson(viewSession(chat.file));
        assert.deepEqual(shown.slice(0, 2), ["one", "one!"], name);
        assert.ok(shown.length === 2 || (shown.length === 3 && shown[2] === UNSURE), name);
      }
      // It is cut right behind what looks like an entry.
      const end = whole.lastIndexOf(value) + value.length;
      const [next = ""] = rest.split(/(?<=\n)/);
      for (const after of ["", "\n", "\0\0\0", next, rest, `\n${rest}`]) {
        writeFileSync(chat.file, `${before}${whole.slice(0, end)}${after}`);
        const manager = await opened(chat.file);
        keepUnsavedEntries(manager);
        const shown = forPerson(manager);
        assert.ok(!shown.includes("Not said"), name);
        manager.appendMessage(user("three"));
        const again = await shows(chat.file, [...shown, "three"]);
        assert.deepEqual(again.getEntries(), manager.getEntries(), `${name}, opened again`);
        const [parent, last] = [manager.getBranch().at(-2)!.id, chat.lines().at(-1)!];
        assert.equal(entryOf(last).parentId, parent);
        if (!after.endsWith(rest)) assert.ok(parentsAreThere(chat.file));
        assert.ok(
          chat.lines().some((line) => line.startsWith("{") && line.includes(`"id":"${parent}"`)),
        );
      }
    }
  });
}

await test("a note in place of a part that is unclear stays there once it is saved", async () => {
  const chat = holding(() => LOOKALIKE, "alone");
  chat.say("two");
  const end = chat.whole.indexOf(chat.value) + chat.value.length;
  writeFileSync(chat.file, `${chat.before}${chat.whole.slice(0, end)}\n${chat.added()}`);
  const shown = ["one", "one!", LOST, "two", "two!"];
  const manager = await shows(chat.file, shown);
  keepUnsavedEntries(manager);
  // An extension can go on from it.
  manager.branch(LOOKALIKE.id);
  manager.appendMessage(user("three"));
  for (let times = 0; times < 2; times += 1) {
    const again = await shows(chat.file, ["one", "one!", UNSURE, "three"]);
    assert.deepEqual(again.getEntries(), manager.getEntries());
  }
  // The app ended right behind the note.
  chat.damage("three", (line) => line.slice(0, 20));
  await shows(chat.file, shown);
});

await test("a message right behind a half one is shown, or a line says that it may be missing", async () => {
  // Between the two there was no room for anything, so nothing says that one follows the other.
  const chat = holding(() => ({ list: [1, { a: "b, c: [" }] }), "alone");
  chat.manager.appendModelChange("fixture", "fixture");
  const lostToo = chat.added().length;
  chat.manager.appendMessage(user("two"));
  const last = chat.added().slice(lostToo);
  const unsure: string[] = [];
  for (let fits = 1; fits < chat.whole.length; fits += 1) {
    const half = chat.whole.slice(0, fits);
    writeFileSync(chat.file, `${chat.before}${half}${last}`);
    const shown = forPerson(viewSession(chat.file));
    if (shown.length === 4) assert.deepEqual(shown, ["one", "one!", UNSURE, "two"]);
    else {
      assert.deepEqual(shown, ["one", "one!", UNSURE]);
      unsure.push(half);
    }
    // Once something follows it, it is certain.
    writeFileSync(chat.file, `${chat.before}${half}${last}`);
    const { id } = entryOf(last);
    const next = { ...entryOf(last), id: "next", parentId: id };
    fs.appendFileSync(chat.file, `${JSON.stringify(next)}\n`);
    assert.deepEqual(forPerson(viewSession(chat.file)), ["one", "one!", UNSURE, "two", "two"]);
  }
  const signs = new Set(unsure.map((half) => half.slice(-1)));
  assert.deepEqual([...signs].sort(), [",", ":", "["], "only where a part of the step could begin");
  for (const text of ['"doing,', '"b,', '"b, c:', '"b, c: [']) {
    assert.ok(chat.whole.includes(text) && !unsure.some((half) => half.endsWith(text)), text);
  }
});

await test("a message right behind a half one stays in its place once it is saved again", async () => {
  const chat = holding(() => 1, "alone");
  chat.manager.appendModelChange("fixture", "fixture");
  const lostToo = chat.added().length;
  const { id } = entryOf(chat.lines().at(-1)!);
  const two = chat.manager.appendMessage(user("two"));
  chat.manager.appendMessage(user("three"));
  const next = { ...entryOf(chat.lines().at(-1)!), id: "next", parentId: "gone" };
  const half = chat.whole.slice(0, chat.whole.indexOf('"message":') + 10);
  const rest = `${chat.added().slice(lostToo)}${JSON.stringify(next)}\n`;
  writeFileSync(chat.file, `${chat.before}${half}${rest}`);
  const manager = await shows(chat.file, ["one", "one!", UNSURE, "two", "three", UNSURE, "three"]);
  assert.equal(manager.getEntry(two)?.parentId, id);
  keepUnsavedEntries(manager);
  manager.branch(two);
  manager.appendMessage(user("two, but better"));
  const again = await shows(chat.file, ["one", "one!", UNSURE, "two", "two, but better"]);
  assert.deepEqual(again.getEntries(), manager.getEntries());
});

await test("the message that follows a half one is always shown, also as the last", async () => {
  for (const place of ["alone", "last of a list", "data"] as const) {
    const chat = holding(() => LOOKALIKE, place);
    chat.manager.appendMessage(user("two"));
    const next = chat.added();
    // An own entry of an extension names itself only behind all that it holds.
    const named = place === "data" ? chat.whole.lastIndexOf('"id"') : 0;
    for (let fits = 1; fits < chat.whole.length; fits += 1) {
      const half = chat.whole.slice(0, fits);
      writeFileSync(chat.file, `${chat.before}${half}${next}`);
      const last = forPerson(viewSession(chat.file)).at(-1);
      const isUnclear = fits < named && /[:,[]$/.test(half) && last === UNSURE;
      assert.ok(last === "two" || isUnclear, half.slice(-40));
    }
  }
});

await test("a copy of a lost message in a later step does not count as that message", async () => {
  const chat = saved("one", "two");
  const copy = { ...entryOf(chat.lines()[1]!), message: user("Not said") };
  const calls = answer("doing", ["a"]);
  (calls.content[1] as { arguments: unknown }).arguments = { copy };
  chat.manager.appendMessage(calls);
  chat.damage("one", gone);
  const end = JSON.stringify(copy).length;
  chat.damage("Not said", (line) => line.slice(0, line.indexOf(JSON.stringify(copy)) + end));
  assert.deepEqual(forPerson(viewSession(chat.file)), [UNSURE, "one!", "two", "two!"]);
});

await test("a whole step without its line end, with an entry in it, and the next message behind it", async () => {
  const chat = holding(() => LOOKALIKE, "alone");
  chat.manager.appendMessage(result("a", "result a"));
  chat.say("two");
  writeFileSync(chat.file, `${chat.before}${chat.whole}${chat.added()}`);
  await opened(chat.file);
  assert.deepEqual(forPerson(viewSession(chat.file)), [
    ...["one", "one!", "doing, then", "tool a success", "two", "two!"],
  ]);
});

await test("what a step saved of its own thread does not take the thread back to there", async () => {
  // Half a step, with a copy of the first message in it. The next entry is lost without a trace.
  for (const type of ["message", "custom"] as const) {
    const chat = saved("one", "two", "three");
    const copy = JSON.parse(chat.lines()[2]!) as Record<string, unknown>;
    const before = readFileSync(chat.file, "utf8");
    if (type === "custom") chat.manager.appendCustomEntry("mine", { copy, more: "more" });
    else {
      const calls = answer("doing", ["a"]);
      (calls.content[1] as { arguments: unknown }).arguments = { copy, more: "more" };
      chat.manager.appendMessage(calls);
    }
    const half = readFileSync(chat.file, "utf8").slice(before.length).split('"more"')[0]!;
    chat.manager.appendModelChange("fixture", "fixture");
    const gone = readFileSync(chat.file).length;
    chat.manager.appendMessage(user("four"));
    const last = readFileSync(chat.file).subarray(gone).toString();
    writeFileSync(chat.file, `${before}${half}\n${last}`);
    await shows(chat.file, ["one", "one!", "two", "two!", "three", "three!", UNSURE, "four"]);
  }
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

/** A file of version 1 with a summary at its end that kept everything from this text on. */
function summarized(from: string) {
  const chat = older(1);
  const firstKeptEntryIndex = chat.lines().findIndex((line) => line.includes(`"${from}"`));
  const summary = { type: "compaction", timestamp: "", summary: "In short", tokensBefore: 1 };
  fs.appendFileSync(chat.file, `${JSON.stringify({ ...summary, firstKeptEntryIndex })}\n`);
  return chat;
}

await test("damage in a file of version 1 does not move the place from where a summary kept it", async (t) => {
  const early = (line: string) => `${line.slice(0, line.indexOf('"message":') + 30)}\n`;
  const joined = (line: string) => early(line).trimEnd();
  const all = ["one", "one!", "two", "two!", "three", "three!"];
  const kept = ["three", "three!"];
  const cases: readonly (readonly [string, string, (line: string) => string, readonly string[]])[] =
    [
      ["half a line before it", "two!", early, kept],
      ["almost nothing of a line before it", "one", nothingLeft, kept],
      // As a full disk leaves it. There can have been more that found no room at all.
      [
        "half a line, and the first kept one right behind it",
        "two!",
        joined,
        ["one", "one!", "two", LOST, "three", "three!"],
      ],
      [
        "zeros",
        "two!",
        (line) => `${"\0".repeat(line.length)}\n`,
        ["one", "one!", "two", LOST, "three", "three!"],
      ],
      ["half of the first kept one", "three", early, [LOST, "three!"]],
      ["half of one that was kept", "three!", early, ["three", LOST]],
      // The place is where the summary itself is now, so it says nothing.
      ["a line before it that is gone", "two!", gone, all.filter((text) => text !== "two!")],
    ];
  for (const [name, text, change, expected] of cases) {
    await t.test(name, async () => {
      const chat = summarized(change === gone ? "three!" : "three");
      chat.damage(text, change);
      const viewed = viewSession(chat.file);
      assert.deepEqual(forModel(viewed), ["In short", ...expected]);
      const manager = await openSession(chat.file);
      assert.deepEqual(manager.getEntries(), viewed.getEntries());
      assert.deepEqual(forModel(manager), ["In short", ...expected]);
      // From now on it is a file of today, for us and for Pi alone.
      assert.deepEqual(forModel(await openSession(chat.file)), ["In short", ...expected]);
      assert.deepEqual(forModel(SessionManager.open(chat.file)), ["In short", ...expected]);
      const kept = readdirSync(chat.folder).filter((name) => !name.endsWith(".jsonl"));
      assert.equal(kept.length, 1);
    });
  }
});

await test("a file of version 1 says where something is missing too", async () => {
  const chat = older(1);
  chat.damage("one!", (line) => line.slice(0, 60));
  chat.damage("three", nothingLeft);
  const expected = ["one", LOST, "two", "two!", LOST, "three!"];
  assert.deepEqual(forPerson(viewSession(chat.file)), expected);
  assert.deepEqual(forPerson(await openSession(chat.file)), expected);
  assert.deepEqual(forPerson(await openSession(chat.file)), expected);
});

await test("a file of version 1 without its first line can be read", async () => {
  for (const start of ['{"type":"sess\n', ""]) {
    const chat = summarized("three");
    writeFileSync(chat.file, `${start}${chat.lines().slice(1).join("\n")}\n`);
    assert.deepEqual(forModel(viewSession(chat.file)), ["In short", "three", "three!"]);
    await assert.rejects(openSession(chat.file), /the start of its file is damaged/);
    // The first line is no message, so none is missing.
    const plain = older(1);
    writeFileSync(plain.file, `${start}${plain.lines().slice(1).join("\n")}\n`);
    const all = ["one", "one!", "two", "two!", "three", "three!"];
    assert.deepEqual(forPerson(viewSession(plain.file)), all);
  }
});

await test("a step in a file of version 1 that saves what looks like an entry", async () => {
  const chat = older(1);
  const nested = { type: "message", timestamp: "2026-01-01", message: user("Not said") };
  const calls = answer("doing", ["a"]);
  (calls.content[1] as { arguments: unknown }).arguments = { value: nested };
  const whole = JSON.stringify({ type: "message", timestamp: "2026-01-01", message: calls });
  const before = readFileSync(chat.file, "utf8");
  const end = whole.indexOf(JSON.stringify(nested)) + JSON.stringify(nested).length;
  const next = `${JSON.stringify({ ...nested, message: user("four") })}\n`;
  const all = ["one", "one!", "two", "two!", "three", "three!"];
  for (const cut of [end, end - 1, end + 1]) {
    writeFileSync(chat.file, `${before}${whole.slice(0, cut)}\n${next}`);
    assert.deepEqual(forPerson(viewSession(chat.file)), [...all, LOST, "four"]);
  }
  assert.deepEqual(forPerson(await openSession(chat.file)), [...all, LOST, "four"]);
  // As the last one it can be a message, unless it has no time, which each entry has.
  const untimed = { type: "message", role: "user", content: "Not said" };
  for (const [value, shown] of [
    [nested, [...all, UNSURE]],
    [untimed, all],
  ] as const) {
    const text = JSON.stringify(value);
    const step = whole.replace(JSON.stringify(nested), text);
    writeFileSync(chat.file, `${before}${step.slice(0, step.indexOf(text) + text.length)}`);
    assert.deepEqual(forPerson(viewSession(chat.file)), shown);
  }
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

await test("what a Pi of that time adds to a newer file hides nothing", async () => {
  // It does not know IDs. The file can have been brought up to date while it was still open there.
  for (const added of [["three"], ["three", "four"]]) {
    const chat = saved("one", "two");
    for (const text of added) {
      const theirs = { type: "message", timestamp: "2026-01-01", message: user(text) };
      fs.appendFileSync(chat.file, `${JSON.stringify(theirs)}\n`);
    }
    const expected = ["one", "one!", "two", "two!", ...added];
    const manager = await shows(chat.file, expected);
    keepUnsavedEntries(manager);
    manager.appendMessage(user("five"));
    for (let times = 0; times < 2; times += 1) {
      const again = await shows(chat.file, [...expected, "five"]);
      assert.deepEqual(again.getEntries(), manager.getEntries());
    }
    assert.deepEqual(forModel(SessionManager.open(chat.file)), [...expected, "five"]);
  }
});

await test("a thread whose summary names something that is not there opens as it is shown", async () => {
  const chat = saved("one", "two");
  chat.manager.appendCompaction("in short", "nowhere", 10);
  chat.say("three");
  await shows(chat.file, ["in short", "one", "one!", "two", "two!", "three", "three!"]);
});

await test("what a summary kept is shown when the way to it was lost at a branch", async () => {
  const chat = saved("one", "two", "three");
  const kept = entryOf(chat.lines()[5]!).id;
  chat.manager.branch(entryOf(chat.lines()[2]!).id);
  chat.say("other");
  chat.manager.branch(kept);
  chat.manager.appendSessionInfo("A title");
  chat.manager.appendCompaction("in short", kept, 10);
  chat.damage("A title", gone);
  // Nothing tells any more that the summary belongs to the first branch.
  await shows(chat.file, ["in short", "one", "one!", "other", "other!", UNSURE]);
});

const originalsOf = ({ folder }: Chat) =>
  readdirSync(folder).filter((name) => /\.jsonl\.v\d/.test(name));

await test("the original of an older file is never one that someone else takes away or put there", async (t) => {
  await t.test(
    "the next holder brings the file up to date before this one is stopped",
    async () => {
      const chat = older(1);
      const original = readFileSync(chat.file);
      const url = JSON.stringify(new URL("../dist/session-history.js", import.meta.url).href);
      const script = `
      import { openSession } from ${url};
      await openSession(${JSON.stringify(chat.file)}, () => undefined);
    `;
      let asked = 0;
      const takenOver = () => {
        asked += 1;
        if (asked === 1) return;
        execFileSync(process.execPath, ["--input-type=module", "-e", script], {
          cwd: join(import.meta.dirname, ".."),
        });
        throw new Error("Taken over");
      };
      await assert.rejects(openHeld(chat.file, takenOver), /Taken over/);
      const kept = originalsOf(chat);
      assert.equal(kept.length, 1);
      assert.deepEqual(readFileSync(join(chat.folder, kept[0]!)), original);
      assert.equal((entryOf(chat.lines()[0]!) as { version?: number }).version, 3);
    },
  );
  for (const step of ["linkSync", "copyFileSync"] as const) {
    await t.test(`another file has that name at ${step}`, async (t) => {
      const chat = older(2);
      const before = readFileSync(chat.file);
      let theirs = "";
      const taken = (_from: unknown, to: unknown) => {
        theirs = String(to);
        writeFileSync(theirs, "theirs");
        throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
      };
      if (step === "copyFileSync")
        t.mock.method(fs, "linkSync", () => {
          throw Object.assign(new Error("ENOTSUP"), { code: "ENOTSUP" });
        });
      t.mock.method(fs, step, taken);
      syncBuiltinESMExports();
      await assert.rejects(openSession(chat.file), { code: "EEXIST" });
      t.mock.restoreAll();
      syncBuiltinESMExports();
      assert.equal(readFileSync(theirs, "utf8"), "theirs");
      assert.deepEqual(readFileSync(chat.file), before);
      assert.equal(readdirSync(chat.folder).length, 2, "nothing of this attempt is left");
    });
  }
});

await test("an older file is brought up to date safely wherever Pi finds its first line", async () => {
  for (const version of [1, 2] as const) {
    for (const start of ["\n", '{"type":"sess\n', `${"\0".repeat(40_000)}\n`]) {
      const chat = older(version);
      writeFileSync(chat.file, `${start}${readFileSync(chat.file, "utf8")}`);
      chat.damage("two!", (line) => `${half(line)}\n`);
      const original = readFileSync(chat.file);
      let asked = 0;
      const lost = () => {
        asked += 1;
        if (asked > 1) throw new Error("Taken over");
      };
      await assert.rejects(openHeld(chat.file, lost), /Taken over/);
      assert.deepEqual(readFileSync(chat.file), original);
      assert.deepEqual(originalsOf(chat), []);
      const expected = ["one", "one!", "two", LOST, "three", "three!"];
      assert.deepEqual(forPerson(await openSession(chat.file)), expected);
      const kept = originalsOf(chat);
      assert.equal(kept.length, 1);
      assert.deepEqual(readFileSync(join(chat.folder, kept[0]!)), original);
    }
  }
});

await test("an empty file does not become another thread", async () => {
  const chat = saved("one");
  writeFileSync(chat.file, "");
  assert.deepEqual(forPerson(viewSession(chat.file)), []);
  await assert.rejects(openSession(chat.file), /the start of its file is damaged/);
  assert.equal(readFileSync(chat.file, "utf8"), "");
});

await test("a file that cannot be read is not called damaged", async (t) => {
  const chat = saved("one");
  chmodSync(chat.file, 0o000);
  t.after(() => chmodSync(chat.file, 0o600));
  await assert.rejects(openSession(chat.file), (error: Error) => {
    assert.match(error.message, /its file may not be changed/);
    return true;
  });
});

await test("a file that cannot be opened for a moment is not called damaged", async (t) => {
  const chat = saved("one");
  const fails = () => {
    throw Object.assign(new Error("EMFILE"), { code: "EMFILE" });
  };
  const opening = openHeld(chat.file, () => {
    t.mock.method(fs, "openSync", fails);
    t.mock.method(fsPromises, "open", fails);
    syncBuiltinESMExports();
  });
  await assert.rejects(opening, { code: "EMFILE" });
  t.mock.restoreAll();
  syncBuiltinESMExports();
  await shows(chat.file, ["one", "one!"]);
});

await test("a copy that finds no room leaves no half thread", async (t) => {
  const chat = saved("one", "two");
  const target = mkdtempSync(join(tmpdir(), "history-copy-"));
  const last = viewSession(chat.file).getLeafId()!;
  for (const folder of [target, chat.folder]) {
    const files = readdirSync(folder);
    const restore = failing(t, "writeFileSync");
    assert.throws(
      () => copySession(chat.file, sessionIdOf(chat.file), last, "/a/folder", folder),
      (error: Error) => {
        assert.match(error.message, /no room left on the disk/);
        assert.doesNotMatch(error.message, /\/|ENOSPC/);
        return true;
      },
    );
    restore();
    assert.deepEqual(readdirSync(folder), files);
  }
  assert.throws(
    () => copySession(chat.file, sessionIdOf(chat.file), "nothing", "/a/folder", target),
    /not found/,
  );
  assert.equal(chat.lines().length, 5, "the thread itself is never taken for the copy");
});

type Step = "writeFileSync" | "linkSync" | "copyFileSync" | "renameSync";

/** Makes these file operations fail, as a full disk or a kill at that moment does. */
function failing(t: TestContext, ...steps: readonly Step[]) {
  const real = { ...fs };
  for (const step of steps) {
    (fs as Record<string, unknown>)[step] = (target: unknown, text: unknown) => {
      if (step === "writeFileSync") real.writeFileSync(target as number, String(text).slice(0, 40));
      if (step === "copyFileSync") real.writeFileSync(String(text), "half of it");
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

await test("a message that has its copy already is not saved again", async () => {
  const chat = saved("one", "two");
  const { id } = entryOf(chat.lines()[4]!);
  chat.damage("two", half);
  for (const text of ["three", "four", "five"]) {
    const manager = await opened(chat.file);
    keepUnsavedEntries(manager);
    manager.branch(id);
    manager.appendMessage(user(text));
    await shows(chat.file, ["one", "one!", LOST, "two!", text]);
  }
  const copies = chat.lines().filter((line) => line.startsWith(`{"type":"message","id":"${id}"`));
  assert.equal(copies.length, 1, "behind the half line there is the first one");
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
