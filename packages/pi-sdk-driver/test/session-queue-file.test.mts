import assert from "node:assert/strict";
import fs, {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { SessionQueuedMessage } from "@pi-gui/session-driver";
import { restoreQueue, saveQueue, type WaitingMessage } from "../dist/session-queue-file.js";

/** A thread that Pi has saved, with one question and its answer. */
function startThread(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "queue-"));
  t.after(() => rmSync(folder, { recursive: true }));
  const pi = SessionManager.create(folder, folder);
  const ask = (text: string) =>
    pi.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: 1 });
  const answer = () =>
    pi.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "Done." }],
      ...{
        api: "fixture",
        provider: "fixture",
        model: "fixture",
        stopReason: "stop",
        timestamp: 1,
      },
      usage: {
        ...{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
  ask("Hello");
  answer();
  const file = pi.getSessionFile()!;
  return {
    folder,
    file,
    pi,
    ask,
    answer,
    last: () => pi.getLeafId(),
    /** What is there after the app has closed and opened the thread again. */
    reopen: () => restoreQueue(file, SessionManager.open(file)),
    beside: () => readdirSync(folder).filter((name) => !name.endsWith(".jsonl")),
  };
}

let number = 0;
const message = (text: string, more: Partial<SessionQueuedMessage> = {}): SessionQueuedMessage => ({
  id: `message-${(number += 1)}`,
  mode: "followUp",
  text,
  createdAt: "2026-12-31T10:00:00.000Z",
  updatedAt: "2026-12-31T10:00:00.000Z",
  ...more,
});
const waiting = (...texts: readonly string[]): WaitingMessage[] =>
  texts.map((text) => ({ message: message(text) }));
const told = (all: readonly WaitingMessage[]) =>
  all.map(({ message: { text }, unsure }) => (unsure ? `${text}?` : text));

await test("waiting messages come back in order, with everything that belongs to them", (t) => {
  const thread = startThread(t);
  const all: WaitingMessage[] = [
    { message: message("Second to none\n\n„ünï“ \u2028 🙂") },
    {
      message: message("Look at this", {
        mode: "steer",
        attachments: [
          { kind: "image", mimeType: "image/png", data: "A".repeat(3_000_000), name: "one.png" },
          { kind: "file", name: "a.txt", mimeType: "text/plain", fsPath: "/tmp/a.txt" },
          { kind: "image", mimeType: "image/jpeg", data: "/9j/" },
        ],
      }),
    },
    { message: message("") },
  ];
  saveQueue(thread.file, all);
  assert.deepEqual(thread.reopen(), all);
  assert.deepEqual(thread.reopen(), all, "also when it is opened again");
  assert.deepEqual(thread.beside(), [`${thread.file.split("/").at(-1)}.queue`]);
  assert.equal(statSync(`${thread.file}.queue`).mode & 0o777, 0o600);
});

await test("a thread without waiting messages has no file beside it", (t) => {
  const thread = startThread(t);
  assert.deepEqual(thread.reopen(), []);
  saveQueue(thread.file, waiting("one"));
  saveQueue(thread.file, []);
  saveQueue(thread.file, []);
  assert.deepEqual(thread.beside(), []);
  assert.deepEqual(thread.reopen(), []);
});

await test("a message that Pi took comes back only if the thread does not have it", (t) => {
  const thread = startThread(t);
  const [first, second] = waiting("first", "second") as [WaitingMessage, WaitingMessage];
  saveQueue(thread.file, [{ ...first, takenAfter: thread.last() }, second]);
  assert.deepEqual(
    told(thread.reopen()),
    ["first?", "second"],
    "the app ended before it was saved",
  );

  saveQueue(thread.file, [{ ...first, takenAfter: thread.last() }, second]);
  thread.ask("first, as Pi changed it");
  assert.deepEqual(thread.reopen(), [second], "the app ended right after it was saved");
  thread.answer();
  assert.deepEqual(thread.reopen(), [second]);
});

await test("of two equal messages only the one that was sent is gone", (t) => {
  const thread = startThread(t);
  const [one, other] = waiting("go on", "go on") as [WaitingMessage, WaitingMessage];
  // The same words were sent before, and by hand while both waited.
  thread.ask("go on");
  thread.answer();
  saveQueue(thread.file, [one, other]);
  thread.ask("go on");
  thread.answer();
  assert.deepEqual(thread.reopen(), [one, other]);
  saveQueue(thread.file, [{ ...one, takenAfter: thread.last() }, other]);
  thread.ask("go on");
  assert.deepEqual(thread.reopen(), [other]);
});

await test("two that Pi took in a row are told apart", (t) => {
  for (const noted of ["before each", "before both"]) {
    const thread = startThread(t);
    const [one, two] = waiting("one", "two") as [WaitingMessage, WaitingMessage];
    const start = thread.last();
    saveQueue(thread.file, [{ ...one, takenAfter: start }, two]);
    const after = thread.ask("one");
    const takenAfter = noted === "before each" ? after : start;
    saveQueue(thread.file, [
      { ...one, takenAfter: start },
      { ...two, takenAfter },
    ]);
    assert.deepEqual(told(thread.reopen()), ["two?"], noted);
  }
});

await test("only a person's message that was saved after it shows that it was sent", (t) => {
  const thread = startThread(t);
  const [one, two] = waiting("one", "two") as [WaitingMessage, WaitingMessage];
  saveQueue(thread.file, [{ ...one, takenAfter: thread.last() }]);
  thread.pi.appendSessionInfo("A title");
  thread.answer();
  assert.deepEqual(told(thread.reopen()), ["one?"]);
  saveQueue(thread.file, [{ ...two, takenAfter: thread.ask("the one before it") }]);
  assert.deepEqual(told(thread.reopen()), ["two?"]);
});

await test("a message that may have been sent stays so, whatever is sent after it", (t) => {
  const thread = startThread(t);
  const [first] = waiting("first") as [WaitingMessage];
  saveQueue(thread.file, [{ ...first, takenAfter: thread.last() }]);
  assert.deepEqual(told(thread.reopen()), ["first?"]);
  thread.ask("something else");
  thread.answer();
  assert.deepEqual(told(thread.reopen()), ["first?"]);
});

await test("a message taken after an entry that was never saved was not sent as far as anyone knows", (t) => {
  const thread = startThread(t);
  const [first, second] = waiting("first", "second") as [WaitingMessage, WaitingMessage];
  saveQueue(thread.file, [{ ...first, takenAfter: "never-saved" }, second]);
  assert.deepEqual(told(thread.reopen()), ["first?", "second"]);
});

await test("the first message of an empty thread", (t) => {
  const thread = startThread(t);
  const [first] = waiting("first") as [WaitingMessage];
  const empty = SessionManager.inMemory();
  saveQueue(thread.file, [{ ...first, takenAfter: null }]);
  assert.deepEqual(told(restoreQueue(thread.file, empty)), ["first?"]);
  saveQueue(thread.file, [{ ...first, takenAfter: null }]);
  assert.deepEqual(thread.reopen(), [], "the thread has a message by now");
});

/** Makes one step of saving fail, as a full disk or a kill at that moment does. */
function failing(t: TestContext, step: "openSync" | "writeFileSync" | "fsyncSync" | "renameSync") {
  const real = fs[step] as (...args: unknown[]) => unknown;
  (fs as Record<string, unknown>)[step] = (target: unknown, text: unknown) => {
    if (step === "writeFileSync") real(target, String(text).slice(0, 40));
    throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  };
  syncBuiltinESMExports();
  const restore = () => {
    (fs as Record<string, unknown>)[step] = real;
    syncBuiltinESMExports();
  };
  t.after(restore);
  return restore;
}

for (const step of ["openSync", "writeFileSync", "fsyncSync", "renameSync"] as const) {
  await test(`a full disk at ${step}: the caller hears of it, and what was saved stays`, (t) => {
    const thread = startThread(t);
    const before = waiting("one", "two");
    saveQueue(thread.file, before);
    const saved = readFileSync(`${thread.file}.queue`);
    const restore = failing(t, step);
    assert.throws(() => saveQueue(thread.file, waiting("one", "two", "three")), { code: "ENOSPC" });
    restore();
    assert.deepEqual(readFileSync(`${thread.file}.queue`), saved);
    assert.equal(thread.beside().length, 1, "no half file stays");
    assert.deepEqual(thread.reopen(), before);
    failing(t, step);
    saveQueue(thread.file, []);
    assert.deepEqual(thread.beside(), [], "the last message can go on a full disk too");
  });
}

await test("a thread that opens on a full disk still shows what waits", (t) => {
  const thread = startThread(t);
  const [first, second] = waiting("first", "second") as [WaitingMessage, WaitingMessage];
  saveQueue(thread.file, [{ ...first, takenAfter: thread.last() }, second]);
  failing(t, "writeFileSync");
  assert.deepEqual(told(thread.reopen()), ["first?", "second"]);
});

await test("half a file from an app that was killed is never read", (t) => {
  const thread = startThread(t);
  const before = waiting("one");
  saveQueue(thread.file, before);
  writeFileSync(`${thread.file}.queue.new`, '[{"message":{"id":"x","te');
  assert.deepEqual(thread.reopen(), before);
  saveQueue(thread.file, waiting("one", "two"));
  assert.deepEqual(told(thread.reopen()), ["one", "two"]);
  assert.equal(thread.beside().length, 1);
  writeFileSync(`${thread.file}.queue.new`, '[{"message":{"id":"x","te');
  saveQueue(thread.file, []);
  assert.deepEqual(thread.beside(), [], "nothing of it stays when no message waits");
});

await test("a queue that cannot be read is kept, and the thread opens without it", (t) => {
  for (const text of ["", "[{", "null", "{}", '[{"message":{"id":"x","text":"y"}}]', "[null]"]) {
    const thread = startThread(t);
    writeFileSync(`${thread.file}.queue`, text);
    assert.deepEqual(thread.reopen(), []);
    saveQueue(thread.file, waiting("new"));
    assert.deepEqual(told(thread.reopen()), ["new"]);
    assert.equal(readFileSync(`${thread.file}.queue.unreadable`, "utf8"), text);
  }
});
