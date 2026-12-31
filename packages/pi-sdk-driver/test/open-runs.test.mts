import assert from "node:assert/strict";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { getModel, stream } from "@earendil-works/pi-ai/compat";
import type { AssistantMessage, Message, ToolResultMessage } from "@earendil-works/pi-ai";
import {
  SessionManager,
  type AgentSession,
  type AgentSessionEvent,
} from "@earendil-works/pi-coding-agent";
import { OpenRuns, openRunPath, processStart } from "../dist/open-runs.js";
import { viewSession } from "../dist/session-history.js";
import { makeReady } from "../dist/session-saving.js";
import { transcriptFromSession } from "../dist/session-supervisor-utils.js";
import {
  buildOwnLease,
  leaseHeldBy,
  sessionLeasePath,
  type LeaseIdentity,
} from "../dist/session-lease.js";

const THIS_MAC = { pid: 1, hostname: "same-name", machineId: "this-mac", token: "this-app" };
const OTHER_APP = { ...THIS_MAC, pid: 2, token: "other-app" };
const DEAD = 4242;
const LOST =
  "Mahoraga closed before this step reported back. It may have run in full, in part or not at all, or still be running. Check before doing it again.";
const LOST_EDIT =
  "Mahoraga closed before this step reported back. It may have run in full, in part or not at all. Check before doing it again.";
const ENDED =
  "This step had ended, but Mahoraga closed before its result was saved. Check what it did before doing it again.";
const NOT_RUN = "This requested step was not run, because it had not begun when Mahoraga closed.";
const CUT = "Mahoraga closed before this answer was finished. Nothing was sent again.";

const runs = new OpenRuns({
  identity: async () => THIS_MAC,
  isPidAlive: (pid) => pid !== DEAD,
  holder: (file) => {
    const holder = leaseHeldBy(file, THIS_MAC);
    return holder === "us" || holder === "nobody" ? holder : "other";
  },
});

/** From now on this one holds the thread. */
const hold = (file: string, holder: LeaseIdentity = THIS_MAC) =>
  writeFileSync(sessionLeasePath(file), JSON.stringify(buildOwnLease(holder, 0)));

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
      : JSON.stringify({
          pid: DEAD,
          machineId: THIS_MAC.machineId,
          owner: "app-that-is-gone",
          session: manager.getSessionId(),
          leaf: manager.getLeafId(),
          ...mark,
        }),
  );
  hold(file);
  const saved = readFileSync(file, "utf8");
  // What comes between this and the first entry in the app is a part of it.
  const settle = async (by = runs) => {
    const opened = await by.settle(file, manager.getSessionId());
    makeReady(opened);
    return opened;
  };
  const open = async (by = runs) => {
    const opened = await settle(by);
    const now = readFileSync(file, "utf8");
    assert.ok(now.startsWith(saved), "what was in the file is unchanged");
    return { opened, added: now.slice(saved.length).split("\n").filter(Boolean).length };
  };
  return { file, saved, open, settle, manager };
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
    const { file, settle } = thread(pending);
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
    assert.deepEqual(added(await settle(last), 2), ["a: result of a", `custom: ${CUT}`]);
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
    const { file, saved, settle } = thread(pending);
    const terminal = SessionManager.open(file);
    terminal.appendMessage(user("Go on"));
    terminal.appendMessage(assistant(["b"]));
    const before = readFileSync(file, "utf8");
    assert.notEqual(before, saved);
    const opened = await settle();
    assert.equal(readFileSync(file, "utf8"), before);
    assert.equal(said(opened).length, 4);
  });

  await t.test("the thread was taken back to an earlier message", async () => {
    const { file, settle } = thread(pending);
    const terminal = SessionManager.open(file);
    terminal.branch(terminal.getBranch()[0]!.id);
    terminal.appendMessage(assistant(["b"]));
    const before = readFileSync(file, "utf8");
    await settle();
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

/** A disk with this much room, for whatever is added to a file. Gives it all back at the end. */
function limitedDisk(t: TestContext) {
  let room = Infinity;
  const { appendFileSync } = fs;
  t.mock.method(fs, "appendFileSync", (target: string | number, text: string) => {
    const bytes = Buffer.from(text);
    const fits = bytes.subarray(0, room);
    appendFileSync(target, fits);
    room -= fits.length;
    if (fits.length < bytes.length) {
      throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    }
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  t.mock.method(console, "warn", () => undefined);
  return (bytes: number) => {
    room = bytes;
  };
}
const NO_ROOM = /^Error: There is no room left on the disk, .*not saved yet/;
const CHANGED =
  /^Error: The end of this chat is not saved, because another program changed its file/;

await test("a cut-off thread opens on a full disk, and its words are saved once there is room", async (t) => {
  const limit = limitedDisk(t);
  const words = [`a: ${LOST}`, `b: ${LOST}`];
  for (const [name, room, halfLine] of [
    ["nothing fits", 0, ""],
    ["a part of the first word fits", 60, ""],
    ["one of two fits", 520, ""],
    ["the run itself ended in the middle of a line", 0, '{"type":"message","id":"half'],
  ] as const) {
    await t.test(name, async () => {
      limit(Infinity);
      const { file, saved, settle } = thread((manager) => {
        manager.appendMessage(user("Do both"));
        manager.appendMessage(assistant(["a", "b"]));
      });
      if (halfLine) writeFileSync(file, saved + halfLine);
      const before = readFileSync(file, "utf8");
      limit(room);
      assert.deepEqual(added(await runs.read(file), 2), words, "it can be read");
      const opened = await settle();
      assert.deepEqual(added(opened, 2), words, "the person and the model have the words");
      const some = readFileSync(file, "utf8");
      assert.ok(some.startsWith(before), "it only grows");
      assert.ok(existsSync(openRunPath(file)), "the mark stays until they are saved");

      // Still no room: the next message fails as ever, and is not lost while the thread is open.
      limit(Math.min(room, 60));
      assert.throws(() => opened.appendMessage(user("Go on")), NO_ROOM);
      assert.ok(readFileSync(file, "utf8").startsWith(some));
      // Killed now, the thread says the same again.
      assert.deepEqual(added(await runs.read(file), 2), words);

      limit(Infinity);
      opened.appendMessage(user("And now?"));
      const all = ["user: Do both", "assistant: On it.<toolCall><toolCall>", ...words];
      const everything = [...all, "user: Go on", "user: And now?"];
      assert.deepEqual(said(opened), everything);
      assert.deepEqual(
        said(SessionManager.open(file)),
        everything,
        "all of it is in the file, in order",
      );
      opened.appendMessage(user("Later"));
      assert.equal(said(SessionManager.open(file)).length, 7, "and it goes on as usual");
    });
  }
});

/** A cut-off thread on a disk with room for a part of its words, and then for everything. */
async function waitingThread(t: TestContext, room = 40) {
  const limit = limitedDisk(t);
  const made = thread((manager) => {
    // Longer than what is remembered of its end.
    manager.appendMessage(user("Do both. ".repeat(1_000)));
    manager.appendMessage(assistant(["a", "b"]));
  });
  limit(room);
  const opened = await made.settle();
  limit(Infinity);
  return { ...made, opened, half: readFileSync(made.file, "utf8") };
}

await test("what another program adds behind half a line of ours is never cut", async (t) => {
  const theirs = (parentId: string) =>
    `${JSON.stringify({ type: "message", id: "theirs", parentId, timestamp: "", message: user("From the terminal") })}\n`;
  for (const room of [0, 40, 520]) {
    await t.test(`${room} bytes of ours fit before that`, async (t) => {
      const { file, opened, half } = await waitingThread(t, room);
      const line = theirs(opened.getBranch().at(-3)!.id);
      fs.appendFileSync(file, line);
      opened.appendMessage(user("Go on"));

      const now = readFileSync(file, "utf8");
      assert.ok(now.startsWith(half + line), "all of theirs and of ours stays where it was");
      const mine = [`a: ${LOST}`, `b: ${LOST}`, "user: Go on"];
      assert.deepEqual(added(SessionManager.open(file), 3), mine);
      const everything = await viewSession(file);
      const kept = everything.getEntries().filter(({ id }) => id === "theirs");
      assert.equal(kept.length, 1, "theirs can be read, also behind half a line");
      assert.deepEqual(added(everything, 3), mine);
    });
  }
});

await test("what waited is not saved into a file that changed or was taken over meanwhile", async (t) => {
  const other = () => {
    const { file } = thread((manager) => manager.appendMessage(user("Another thread")));
    return file;
  };
  for (const [name, change] of [
    ["another thread was put in its place", (file: string) => renameSync(other(), file)],
    [
      "another thread was written into it",
      (file: string) => writeFileSync(file, readFileSync(other(), "utf8").padEnd(20_000, " ")),
    ],
    [
      "only its first line names another thread",
      (file: string, id: string) =>
        writeFileSync(file, readFileSync(file, "utf8").replace(id, "x".repeat(id.length))),
    ],
    [
      "it was put back from a copy",
      (file: string) => {
        writeFileSync(`${file}.copy`, readFileSync(file));
        renameSync(`${file}.copy`, file);
      },
    ],
    [
      "it was written anew, as long as before",
      (file: string) =>
        writeFileSync(file, readFileSync(file, "utf8").replace(/.{40}$/s, "y".repeat(40))),
    ],
    [
      "it is shorter",
      (file: string) => writeFileSync(file, readFileSync(file, "utf8").slice(0, -50)),
    ],
    ["it is gone", (file: string) => rmSync(file)],
    ["another copy of the app holds it", (file: string) => hold(file, OTHER_APP)],
    ["its lock is gone", (file: string) => rmSync(sessionLeasePath(file))],
    ["its lock cannot be read", (file: string) => writeFileSync(sessionLeasePath(file), "{")],
  ] as const) {
    await t.test(name, async (t) => {
      const { file, opened } = await waitingThread(t);
      change(file, opened.getSessionId());
      const read = () => (existsSync(file) ? readFileSync(file, "utf8") : "none");
      const before = read();
      for (const text of ["Go on", "And now?"]) {
        assert.throws(() => opened.appendMessage(user(text)), CHANGED);
        assert.equal(read(), before, "nothing was written to it");
      }
      assert.ok(existsSync(openRunPath(file)), "and the mark stays");
    });
  }
});

await test("a previous owner leaves the mark of the new one alone", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const other = new OpenRuns({ identity: async () => OTHER_APP, isPidAlive: () => true });
  for (const [name, act] of [
    ["its run ends", (run) => run("agent_settled")],
    ["it is closed in the middle", (run) => run("session_shutdown", { reason: "quit" })],
    ["a step of it ends", (run) => run("tool_execution_end", { toolCallId: "a", durationMs: 1 })],
    [
      "a person says yes there",
      (run) => assert.equal(run("tool_call", { toolCallId: "a" }), undefined),
    ],
    [
      "it starts another run",
      async (run) => {
        run("agent_settled");
        run("agent_start");
        run("message_end", { message: user("Again") });
        await setImmediate();
      },
    ],
  ] as readonly (readonly [string, (run: ReturnType<typeof follow>) => unknown])[]) {
    for (const after of ["runs", "was closed in the middle", "ended its run"]) {
      await t.test(`${name}, and the new one ${after}`, async () => {
        const { file, run, manager } = await stepsOf(["a"]);
        run("tool_execution_start", { toolCallId: "a" });
        t.mock.timers.tick(1_000);

        hold(file, OTHER_APP);
        const theirs = follow(SessionManager.open(file), other);
        theirs("agent_start");
        theirs("message_end", { message: user("Mine now") });
        await setImmediate();
        if (after === "was closed in the middle") {
          theirs("session_shutdown", { reason: "quit" });
          rmSync(sessionLeasePath(file));
        }
        if (after === "ended its run") theirs("agent_settled");
        const mark = () =>
          existsSync(openRunPath(file)) ? readFileSync(openRunPath(file), "utf8") : "none";
        const before = mark();
        assert.equal(before.includes(OTHER_APP.token), after !== "ended its run");
        await act(run);
        assert.equal(mark(), before);
        assert.ok(manager);
      });
    }
  }
});

await test("nothing is believed from a mark that is wrong in any part", async (t) => {
  const pending = (manager: SessionManager) => {
    manager.appendMessage(user("Send it"));
    manager.appendMessage(assistant(["a", "b"]));
  };
  const right = thread(pending, { began: "Monday", waiting: ["a"], ended: ["b"], new: 1 });
  assert.deepEqual(added((await right.open()).opened, 2), [`a: ${NOT_RUN}`, `b: ${ENDED}`]);
  const lists = [
    "a",
    5,
    true,
    null,
    {},
    { 0: "a", length: 1 },
    [1],
    [null],
    ["a", 1],
    [["a"]],
    [""],
  ];
  const wrong: readonly (readonly [string, readonly unknown[]])[] = [
    ["waiting", lists],
    ["ended", lists],
    ["closed", ["yes", false, null, 1]],
    ["began", [5, null, "", {}]],
    ["pid", ["4242", 0, -1, 1.5, 2 ** 40, null, [DEAD]]],
    ["machineId", [null, "", 5]],
    ["owner", [undefined, null, "", 5]],
    ["session", [undefined, null, "", 5]],
    ["leaf", [undefined, null, "", 5, {}]],
  ];
  const marks = wrong.flatMap(([field, values]) =>
    values.map((value) => [`${field}: ${JSON.stringify(value)}`, { [field]: value }] as const),
  );
  const whole = ["null", "[]", "5", '"text"', "true", "{}", '{"pid":4242,"waiting":["a"', "\0"];
  const gone = new OpenRuns({
    identity: async () => THIS_MAC,
    isPidAlive: () => false,
    processStart: async () => "Tuesday",
  });
  const alive = new OpenRuns({
    identity: async () => THIS_MAC,
    isPidAlive: () => true,
    processStart: async () => "Tuesday",
  });
  for (const [name, mark] of [
    ...marks,
    ["a step both waits and ended", { waiting: ["a"], ended: ["a"] }] as const,
    ...whole.map((text) => [text, text] as const),
  ]) {
    await t.test(name, async () => {
      const { file, saved, open } = thread(pending, mark);
      for (const by of [gone, alive]) {
        assert.equal(said(await by.read(file)).length, 2);
        assert.equal((await open(by)).added, 0, "it opens, and nothing is said");
      }
      assert.equal(readFileSync(file, "utf8"), saved);
    });
  }
});

await test("what is written while the file is swapped does not count as saved", async (t) => {
  const { file, opened } = await waitingThread(t);
  const other = thread((manager) => manager.appendMessage(user("Another thread")));
  const { appendFileSync } = fs;
  t.mock.method(fs, "appendFileSync", (target: number, text: string) => {
    appendFileSync(target, text);
    renameSync(other.file, file);
  });
  syncBuiltinESMExports();
  assert.throws(() => opened.appendMessage(user("Go on")), CHANGED);
  assert.equal(readFileSync(file, "utf8"), other.saved);
  assert.ok(existsSync(openRunPath(file)), "its words are still not saved");
});

await test("a thread that changed hands or files while it was opened is not opened", async (t) => {
  const pending = (manager: SessionManager) => {
    manager.appendMessage(user("Send it"));
    manager.appendMessage(assistant(["a"]));
  };
  const ANOTHER = /its file belongs to another chat now/;
  const swap = (file: string) => {
    const other = thread(pending);
    writeFileSync(file, `${other.saved}{"type":"message","id":"half`);
  };
  const changes = [
    ["another copy took it over", (file: string) => hold(file, OTHER_APP), /held by pi-gui/],
    ["its lock is gone", (file: string) => rmSync(sessionLeasePath(file)), /its lock was lost/],
    [
      "its lock cannot be read",
      (file: string) => writeFileSync(sessionLeasePath(file), "{"),
      /its lock was lost/,
    ],
    ["the file is another thread now", swap, ANOTHER],
    [
      "the file is a copy of it now, as a fork is",
      (file: string) =>
        writeFileSync(file, readFileSync(file, "utf8").replace(/"id":"[^"]+"/, '"id":"a-fork"')),
      ANOTHER,
    ],
  ] as const;
  const { open } = fsPromises;
  for (const [name, change, refusal] of changes) {
    for (const marked of [true, false]) {
      for (const when of ["before it is opened", "while it is opened"]) {
        await t.test(`${name}, ${when}${marked ? "" : ", without a mark"}`, async (t) => {
          const { file, saved, settle } = thread(pending);
          // Pi ends such a line when it opens the file, and that is a write too.
          writeFileSync(file, `${saved}{"type":"message","id":"half`);
          if (!marked) rmSync(openRunPath(file));
          const mark = () =>
            existsSync(openRunPath(file)) && readFileSync(openRunPath(file), "utf8");
          const before = mark();
          let now = "";
          const happens = () => {
            if (now) return;
            change(file);
            now = readFileSync(file, "utf8");
          };
          if (when === "before it is opened") {
            // Right after the thread was claimed, the mark is what is looked at first.
            const { readFileSync: read } = fs;
            t.mock.method(fs, "readFileSync", ((path: string, ...rest: never[]) => {
              if (path === openRunPath(file)) {
                t.mock.restoreAll();
                syncBuiltinESMExports();
                happens();
              }
              return read(path, ...rest);
            }) as typeof fs.readFileSync);
          } else {
            t.mock.method(fsPromises, "open", (async (...args: Parameters<typeof open>) => {
              const handle = await open(...args);
              if (args[0] === file) happens();
              return handle;
            }) as typeof open);
          }
          syncBuiltinESMExports();
          t.after(() => {
            t.mock.restoreAll();
            syncBuiltinESMExports();
          });
          await assert.rejects(settle(), refusal);
          assert.ok(now, "it happened");
          assert.equal(readFileSync(file, "utf8"), now, "the file is as it was");
          assert.equal(mark(), before, "and so is the mark");
        });
      }
    }
  }
  await t.test("a swapped file is not shown with the words", async () => {
    const { file } = thread(pending);
    swap(file);
    assert.equal(said(await runs.read(file)).length, 2);
  });
});

await test("a run does not overwrite a mark whose words are not saved yet", async (t) => {
  const limit = limitedDisk(t);
  const { file, settle } = thread((manager) => {
    manager.appendMessage(user("Do it"));
    manager.appendMessage(assistant(["a"]));
  });
  const mark = readFileSync(openRunPath(file), "utf8");
  hold(file);
  limit(0);
  const opened = await settle();
  const run = follow(opened);
  run("agent_start");
  assert.throws(() => opened.appendMessage(user("Go on")));
  run("message_end", { message: user("Go on") });
  await setImmediate();
  run("agent_settled");
  assert.equal(readFileSync(openRunPath(file), "utf8"), mark);

  limit(Infinity);
  run("agent_start");
  opened.appendMessage(user("And now?"));
  run("message_end", { message: user("And now?") });
  await setImmediate();
  assert.notEqual(readFileSync(openRunPath(file), "utf8"), mark, "a saved one makes room");
  run("agent_settled");
  assert.equal(existsSync(openRunPath(file)), false);
});

/** Events of a run as Pi sends them, with the driver's extension in place. */
function follow(manager: SessionManager, by = runs) {
  const session = { sessionManager: manager } as unknown as AgentSession;
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const extend = by.extension as (pi: unknown) => void;
  extend({
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) =>
      handlers.set(event, handler),
  });
  const ctx = { sessionManager: manager };
  return (type: string, event: object = {}) => {
    const answer = handlers.get(type)?.({ type, ...event }, ctx);
    if (type !== "tool_call" && type !== "session_shutdown") {
      by.follow(session, { type, ...event } as unknown as AgentSessionEvent);
    }
    return answer;
  };
}

/** A run whose newest reply asked for these steps, as it is marked when its tools begin. */
async function stepsOf(calls: Parameters<typeof assistant>[0]) {
  const { file, manager } = thread((manager) => manager.appendMessage(user("Before")), "");
  rmSync(openRunPath(file));
  const run = follow(manager);
  const say = async (message: Parameters<SessionManager["appendMessage"]>[0]) => {
    run("message_end", { message });
    manager.appendMessage(message);
    await setImmediate();
  };
  run("agent_start");
  await say(user("Do it"));
  await say(assistant(calls));
  /** What the thread says when the app is gone now. */
  const lost = async () => {
    const mark = readFileSync(openRunPath(file), "utf8");
    writeFileSync(
      openRunPath(file),
      JSON.stringify({ ...(JSON.parse(mark) as object), pid: DEAD }),
    );
    const words = said(await runs.read(file)).slice(3);
    writeFileSync(openRunPath(file), mark);
    return words;
  };
  const mark = () => JSON.parse(readFileSync(openRunPath(file), "utf8")) as { waiting?: string[] };
  return { file, run, say, lost, mark, manager };
}

await test("each step says what is known about it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { run, say, lost, mark } = await stepsOf(["quick", "slow", "asked"]);
  assert.deepEqual(await lost(), [`quick: ${LOST}`, `slow: ${LOST}`, `asked: ${LOST}`]);

  for (const id of ["quick", "slow"]) {
    run("tool_execution_start", { toolCallId: id });
    assert.equal(run("tool_call", { toolCallId: id }), undefined);
  }
  run("tool_execution_start", { toolCallId: "asked" });
  run("tool_execution_end", { toolCallId: "quick", durationMs: 3 });
  assert.equal((await lost())[0], `quick: ${ENDED}`);
  t.mock.timers.tick(1_000);
  assert.deepEqual(mark().waiting, ["asked"]);
  assert.deepEqual(await lost(), [`quick: ${ENDED}`, `slow: ${LOST}`, `asked: ${NOT_RUN}`]);

  // The person says yes: from here on it may have run.
  assert.equal(run("tool_call", { toolCallId: "asked" }), undefined);
  assert.deepEqual(await lost(), [`quick: ${ENDED}`, `slow: ${LOST}`, `asked: ${LOST}`]);
  run("tool_execution_end", { toolCallId: "asked", durationMs: 0 });

  // Pi saves the results one after the other. The next reply starts anew, also with the same name.
  await say(result("quick"));
  assert.deepEqual(await lost(), ["quick: result of quick", `slow: ${LOST}`, `asked: ${ENDED}`]);
  await say(result("slow"));
  await say(result("asked"));
  await say(assistant(["quick"]));
  assert.equal((await lost()).at(-1), `quick: ${LOST}`);
});

await test("a step that was refused never ran, and one inside a script says nothing about the script", async () => {
  const { run, lost, mark } = await stepsOf(["refused", "script"]);
  run("tool_execution_start", { toolCallId: "refused" });
  run("tool_execution_end", { toolCallId: "refused", isError: true });
  run("tool_execution_start", { toolCallId: "script" });
  run("tool_call", { toolCallId: "script" });
  run("tool_execution_start", { toolCallId: "script/1", parentToolCallId: "script" });
  run("tool_execution_end", {
    toolCallId: "script/1",
    parentToolCallId: "script",
    durationMs: 1,
  });
  assert.ok(!JSON.stringify(mark()).includes("script/1"), "the mark stays small");
  assert.deepEqual(await lost(), [`refused: ${NOT_RUN}`, `script: ${LOST}`]);
});

await test("two steps with the same name in one reply claim nothing about each other", async () => {
  const { run, say, lost, manager } = await stepsOf(["same", "same", "one"]);
  const rows = () =>
    transcriptFromSession(manager).flatMap((item) =>
      item.kind === "tool" ? [`${item.callId}: ${item.status}`] : [],
    );
  assert.deepEqual(rows(), ["same: running", "same: running", "one: running"]);
  run("tool_execution_start", { toolCallId: "same" });
  const ended = { result: { content: [{ type: "text", text: "Which one?" }] }, isError: false };
  run("tool_execution_end", { toolCallId: "same", ...ended });
  assert.deepEqual(rows(), ["same: running", "same: running", "one: running"]);
  assert.deepEqual(await lost(), [`same: ${LOST}`, `one: ${LOST}`]);
  run("tool_execution_end", { toolCallId: "one", ...ended });
  assert.deepEqual(rows(), ["same: running", "same: running", "one: success"]);

  // Both are over, but nobody can say which result is whose. Saved, each has a row of its own.
  run("tool_execution_end", { toolCallId: "same", ...ended, isError: true });
  assert.deepEqual(rows(), ["same: error", "same: error", "one: success"]);
  const unclear = transcriptFromSession(manager).filter(
    (item) => item.kind === "tool" && JSON.stringify(item.output).includes('"unreported":true'),
  );
  assert.equal(unclear.length, 2);
  await say(result("same"));
  assert.equal(rows().length, 4);
});

await test("without its last look at each step the driver never says that one was not run", async () => {
  const { file, manager } = thread((manager) => manager.appendMessage(user("Do it")), "");
  hold(file);
  const session = { sessionManager: manager } as unknown as AgentSession;
  const event = (type: string, more: object = {}) =>
    runs.follow(session, { type, ...more } as unknown as AgentSessionEvent);
  event("agent_start");
  const message = assistant(["a"]);
  event("message_end", { message });
  manager.appendMessage(message);
  await setImmediate();
  event("tool_execution_start", { toolCallId: "a" });
  event("tool_execution_end", { toolCallId: "a", isError: true });
  const mark = JSON.parse(readFileSync(openRunPath(file), "utf8")) as { waiting?: string[] };
  assert.equal(mark.waiting, undefined);
});

await test("a step never begins while its mark says that it waits", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(console, "warn", () => undefined);
  const { file, run, mark } = await stepsOf(["asked"]);
  run("tool_execution_start", { toolCallId: "asked" });
  t.mock.timers.tick(1_000);
  assert.deepEqual(mark().waiting, ["asked"]);

  const flushed: (boolean | undefined)[] = [];
  const readOnly = () => {
    throw Object.assign(new Error("EROFS: read-only file system"), { code: "EROFS" });
  };
  const write = t.mock.method(fs, "writeFileSync", (...[, , options]: unknown[]) => {
    flushed.push((options as { flush?: boolean } | undefined)?.flush);
    readOnly();
  });
  const remove = t.mock.method(fs, "rmSync", readOnly);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const answer = run("tool_call", { toolCallId: "asked" }) as { block?: boolean; reason?: string };
  assert.equal(answer.block, true, "neither changed nor removed, so the step does not run");
  assert.match(answer.reason!, /^This \w+ step was not run, because [^\n]*$/);
  assert.equal(flushed[0], true, "a power cut must not bring the old mark back");

  remove.mock.restore();
  syncBuiltinESMExports();
  assert.equal(
    run("tool_call", { toolCallId: "asked" }),
    undefined,
    "a removed one claims nothing",
  );
  assert.equal(existsSync(openRunPath(file)), false);
  write.mock.restore();
});

await test("a step does not begin while it is not known what its mark says", async (t) => {
  for (const [name, holder, canWrite, begins] of [
    ["we hold the thread, so the mark is written anew", THIS_MAC, true, true],
    ["we hold it, but nothing can be written or removed", THIS_MAC, false, false],
    ["another copy holds it", OTHER_APP, true, false],
  ] as const) {
    await t.test(name, async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      t.mock.method(console, "warn", () => undefined);
      const { file, run, mark, lost } = await stepsOf(["asked"]);
      run("tool_execution_start", { toolCallId: "asked" });
      t.mock.timers.tick(1_000);
      assert.deepEqual(await lost(), [`asked: ${NOT_RUN}`]);
      const before = JSON.stringify(mark());
      hold(file, holder);

      const { readFileSync: read, writeFileSync: write } = fs;
      const fails = (code: string) => {
        throw Object.assign(new Error(code), { code });
      };
      let failed = 0;
      t.mock.method(fs, "readFileSync", ((path: string, ...rest: never[]) => {
        if (path !== openRunPath(file)) return read(path, ...rest);
        failed += 1;
        return fails("EIO");
      }) as typeof fs.readFileSync);
      if (!canWrite) {
        t.mock.method(fs, "writeFileSync", ((path: string, ...rest: [string]) =>
          path === openRunPath(file) ? fails("EIO") : write(path, ...rest)) as typeof write);
        t.mock.method(fs, "rmSync", () => fails("EIO"));
      }
      syncBuiltinESMExports();
      t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      });
      const answer = run("tool_call", { toolCallId: "asked" }) as { block?: boolean } | undefined;
      t.mock.restoreAll();
      syncBuiltinESMExports();
      assert.ok(failed > 0, "it happened");
      assert.equal(answer?.block !== true, begins);
      // Interrupted now, a step that began is never said not to have run.
      if (begins) assert.deepEqual(await lost(), [`asked: ${LOST}`]);
      else assert.equal(JSON.stringify(mark()), before);
    });
  }
});

await test("a thread that was closed inside the app does not say that the app closed", async () => {
  const { file, run, lost } = await stepsOf(["ran"]);
  run("tool_execution_start", { toolCallId: "ran" });
  run("tool_call", { toolCallId: "ran" });
  run("session_shutdown", { reason: "reload" });
  assert.deepEqual(await lost(), [`ran: ${LOST}`]);
  run("session_shutdown", { reason: "quit" });
  assert.deepEqual(await lost(), [
    `ran: ${LOST.replace("Mahoraga closed", "This thread was closed")}`,
  ]);
  assert.equal((await runs.read(file)).getEntries().length, 3, "nothing while the app is open");
});

await test("a complete answer with a note of an extension after it is not called cut off", async () => {
  const note = (manager: SessionManager) =>
    manager.appendCustomMessageEntry("an-extension", "Done in 3 s", true);
  const complete = thread((manager) => {
    manager.appendMessage(user("Tell me"));
    manager.appendMessage(assistant([]));
    note(manager);
  });
  assert.equal((await complete.open()).added, 0);
  const cut = thread((manager) => {
    manager.appendMessage(user("Tell me"));
    note(manager);
  });
  assert.deepEqual(added((await cut.open()).opened, 1), [`custom: ${CUT}`]);
});

await test("a process number that belongs to another program now does not hide a loss", async (t) => {
  const pending = (manager: SessionManager) => {
    manager.appendMessage(user("Send it"));
    manager.appendMessage(assistant(["a"]));
  };
  for (const [name, began, now, count] of [
    ["another program has the number", "Monday", "Tuesday", 1],
    ["it is the same process", "Monday", "Monday", 0],
    ["nobody can say when the process began", "Monday", undefined, 0],
    ["the mark does not say when its process began", undefined, "Tuesday", 0],
  ] as const) {
    await t.test(name, async () => {
      const { open } = thread(pending, { pid: process.pid, began });
      const asking = new OpenRuns({
        identity: async () => THIS_MAC,
        isPidAlive: () => true,
        processStart: async () => now,
      });
      assert.equal((await open(asking)).added, count);
    });
  }
  await t.test("macOS names the same moment in every language and time zone", async (t) => {
    if (process.platform !== "darwin") return t.skip("Asks macOS");
    const here = await processStart(process.pid);
    assert.ok(here);
    const { TZ, LC_ALL } = process.env;
    t.after(() => {
      for (const [name, value] of Object.entries({ TZ, LC_ALL })) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });
    process.env.TZ = "Asia/Tokyo";
    process.env.LC_ALL = "de_DE.UTF-8";
    assert.equal(await processStart(process.pid), here);
    assert.equal(await processStart(2 ** 22), undefined);
  });
});

await test("a mark that another process wrote meanwhile is not taken for the old one", async () => {
  const { file, open } = thread((manager) => manager.appendMessage(user("Tell me")));
  const takenOver = new OpenRuns({
    identity: async () => THIS_MAC,
    isPidAlive: (pid) => {
      const mark = JSON.parse(readFileSync(openRunPath(file), "utf8")) as object;
      writeFileSync(openRunPath(file), JSON.stringify({ ...mark, owner: "a new one" }));
      return pid !== DEAD;
    },
  });
  assert.equal((await open(takenOver)).added, 0);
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
  hold(file);
  mkdirSync(join(openRunPath(file), "in-the-way"), { recursive: true });
  const session = { sessionManager: manager } as unknown as AgentSession;
  const event = (type: string) =>
    runs.follow(session, { type, message: user("Send it") } as unknown as AgentSessionEvent);
  event("agent_start");
  event("message_end");
  await setImmediate();
  event("agent_settled");
  assert.equal(warned.mock.callCount(), 2);
});
