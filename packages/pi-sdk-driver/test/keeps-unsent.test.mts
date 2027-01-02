import assert from "node:assert/strict";
import {
  appendFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { keepsUnsent, withQueue } from "../dist/session-queue-file.js";

const message = (id: string) => ({
  id,
  mode: "followUp",
  text: `Text of ${id}`,
  createdAt: "then",
  updatedAt: "then",
});

/** A closed thread that has "sent" already, with this beside it. */
function closedThread(t: TestContext, queue?: unknown) {
  const folder = mkdtempSync(join(tmpdir(), "keeps-unsent-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, "thread.jsonl");
  const timestamp = "2026-01-01T00:00:00.000Z";
  const entries = [
    { type: "session", version: 3, id: "thread", timestamp, cwd: folder },
    {
      type: "message",
      id: "one",
      parentId: null,
      timestamp,
      message: { role: "user", content: "Text of sent", timestamp: 1, piGuiMessageId: "sent" },
    },
  ];
  writeFileSync(file, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  if (queue !== undefined) {
    writeFileSync(`${file}.queue`, typeof queue === "string" ? queue : JSON.stringify(queue));
  }
  const content = () =>
    readdirSync(folder).map((name) => [name, readFileSync(join(folder, name), "utf8")]);
  return { file, content };
}

const cases: readonly (readonly [string, unknown, boolean])[] = [
  ["nothing beside it", undefined, false],
  ["one that waits", { version: 1, leaving: [], waiting: [message("new")] }, true],
  ["one that was on its way", { version: 1, leaving: [message("new")], waiting: [] }, true],
  ["one that the thread has", { version: 1, leaving: [message("sent")], waiting: [] }, false],
  [
    "one that the thread has and one that it has not",
    { version: 1, leaving: [message("sent")], waiting: [message("new")] },
    true,
  ],
  ["a file that cannot be read", "{ half", true],
  ["a file of a later version", { version: 2, leaving: [], waiting: [] }, true],
];
for (const [name, queue, expected] of cases)
  await test(`a closed thread with ${name} ${expected ? "keeps" : "does not keep"} unsent messages, and nothing is changed`, async (t) => {
    const { file, content } = closedThread(t, queue);
    const before = content();
    assert.equal(await keepsUnsent(file), expected);
    assert.deepEqual(content(), before);
  });

await test("what was found before does not count once the thread or what is kept beside it changed", async (t) => {
  const queue = { version: 1, leaving: [], waiting: [message("new")] };
  const { file } = closedThread(t, queue);
  assert.equal(await keepsUnsent(file), true);
  assert.equal(await keepsUnsent(file), true);
  const sent = { role: "user", content: "Text of new", timestamp: 2, piGuiMessageId: "new" };
  const entry = { type: "message", id: "two", parentId: "one", timestamp: "then", message: sent };
  appendFileSync(file, `${JSON.stringify(entry)}\n`);
  assert.equal(await keepsUnsent(file), false);
  writeFileSync(`${file}.queue`, JSON.stringify({ ...queue, waiting: [message("another")] }));
  assert.equal(await keepsUnsent(file), true);
  rmSync(`${file}.queue`);
  assert.equal(await keepsUnsent(file), false);
});

await test("the threads with something kept beside them are found in every folder", async (t) => {
  const [one, other, without] = [closedThread(t, "a"), closedThread(t, "b"), closedThread(t)];
  const files = [one.file, without.file, other.file, "/not/there/thread.jsonl"];
  assert.deepEqual([...(await withQueue(files))], [one.file, other.file]);
});
