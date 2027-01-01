import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { SessionRef } from "@pi-gui/session-driver";
import {
  followSteps,
  stepsUnderWay,
  UNREPORTED_OUTPUT,
  withUnreported,
} from "../dist/unreported-steps.js";
import { asSent, fullDisk, resultsOf } from "./fixtures/full-disk.mts";
import { openDriver, threadNames } from "./fixtures/unfinished-threads.mts";

const UNKNOWN =
  "No result was saved for this step, so it is not known whether it ran. Check before doing it again.";
const LAUNCH = { timeout: 60_000 };
type App = ReturnType<typeof openDriver>;

/** What the person sees after their message, one line for each row. */
async function rows({ driver }: App, ref: SessionRef) {
  const items = await driver.getTranscript(ref);
  return items.slice(1).map((item) => {
    if (item.kind !== "tool") return "text" in item ? `${item.kind}: ${item.text}` : item.kind;
    const output = item.output as typeof UNREPORTED_OUTPUT | undefined;
    const text = (output?.content ?? []).map((part) => part.text).join("");
    // A row of a step whose ID was used again has more behind it.
    return `${item.callId.split("#")[0]} ${output?.details?.unreported ? "unclear" : item.status}: ${text.trim()}`;
  });
}

const user = { role: "user", content: "Go on" };
const reply = (ids: readonly string[], stopReason = "toolUse") => ({
  role: "assistant",
  content: ids.map((id) => ({ type: "toolCall", id, name: "bash", arguments: {} })),
  stopReason,
});
const result = (toolCallId: string) => ({
  role: "toolResult",
  toolCallId,
  content: [{ type: "text", text: "done" }],
});

await test("every step without a result gets one that claims nothing, right behind its reply", () => {
  assert.equal(UNREPORTED_OUTPUT.content[0].text, UNKNOWN);
  const note = { role: "custom", customType: "note", content: "A note", display: true };
  for (const [name, messages, told] of [
    ["one step", [reply(["a"]), user], ["assistant", `a: ${UNKNOWN}`, "user"]],
    [
      "one of three",
      [reply(["a", "b", "c"]), result("a"), result("c"), user],
      ["assistant", "a: done", "c: done", `b: ${UNKNOWN}`, "user"],
    ],
    ["at the very end", [user, reply(["a"])], ["user", "assistant", `a: ${UNKNOWN}`]],
    [
      "an ID that is used again",
      [reply(["a"]), reply(["a"]), result("a"), user],
      ["assistant", `a: ${UNKNOWN}`, "assistant", "a: done", "user"],
    ],
    [
      "two with one ID, of which the first has a result",
      [reply(["a", "a", "b"]), result("a"), result("b"), user],
      ["assistant", "a: done", "b: done", `a: ${UNKNOWN}`, "user"],
    ],
    [
      "two with one ID and a result each",
      [reply(["a", "a"]), result("a"), result("a"), user],
      ["assistant", "a: done", "a: done", "user"],
    ],
    ["before a note", [reply(["a"]), note, user], ["assistant", `a: ${UNKNOWN}`, "custom", "user"]],
    ["none is missing", [reply(["a"]), result("a"), user], ["assistant", "a: done", "user"]],
    // Pi leaves these replies out, so a result would stand alone.
    ["a reply that was stopped", [reply(["a"], "aborted"), user], ["assistant", "user"]],
    ["a reply that failed", [reply(["a"], "error"), user], ["assistant", "user"]],
  ] as const) {
    const lines = withUnreported(messages as unknown as Parameters<typeof withUnreported>[0]).map(
      (message) =>
        message.role === "toolResult"
          ? `${message.toolCallId}: ${(message.content[0] as { text: string }).text}`
          : message.role,
    );
    assert.deepEqual(lines, told, name);
  }
});

const EXPECTED: Readonly<Record<string, readonly string[]>> = {
  command: [`command unclear: ${UNKNOWN}`],
  "a file edit": [`edit unclear: ${UNKNOWN}`],
  script: [`script unclear: ${UNKNOWN}`],
  several: ["quick", "wrong", "slow"].map((id) => `${id} unclear: ${UNKNOWN}`),
  question: [`question unclear: ${UNKNOWN}`],
  failed: ["failed error: no\n\n\nCommand exited with code 3"],
  answer: [],
  finished: ["message: All done."],
};

await test("threads that were running when the app was killed", LAUNCH, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-killed-"));
  const killed = spawn(
    process.execPath,
    [join(import.meta.dirname, "fixtures/unfinished-threads.mts"), root],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  t.after(() => killed.kill("SIGKILL"));
  await once(killed.stdout, "data");
  const refs = JSON.parse(readFileSync(join(root, "refs.json"), "utf8")) as Record<
    string,
    SessionRef
  >;
  killed.kill("SIGKILL");
  await once(killed, "exit");
  // The command itself lives on, and finishes with nobody to report to.
  const app = openDriver(root);
  writeFileSync(app.file("go.txt"), "");

  for (const name of threadNames) {
    await t.test(name, async () => {
      const ref = refs[name]!;
      const file = (await app.driver.getSessionFilePath(ref))!;
      const saved = readFileSync(file, "utf8");
      assert.deepEqual(await rows(app, ref), EXPECTED[name], "before it is opened");
      await app.driver.openSession(ref);
      assert.deepEqual(await rows(app, ref), EXPECTED[name], "once it is open");
      assert.ok(readFileSync(file, "utf8") === saved, "nothing was added");
      assert.equal(app.histories.has(name), false, "nothing is sent by itself");

      const steps = EXPECTED[name]!.filter((row) => !row.startsWith("message: "));
      for (const text of ["Go on", "And now?"]) {
        await app.driver.sendUserMessage(ref, { text });
        const results = resultsOf(app.histories.get(name)!);
        assert.deepEqual(
          results.map(({ text }) => text.trim()),
          steps.map((row) => row.slice(row.indexOf(": ") + 2)),
          "the model reads the same as the person",
        );
      }
      await app.driver.closeSession(ref);
      const now = readFileSync(file, "utf8");
      assert.ok(now.startsWith(saved) && !now.includes(UNKNOWN), "it is never saved");
      assert.deepEqual((await rows(app, ref)).slice(0, EXPECTED[name]!.length), EXPECTED[name]);
    });
  }
  await t.test("the step that was asked about never ran", () => {
    assert.equal(existsSync(app.file("never.txt")), false);
  });
});

await test(
  "a step that runs now is running, and one that ended beside it shows how",
  LAUNCH,
  async (t) => {
    const app = openDriver(mkdtempSync(join(tmpdir(), "pi-under-way-")));
    const ref = await app.start("several");
    t.after(() => app.driver.closeSession(ref));
    while (!existsSync(app.file("several.txt"))) await delay(20);
    let now = await rows(app, ref);
    // As when a person first looks at a thread that a schedule started.
    while (now.filter((row) => row.includes("running")).length > 1) {
      await delay(20);
      now = await rows(app, ref);
    }
    assert.match(now[0]!, /^quick success: /);
    assert.match(now[1]!, /^wrong error: .*code 3/s);
    assert.equal(now[2], "slow running: ");

    writeFileSync(app.file("go.txt"), "");
    while (!(await rows(app, ref)).includes("message: Done.")) await delay(20);
    const after = await rows(app, ref);
    assert.deepEqual(after.slice(0, 2), now.slice(0, 2), "as it is saved");
    assert.match(after[2]!, /^slow success: /);
  },
);

await test(
  "a step whose reply found no room does not run, and does not look as if it did",
  LAUNCH,
  async (t) => {
    const app = openDriver(mkdtempSync(join(tmpdir(), "pi-no-reply-")));
    const ref = await app.create("two steps");
    const disk = fullDisk(t, (text) => (text.includes('"stopReason":"toolUse"') ? 0 : undefined));
    await assert.rejects(app.driver.sendUserMessage(ref, { text: "two steps" }), /no room left/);
    assert.equal(existsSync(app.file("both.txt")), false);
    const unknown = ["one", "two"].map((id) => `${id} unclear: ${UNKNOWN}`);
    assert.deepEqual((await rows(app, ref)).slice(0, 2), unknown);
    disk.free();
    await app.driver.closeSession(ref);
  },
);

await test("only the steps of the reply itself are followed", () => {
  const thread = {};
  const event = (type: string, more: object = {}) =>
    followSteps({ sessionManager: thread } as never, { type, ...more } as never);
  const open = () => [...(stepsUnderWay(thread) ?? [])].map(([id, outcome]) => [id, !outcome]);
  event("message_end", { message: reply(["a", "b"]) });
  event("tool_execution_end", { toolCallId: "a", parentToolCallId: "script" });
  event("tool_execution_end", { toolCallId: "other" });
  const all = [
    ["a", true],
    ["b", true],
  ];
  assert.deepEqual(open(), all, "a step inside a script says nothing about one of the reply");
  event("tool_execution_end", { toolCallId: "b" });
  assert.deepEqual(open(), [
    ["a", true],
    ["b", false],
  ]);
  event("message_end", { message: reply(["b"]) });
  assert.deepEqual(open(), [["b", true]], "it is another step, of the next reply");
  for (const stopReason of ["error", "aborted"]) {
    event("message_end", { message: reply(["b"], stopReason) });
    assert.deepEqual(open(), [], `Pi runs no step of a reply with ${stopReason}`);
  }
  event("message_end", { message: reply(["b"]) });
  event("agent_settled");
  assert.deepEqual(open(), []);
});

/** A thread as it was in the middle of its step. */
async function cutThread() {
  const root = mkdtempSync(join(tmpdir(), "pi-cut-"));
  const first = openDriver(root);
  const ref = await first.start("command");
  const file = (await first.driver.getSessionFilePath(ref))!;
  while (!existsSync(first.file("command.txt"))) await delay(20);
  const saved = readFileSync(file, "utf8");
  await first.driver.closeSession(ref);
  assert.ok(!readFileSync(file, "utf8").includes(UNKNOWN), "it was stopped, and that is saved");
  writeFileSync(file, saved);
  return { root, ref, file, saved };
}

await test(
  "also when the thread ends in half a line and its disk is still full",
  LAUNCH,
  async (t) => {
    for (const code of ["ENOSPC", "EACCES"]) {
      await t.test(code, async (t) => {
        const { root, ref, file, saved } = await cutThread();
        writeFileSync(file, `${saved}{"type":"message","id":"half`);
        const app = openDriver(root);
        const disk = fullDisk(t, () => 0, code);
        assert.deepEqual(await rows(app, ref), EXPECTED.command, "it can be read");
        await assert.rejects(
          app.driver.sendUserMessage(ref, { text: "Go on" }),
          /^Error: (?:There is no room left on the disk, so this chat|This chat) cannot go on/,
        );
        disk.free();
        await app.driver.sendUserMessage(ref, { text: "And now?" });
        assert.deepEqual(resultsOf(app.histories.get("command")!), [
          { id: "command", text: UNKNOWN },
        ]);
        await app.driver.closeSession(ref);
        const shown = await rows(app, ref);
        assert.deepEqual(shown, [...EXPECTED.command!, "message: And now?", "message: Going on."]);
      });
    }
  },
);

await test(
  "whether a step has a saved result is told by the thread, not by what the model sees of it",
  LAUNCH,
  async (t) => {
    const finished = async () => {
      const root = mkdtempSync(join(tmpdir(), "pi-hidden-"));
      const app = openDriver(root);
      const ref = await app.create("two steps");
      await app.driver.sendUserMessage(ref, { text: "two steps" });
      const file = (await app.driver.getSessionFilePath(ref))!;
      await app.driver.closeSession(ref);
      return { app, ref, file };
    };
    await t.test("an extension left it out", async () => {
      const { app, ref, file } = await finished();
      const manager = SessionManager.open(file);
      const result = manager
        .getEntries()
        .find((entry) => entry.type === "message" && entry.message.role === "toolResult")!;
      manager.appendContextEdit(result.id, null);
      await app.driver.sendUserMessage(ref, { text: "Go on" });
      const told = asSent(app.histories.get("two steps")!);
      assert.equal(told.split("(no output)").length - 1, 1, "it is left out");
      assert.ok(!told.includes(UNKNOWN));
      await app.driver.closeSession(ref);
    });
    await t.test("but it is of a later step with the same ID that has none", async () => {
      const { app, ref, file } = await finished();
      const manager = SessionManager.open(file);
      const [first] = manager
        .getEntries()
        .flatMap((entry) =>
          entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : [],
        );
      manager.appendMessage({ role: "user", content: "Again", timestamp: Date.now() });
      manager.appendMessage({ ...first!, timestamp: Date.now() });
      await app.driver.sendUserMessage(ref, { text: "Go on" });
      const told = resultsOf(app.histories.get("two steps")!).map(({ text }) => text);
      assert.deepEqual(told, ["(no output)", "(no output)", UNKNOWN, UNKNOWN]);
      await app.driver.closeSession(ref);
    });
    await t.test("something is lost before the result, so nobody knows whose it is", async () => {
      const { app, ref, file } = await finished();
      const lines = readFileSync(file, "utf8").split("\n");
      const first = lines.findIndex((line) => line.includes('"role":"toolResult"'));
      lines[first] = lines[first]!.slice(0, 150);
      writeFileSync(file, lines.join("\n"));
      await app.driver.sendUserMessage(ref, { text: "Go on" });
      const told = asSent(app.histories.get("two steps")!);
      assert.ok(told.includes("Result of the tool bash:"));
      // It can as well be of a later step that is lost, so it has a row of its own.
      assert.equal(told.split(UNKNOWN).length - 1, 2);
      const shown = (await rows(app, ref)).slice(0, 4);
      assert.match(shown.splice(2, 1)[0]!, /^custom: Something here could not be saved/);
      const unknown = ["one", "two"].map((id) => `${id} unclear: ${UNKNOWN}`);
      assert.deepEqual(shown, [...unknown, "two success: (no output)"]);
      await app.driver.closeSession(ref);
    });
  },
);

await test("also in a thread that an extension switches to by itself", LAUNCH, async () => {
  const { root, ref, file } = await cutThread();
  const app = openDriver(root);
  await app.create("finished");
  await app.switchTo(file);
  await app.driver.sendUserMessage(ref, { text: "Go on" });
  assert.deepEqual(resultsOf(app.histories.get("command")!), [{ id: "command", text: UNKNOWN }]);
  await app.driver.closeSession(ref);
});

await test(
  "a later step with the same ID says nothing about the one before it",
  LAUNCH,
  async (t) => {
    for (const [name, lost] of [
      ["the later reply is lost", 1],
      ["the later reply and the message before it are lost", 2],
      ["nothing of it is lost", 0],
    ] as const) {
      await t.test(name, async () => {
        const { root, ref, file } = await cutThread();
        const manager = SessionManager.open(file);
        const asked = manager
          .getEntries()
          .flatMap((entry) =>
            entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : [],
          )[0]!;
        const again = manager.appendMessage({ role: "user", content: "Again", timestamp: 1 });
        // Even within the same moment.
        const later = manager.appendMessage(asked);
        manager.appendMessage({
          role: "toolResult",
          toolCallId: "command",
          toolName: "bash",
          content: [{ type: "text", text: "It ran the second time" }],
          isError: false,
          timestamp: 2,
        });
        const lines = readFileSync(file, "utf8").split("\n");
        for (const id of [later, again].slice(0, lost)) {
          const at = lines.findIndex((line) => line.includes(`"id":"${id}"`));
          lines[at] = lines[at]!.slice(0, 120);
        }
        writeFileSync(file, lines.join("\n"));
        const app = openDriver(root);
        const steps = (await rows(app, ref)).filter((row) => row.startsWith("command "));
        assert.deepEqual(steps, [
          `command unclear: ${UNKNOWN}`,
          "command success: It ran the second time",
        ]);
        await app.driver.sendUserMessage(ref, { text: "Go on" });
        const told = app.histories.get("command")!;
        const [first, ...second] = resultsOf(told);
        assert.deepEqual(first, { id: "command", text: UNKNOWN });
        assert.deepEqual(
          second.map(({ text }) => text),
          lost ? [] : ["It ran the second time"],
        );
        assert.notEqual(second[0]?.id, "command", "two steps would go out as one");
        assert.ok(asSent(told).includes("It ran the second time"));
        await app.driver.closeSession(ref);
      });
    }
  },
);

await test(
  "a damaged thread is whole again too when an extension switches to it by itself",
  LAUNCH,
  async () => {
    const app = openDriver(mkdtempSync(join(tmpdir(), "pi-damaged-")));
    const ref = await app.create("finished");
    await app.driver.sendUserMessage(ref, { text: "finished" });
    const file = (await app.driver.getSessionFilePath(ref))!;
    await app.driver.closeSession(ref);
    const lines = readFileSync(file, "utf8").split("\n");
    const answer = lines.findIndex((line) => line.includes("All done."));
    const { id } = JSON.parse(lines[answer]!) as { id: string };
    // What was said after the answer hangs on it, and the answer itself is damaged.
    const next = { type: "message", id: "next", parentId: id, timestamp: "" };
    lines.splice(
      answer,
      1,
      lines[answer]!.slice(0, 150),
      JSON.stringify({ ...next, message: { ...user, content: "Then this", timestamp: 1 } }),
    );
    writeFileSync(file, lines.join("\n"));
    await app.create("finished");
    await app.switchTo(file);
    await app.driver.sendUserMessage(ref, { text: "Go on" });
    const told = asSent(app.histories.get("finished")!);
    for (const text of ["finished", "Something here could not be saved", "Then this", "Go on"]) {
      assert.ok(told.includes(text), text);
    }
    await app.driver.closeSession(ref);
  },
);

await test("also while another copy of the app still runs the step", LAUNCH, async (t) => {
  const { root, ref, file } = await cutThread();
  const first = openDriver(root);
  await first.driver.openSession(ref);
  t.after(() => first.driver.closeSession(ref));
  // After a long sleep its lock looks abandoned, and another copy may take the thread over.
  utimesSync(`${file}.lease`, new Date(0), new Date(0));
  const second = openDriver(root);
  await second.driver.sendUserMessage(ref, { text: "Go on" });
  assert.ok(asSent(second.histories.get("command")!).includes(UNKNOWN));
  await second.driver.closeSession(ref);
});

await test(
  "the results of all steps are kept when there was no room for the first one",
  LAUNCH,
  async (t) => {
    for (const [name, fits, end] of [
      ["the app is killed", 0, "killed"],
      ["there was room for one of the two, and the app is killed", 1, "killed"],
      ["the thread is closed while there is still no room", 0, "closed"],
      ["there is room again", 0, "goes on"],
    ] as const) {
      await t.test(name, async (t) => {
        const root = mkdtempSync(join(tmpdir(), "pi-no-room-"));
        const app = openDriver(root);
        const ref = await app.create("two steps");
        let results = 0;
        const disk = fullDisk(t, (text) => {
          if (text.includes('"role":"toolResult"')) results += 1;
          return results > fits ? 0 : undefined;
        });
        await assert.rejects(
          app.driver.sendUserMessage(ref, { text: "two steps" }),
          /no room left on the disk/,
        );
        assert.equal(readFileSync(app.file("both.txt"), "utf8"), "x\nx\n", "both ran");
        const done = ["one success: (no output)", "two success: (no output)"];
        assert.deepEqual((await rows(app, ref)).slice(0, 2), done, "the open thread shows them");

        const file = (await app.driver.getSessionFilePath(ref))!;
        const saved = readFileSync(file, "utf8");
        if (end === "goes on") {
          disk.free();
          await app.driver.sendUserMessage(ref, { text: "Go on" });
          const told = resultsOf(app.histories.get("two steps")!);
          assert.deepEqual(
            told.map(({ text }) => text),
            ["(no output)", "(no output)"],
          );
        } else if (end === "killed") disk.free();
        await app.driver.closeSession(ref);
        disk.free();
        if (end === "killed") writeFileSync(file, saved);

        const later = openDriver(root);
        const unknown = ["one", "two"].map((id) => `${id} unclear: ${UNKNOWN}`);
        const expected =
          end === "goes on" ? done : [...done.slice(0, fits), ...unknown.slice(fits)];
        assert.deepEqual((await rows(later, ref)).slice(0, 2), expected);
        await later.driver.sendUserMessage(ref, { text: "And now?" });
        const told = resultsOf(later.histories.get("two steps")!);
        assert.deepEqual(
          told.map(({ id, text }) => `${id} ${text === UNKNOWN ? "unclear" : "success"}: ${text}`),
          expected,
        );
        await later.driver.closeSession(ref);
      });
    }
  },
);
