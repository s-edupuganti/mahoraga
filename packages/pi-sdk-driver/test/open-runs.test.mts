import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { getModel, stream } from "@earendil-works/pi-ai/compat";
import type { AssistantMessage, Message, ToolResultMessage } from "@earendil-works/pi-ai";
import {
  SessionManager,
  type AgentSession,
  type AgentSessionEvent,
} from "@earendil-works/pi-coding-agent";
import { OpenRuns, openRunPath } from "../dist/open-runs.js";

const THIS_MAC = { pid: 1, hostname: "same-name", machineId: "this-mac" };
const DEAD = 4242;
const LOST =
  "Mahoraga closed before this step reported back. It may have run in full, in part or not at all, or still be running. Check before doing it again.";
const LOST_EDIT =
  "Mahoraga closed before this step reported back. It may have run in full, in part or not at all. Check before doing it again.";
const CUT = "Mahoraga closed before this answer was finished. Nothing was sent again.";

const runs = new OpenRuns({
  identity: async () => THIS_MAC,
  isPidAlive: (pid) => pid !== DEAD,
});

const user = (text: string) => ({ role: "user" as const, content: text, timestamp: 1 });
const result = (toolCallId: string, isError = false): ToolResultMessage => ({
  role: "toolResult",
  toolCallId,
  toolName: "bash",
  content: [{ type: "text", text: `result of ${toolCallId}` }],
  isError,
  timestamp: 1,
});
function assistant(
  calls: readonly (string | readonly [id: string, name: string])[],
  stopReason: AssistantMessage["stopReason"] = calls.length > 0 ? "toolUse" : "stop",
): AssistantMessage {
  return {
    role: "assistant",
    content: [
      { type: "text", text: "On it." },
      ...calls.map((call) => {
        const [id, name] = typeof call === "string" ? [call, "bash"] : call;
        return { type: "toolCall" as const, id: id!, name: name!, arguments: { command: "true" } };
      }),
    ],
    api: "openai-completions",
    provider: "test",
    model: "scripted",
    usage: {
      ...{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: 1,
  };
}

/** A saved thread, and what the app that ran it left beside it when it was gone. */
function thread(
  write: (manager: SessionManager) => void,
  mark: Record<string, unknown> | string = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "pi-open-runs-"));
  const manager = SessionManager.create(dir, dir);
  write(manager);
  const file = manager.getSessionFile()!;
  writeFileSync(
    openRunPath(file),
    typeof mark === "string"
      ? mark
      : JSON.stringify({ ...THIS_MAC, pid: DEAD, leaf: manager.getLeafId(), ...mark }),
  );
  const saved = readFileSync(file, "utf8");
  const open = async (by = runs) => {
    const opened = await by.settle(file);
    const now = readFileSync(file, "utf8");
    assert.ok(now.startsWith(saved), "what was in the file is unchanged");
    return { opened, added: now.slice(saved.length).split("\n").filter(Boolean).length };
  };
  return { file, saved, open, manager };
}

/** The end of the thread as the model reads it, one line for each message. */
const said = (manager: SessionManager) =>
  manager.buildSessionContext().messages.map((message) => {
    const { role } = message;
    const content = "content" in message ? message.content : "";
    const text =
      typeof content === "string"
        ? content
        : content.map((part) => (part.type === "text" ? part.text : `<${part.type}>`)).join("");
    return role === "toolResult" ? `${message.toolCallId}: ${text}` : `${role}: ${text}`;
  });

const added = (manager: SessionManager, count: number) => said(manager).slice(-count);

await test("a step without a result gets one that says so, once", async () => {
  const { file, open } = thread((manager) => {
    manager.appendMessage(user("Send it"));
    manager.appendMessage(assistant(["a"]));
  });

  const reading = await runs.read(file);
  assert.deepEqual(added(reading, 1), [`a: ${LOST}`], "it is shown before it is saved");
  assert.ok(existsSync(openRunPath(file)), "reading a thread saves nothing");

  const first = await open();
  assert.equal(first.added, 1);
  assert.deepEqual(added(first.opened, 1), [`a: ${LOST}`]);
  assert.equal(existsSync(openRunPath(file)), false);
  assert.equal((await open()).added, 1, "opening it again adds nothing");
  assert.deepEqual(said(SessionManager.open(file)), said(first.opened));
});

await test("several steps in one reply each get exactly one result, in order", async () => {
  const { open } = thread((manager) => {
    manager.appendMessage(user("Do all of it"));
    manager.appendMessage(assistant(["a", ["b", "edit"], "c", ["d", "mcp__freefall__act"]]));
    manager.appendMessage(result("a", true));
    manager.appendModelChange("test", "other");
  });
  const { opened } = await open();
  assert.deepEqual(added(opened, 4), [
    "a: result of a",
    `b: ${LOST_EDIT}`,
    `c: ${LOST}`,
    `d: ${LOST}`,
  ]);
});

await test("a crash while the results are being added leaves none out and none twice", async () => {
  const { file, open } = thread((manager) => {
    manager.appendMessage(user("Do both"));
    manager.appendMessage(assistant(["a", "b"]));
  });
  const mark = readFileSync(openRunPath(file), "utf8");
  await open();
  const lines = readFileSync(file, "utf8").split("\n");
  for (const upTo of [lines.length - 2, lines.length - 1]) {
    // Killed after the first result, or after the last one and before the mark was removed.
    writeFileSync(file, `${lines.slice(0, upTo).join("\n")}\n`);
    writeFileSync(openRunPath(file), mark);
    const { opened } = await open();
    assert.deepEqual(added(opened, 2), [`a: ${LOST}`, `b: ${LOST}`]);
    assert.equal(said(opened).length, 4);
  }
});

await test("an answer that was cut off gets one line, for the person and the model", async () => {
  for (const [name, write] of [
    ["before the first word", () => {}],
    [
      "after a step that reported back",
      (manager: SessionManager) => {
        manager.appendMessage(assistant(["a"]));
        manager.appendMessage(result("a", true));
      },
    ],
    [
      // Pi leaves the steps of a failed reply out, so a result for one would stand alone.
      "while Pi waited to try a failed request again",
      (manager: SessionManager) => void manager.appendMessage(assistant(["a"], "error")),
    ],
  ] as const) {
    const { open } = thread((manager) => {
      manager.appendMessage(user("Tell me"));
      write(manager);
    });
    const { opened, added: count } = await open();
    assert.equal(count, 1, name);
    assert.deepEqual(added(opened, 1), [`custom: ${CUT}`], name);
    const line = opened.getLeafEntry();
    assert.ok(line?.type === "custom_message" && line.display, "the person sees it");
    assert.equal((await open()).added, 1, "opening it again adds nothing");
  }
});

await test("nothing is added when the last answer was complete or stopped by the person", async () => {
  for (const reason of ["stop", "aborted"] as const) {
    const { open } = thread((manager) => {
      manager.appendMessage(user("Tell me"));
      manager.appendMessage(assistant(reason === "stop" ? [] : ["a"], reason));
    });
    assert.equal((await open()).added, 0, reason);
  }
});

await test("a step that may still be running never gets a result", async (t) => {
  const pending = (manager: SessionManager) => {
    manager.appendMessage(user("Send it"));
    manager.appendMessage(assistant(["a"]));
  };
  const cases: readonly (readonly [string, ReturnType<typeof thread>])[] = [
    ["the app that ran it is still open", thread(pending, { pid: process.pid })],
    ["another Mac ran it, though it has the same name", thread(pending, { machineId: "other" })],
    ["it is not known which Mac ran it", thread(pending, { machineId: undefined })],
    ["the mark is half written", thread(pending, '{"pid":4242,"leaf":"')],
    ["the mark is empty", thread(pending, "")],
    ["the mark names no entry of this thread", thread(pending, { leaf: "gone" })],
  ];
  for (const [name, { file, saved, open }] of cases) {
    await t.test(name, async () => {
      assert.equal((await open()).added, 0);
      assert.deepEqual(said(await runs.read(file)).length, 2);
      assert.equal(readFileSync(file, "utf8"), saved);
    });
  }

  await t.test("it reported back in the last moment of an app that was quitting", async () => {
    const { file } = thread(pending);
    const quitting = SessionManager.open(file);
    const mark = JSON.parse(readFileSync(openRunPath(file), "utf8")) as object;
    const last = new OpenRuns({
      identity: async () => THIS_MAC,
      isPidAlive: () => {
        const leaf = quitting.appendMessage(result("a"));
        writeFileSync(openRunPath(file), JSON.stringify({ ...mark, leaf }));
        return false;
      },
    });
    assert.deepEqual(added(await last.settle(file), 2), ["a: result of a", `custom: ${CUT}`]);
  });

  await t.test("no app of ours ran it", async () => {
    const { file, open } = thread(pending);
    writeFileSync(openRunPath(file), "");
    const nobody = new OpenRuns({ identity: async () => THIS_MAC, isPidAlive: () => false });
    assert.equal((await open(nobody)).added, 0);
  });

  await t.test("this Mac does not know its own number", async () => {
    const { open } = thread(pending, { machineId: undefined });
    const nameless = new OpenRuns({
      identity: async () => ({ pid: 1, hostname: THIS_MAC.hostname }),
      isPidAlive: () => false,
    });
    assert.equal((await open(nameless)).added, 0);
  });

  await t.test("pi in the terminal went on with the thread and runs a step now", async () => {
    const { file, saved } = thread(pending);
    const terminal = SessionManager.open(file);
    terminal.appendMessage(user("Go on"));
    terminal.appendMessage(assistant(["b"]));
    const before = readFileSync(file, "utf8");
    assert.notEqual(before, saved);
    const opened = await runs.settle(file);
    assert.equal(readFileSync(file, "utf8"), before);
    assert.equal(said(opened).length, 4);
  });

  await t.test("the thread was taken back to an earlier message", async () => {
    const { file } = thread(pending);
    const terminal = SessionManager.open(file);
    terminal.branch(terminal.getBranch()[0]!.id);
    terminal.appendMessage(assistant(["b"]));
    const before = readFileSync(file, "utf8");
    await runs.settle(file);
    assert.equal(readFileSync(file, "utf8"), before);
  });
});

await test("it fits a branch and a shortened thread", async () => {
  const { open } = thread((manager) => {
    manager.appendMessage(user("First"));
    const answered = manager.appendMessage(assistant([]));
    manager.appendMessage(user("A way not taken"));
    manager.appendMessage(assistant(["old"]));
    manager.branch(answered);
    const kept = manager.appendMessage(user("Second"));
    manager.appendMessage(assistant([]));
    manager.appendCompaction("What came before", kept, 1000);
    manager.appendMessage(user("Third"));
    manager.appendMessage(assistant(["a"]));
  });
  const { opened, added: count } = await open();
  assert.equal(count, 1);
  assert.deepEqual(added(opened, 3), ["user: Third", "assistant: On it.<toolCall>", `a: ${LOST}`]);
  assert.ok(!said(opened).some((line) => line.startsWith("old:")));
});

await test("a thread that was being shortened when the app closed says it was cut off", async () => {
  const { open } = thread((manager) => {
    const kept = manager.appendMessage(user("First"));
    manager.appendCompaction("What came before", kept, 1000);
  });
  const { opened } = await open();
  assert.deepEqual(added(opened, 1), [`custom: ${CUT}`]);
});

await test("a line that cannot be saved is not kept in memory either", async (t) => {
  const { file, open } = thread((manager) => {
    manager.appendMessage(user("Do both"));
    manager.appendMessage(assistant(["a", "b"]));
  });
  const append = SessionManager.prototype.appendMessage;
  const save = t.mock.method(
    SessionManager.prototype,
    "appendMessage",
    function (this: SessionManager, message: Parameters<typeof append>[0]) {
      if (save.mock.callCount() === 0) return append.call(this, message);
      // What Pi does on a full disk: it keeps the entry, and half a line reaches the file.
      (this as unknown as { fileEntries: unknown[] }).fileEntries.push({ id: "unsaved" });
      appendFileSync(file, '{"type":"mess');
      throw new Error("ENOSPC: no space left on device");
    },
  );
  t.mock.method(console, "warn", () => undefined);
  const opened = await runs.settle(file);
  save.mock.restore();
  assert.deepEqual(added(opened, 1), [`a: ${LOST}`]);
  assert.ok(existsSync(openRunPath(file)), "the rest is added next time");
  const later = await open();
  assert.deepEqual(added(later.opened, 2), [`a: ${LOST}`, `b: ${LOST}`]);
});

await test("every kind of provider gets one result for each step, in its own form", async () => {
  const { open } = thread((manager) => {
    manager.appendMessage(user("Do both"));
    manager.appendMessage(assistant(["call_a", "call_b"]));
    manager.appendMessage(result("call_a"));
  });
  const { opened } = await open();
  opened.appendMessage(user("Go on"));
  const messages = opened.buildSessionContext().messages as Message[];
  const models = [
    getModel("anthropic", "claude-sonnet-4-5"),
    getModel("openai", "gpt-5"),
    getModel("google", "gemini-2.5-flash"),
    getModel("openrouter", "moonshotai/kimi-k2.6"),
  ];
  assert.equal(new Set(models.map(({ api }) => api)).size, models.length);
  for (const model of models) {
    let sent = "";
    const reply = stream(
      model,
      { messages },
      {
        apiKey: "unused",
        onPayload: (payload) => {
          sent = JSON.stringify(payload);
          throw new Error("Nothing leaves this test");
        },
      },
    );
    await reply.result();
    assert.equal(sent.split(LOST).length - 1, 1, `${model.api}: the words arrive once`);
    assert.equal(sent.split("result of call_a").length - 1, 1, model.api);
    assert.ok(!sent.includes("No result provided"), model.api);
    assert.ok(sent.indexOf(LOST) < sent.indexOf("Go on"), `${model.api}: before the next message`);
  }
});

await test("a mark that cannot be written or removed does not disturb the run", async (t) => {
  const warned = t.mock.method(console, "warn", () => undefined);
  const { file, manager } = thread((thread) => thread.appendMessage(user("Send it")));
  rmSync(openRunPath(file));
  mkdirSync(join(openRunPath(file), "in-the-way"), { recursive: true });
  const session = { sessionManager: manager } as unknown as AgentSession;
  const event = (type: string) => runs.follow(session, { type } as unknown as AgentSessionEvent);
  event("agent_start");
  event("message_end");
  await setImmediate();
  event("agent_settled");
  assert.equal(warned.mock.callCount(), 2);
});
