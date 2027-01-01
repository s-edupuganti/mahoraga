import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { injectFileAttachmentPreamble, spokenMessages } from "../dist/index.js";

const user = (text: string) => ({ role: "user" as const, content: text, timestamp: 1_000 });
const answer = (text: string, call?: string) => ({
  role: "assistant" as const,
  content: [
    { type: "thinking" as const, thinking: "A thought" },
    { type: "text" as const, text },
    ...(call
      ? [{ type: "toolCall" as const, id: call, name: "bash", arguments: { n: call } }]
      : []),
  ],
  api: "fixture",
  provider: "fixture",
  model: "fixture",
  stopReason: call ? ("toolUse" as const) : ("stop" as const),
  timestamp: 2_000,
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
});

function thread() {
  const folder = mkdtempSync(join(tmpdir(), "spoken-"));
  const manager = SessionManager.create(folder, folder);
  const said = () =>
    spokenMessages(manager.getSessionFile()!).map(({ role, text }) => `${role}: ${text}`);
  return { manager, said };
}

await test("a thread's messages are what the person and the agent said, with their saved IDs", () => {
  const { manager, said } = thread();
  const attachment = {
    kind: "file" as const,
    name: "secret-name.txt",
    mimeType: "text/plain",
    fsPath: "/secret-name.txt",
  };
  const asked = manager.appendMessage(user(injectFileAttachmentPreamble("Sort it", [attachment])));
  manager.appendMessage(answer("I look first", "c1"));
  manager.appendMessage({
    role: "toolResult",
    toolCallId: "c1",
    toolName: "bash",
    content: [{ type: "text", text: "Output of a step" }],
    isError: false,
    timestamp: 3_000,
  });
  const answered = manager.appendMessage(answer("Sorted"));
  const file = manager.getSessionFile()!;
  const before = readFileSync(file, "utf8");

  assert.deepEqual(said(), ["user: Sort it", "assistant: I look first", "assistant: Sorted"]);
  const messages = spokenMessages(file);
  assert.equal(messages[0]?.sourceMessageId, asked);
  assert.equal(messages[2]?.sourceMessageId, answered);
  assert.equal(messages[2]?.createdAt, new Date(2_000).toISOString());
  assert.equal(readFileSync(file, "utf8"), before);
});

await test("another branch and what a summary took the place of are left out, as in the thread", () => {
  const { manager, said } = thread();
  manager.appendMessage(user("Old"));
  const start = manager.appendMessage(answer("Old answer"));
  manager.appendMessage(user("Left branch"));
  manager.appendMessage(answer("Left answer"));
  manager.branch(start);
  const kept = manager.appendMessage(user("Kept"));
  manager.appendMessage(answer("Kept answer"));
  assert.deepEqual(said(), [
    "user: Old",
    "assistant: Old answer",
    "user: Kept",
    "assistant: Kept answer",
  ]);
  manager.appendCompaction("What came before", kept, 1);
  assert.deepEqual(said(), ["user: Kept", "assistant: Kept answer"]);
});
