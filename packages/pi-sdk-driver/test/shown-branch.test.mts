import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ForkSessionOptions } from "@pi-gui/session-driver";
import { fullDisk } from "./fixtures/full-disk.mts";
import { pause, setUp } from "./fixtures/scripted-thread.mts";

/**
 * A thread shows what its model knows, wherever in its history it was put. The file says that place
 * too, for the next start of the app and for another program. What another program added is shown.
 */

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : (content as readonly { readonly text?: string }[]).map(({ text }) => text ?? "").join("");

const ALL = ["one", "Answer 1", "two", "Answer 2", "three", "Answer 3"];

/** A thread with three answered messages, in the real driver and the real Pi. */
async function openThread(t: TestContext, extension?: Parameters<typeof setUp>[1]) {
  const thread = await setUp(t, extension);
  for (const text of ["one", "two", "three"]) assert.equal(await thread.send(text), "sent");
  const { ref, driver, session } = thread;
  const entries = async () => (await driver().getSessionTree(ref)).nodes;
  const shown = async () =>
    (await driver().getTranscript(ref)).flatMap((item) =>
      item.kind === "message" ? [item.text] : [],
    );
  // Pi's own note about a run that failed has no text.
  const known = () =>
    session()
      .agent.state.messages.flatMap((message) =>
        message.role === "user" || message.role === "assistant" ? [textOf(message.content)] : [],
      )
      .filter((text) => text !== "");
  return {
    ...thread,
    entries,
    shown,
    known,
    /** Puts the thread where this was said, as the history window does. */
    switchTo: async (text: string, options = {}) => {
      const target = (await entries()).find(
        ({ kind, preview }) => kind === "message" && preview === text,
      );
      return driver().navigateSessionTree(ref, target!.id, options);
    },
    /** What is shown, after checking that the model knows exactly that. */
    both: async () => {
      const now = await shown();
      assert.deepEqual(now, known());
      return now;
    },
    /** What the file says, to whoever opens it next. */
    inFile: async () =>
      SessionManager.open(await thread.file())
        .getBranch()
        .flatMap((entry) =>
          entry.type === "message" &&
          (entry.message.role === "user" || entry.message.role === "assistant")
            ? [textOf(entry.message.content)]
            : [],
        ),
    fork: async (options: Omit<ForkSessionOptions, "targetWorkspace">) => {
      const { snapshot } = await driver().forkSession(ref, {
        targetWorkspace: { workspaceId: ref.workspaceId, path: session().sessionManager.getCwd() },
        position: "after",
        ...options,
      });
      const copied = await driver().getTranscript(snapshot.ref);
      await driver().closeSession(snapshot.ref);
      return copied.flatMap((item) => (item.kind === "message" ? [item.text] : []));
    },
    /** Another program opens the file, and adds this where it finds the end of the thread. */
    another: async () => {
      const manager = SessionManager.open(await thread.file());
      return (text: string) => manager.appendMessage({ role: "user", content: text, timestamp: 1 });
    },
    /** Another program puts a whole other thread in place of the file. */
    replace: (file: string) => {
      const other = SessionManager.inMemory("/elsewhere");
      for (const content of ["a", "b", "c"]) {
        other.appendMessage({ role: "user", content: `not ours ${content}`, timestamp: 1 });
      }
      const lines = [other.getHeader(), ...other.getEntries()].map((line) => JSON.stringify(line));
      writeFileSync(file, `${lines.join("\n")}\n`);
    },
    /** And this one's entries even have the same IDs, as those of a fork do. */
    replaceWithLikeness: (file: string) => {
      const [, ...entries] = readFileSync(file, "utf8")
        .replaceAll("Answer", "Not ours")
        .split("\n");
      const header = JSON.stringify(SessionManager.inMemory("/elsewhere").getHeader());
      writeFileSync(file, [header, ...entries].join("\n"));
    },
  };
}

const FIRST = ALL.slice(0, 2);

await test("a switch is shown, known and in the file: at once, then, and after a restart", async (t) => {
  const thread = await openThread(t);
  assert.deepEqual(await thread.both(), ALL);
  assert.equal((await thread.switchTo("Answer 1")).cancelled, false);
  assert.deepEqual(await thread.both(), FIRST);
  assert.deepEqual(await thread.both(), FIRST, "and when it is asked for again");
  assert.deepEqual(await thread.inFile(), FIRST);

  for (const killed of [false, true]) {
    await thread.restart({ killed });
    assert.deepEqual(await thread.both(), FIRST);
  }

  await thread.send("four");
  const after = [...FIRST, "four", "Answer 4"];
  assert.deepEqual(thread.asked.at(-1), ["one", "four"]);
  assert.deepEqual(await thread.both(), after);
  await thread.close();
  assert.deepEqual(await thread.shown(), after, "closed, it is read from the file");
  await thread.open();
  assert.deepEqual(await thread.both(), after);

  await thread.switchTo("Answer 3");
  assert.deepEqual(await thread.both(), ALL, "the other branch is still there");
  await thread.restart();
  assert.deepEqual(await thread.both(), ALL);
  await thread.switchTo("Answer 4");
  assert.deepEqual(await thread.both(), after, "and so is this one");
});

await test("a switch to the first message leaves nothing of the thread, and its text", async (t) => {
  const thread = await openThread(t);
  assert.equal((await thread.switchTo("one")).editorText, "one");
  assert.deepEqual(await thread.both(), []);
  await thread.restart();
  assert.deepEqual(await thread.both(), []);
  await thread.send("other");
  assert.deepEqual(thread.asked.at(-1), ["other"]);
  assert.deepEqual(await thread.both(), ["other", "Answer 4"]);
  await thread.switchTo("Answer 3");
  assert.deepEqual(await thread.both(), ALL);
});

await test("a switch by an extension is no different", async (t) => {
  const thread = await openThread(t, (pi) => {
    pi.registerCommand("back", {
      description: "Goes back to an entry",
      handler: async (target, context) => {
        await context.navigateTree(target);
      },
    });
  });
  const first = (await thread.entries()).find(({ preview }) => preview === "Answer 1")!;
  await thread.driver().sendUserMessage(thread.ref, { text: `/back ${first.id}` });
  assert.deepEqual(await thread.both(), FIRST);
  await thread.restart();
  assert.deepEqual(await thread.both(), FIRST);
});

await test("nothing is written when the thread stays where it is", async (t) => {
  const thread = await openThread(t);
  const { leafId } = await thread.driver().getSessionTree(thread.ref);
  const before = readFileSync(await thread.file(), "utf8");
  await thread.driver().navigateSessionTree(thread.ref, leafId!);
  assert.equal(readFileSync(await thread.file(), "utf8"), before);
  assert.deepEqual(await thread.both(), ALL);
});

await test("a compaction and a switch to before it", async (t) => {
  const thread = await openThread(t);
  await thread.compact();
  const [summary, ...rest] = await thread.shown();
  assert.match(summary!, /^Answer 4/);
  assert.deepEqual(rest, thread.known());
  assert.deepEqual(rest, ["Answer 3"]);
  await thread.switchTo("Answer 2");
  assert.deepEqual(await thread.both(), ALL.slice(0, 4));
  await thread.restart();
  assert.deepEqual(await thread.both(), ALL.slice(0, 4));
});

await test("a fork right after a switch, also from what was said there", async (t) => {
  const thread = await openThread(t);
  await thread.switchTo("Answer 2");
  assert.deepEqual(await thread.fork({ sourceMessageIndex: 1 }), FIRST);
  assert.deepEqual(await thread.fork({ sourceMessageIndex: 3 }), ALL.slice(0, 4));
  await assert.rejects(thread.fork({ sourceMessageIndex: 5 }), /no rendered message index 5/);
  await thread.send("four");
  const after = [...ALL.slice(0, 4), "four", "Answer 4"];
  assert.deepEqual(await thread.fork({ sourceMessageIndex: 5 }), after);
  assert.deepEqual(await thread.fork({ sourceMessageIndex: 1 }), FIRST);
  assert.deepEqual(await thread.shown(), after);
});

await test("what another program adds is shown, each time, and can be forked from", async (t) => {
  const thread = await openThread(t);
  const say = await thread.another();
  say("from outside");
  const added = [...ALL, "from outside"];
  assert.deepEqual(await thread.shown(), added);
  assert.deepEqual(await thread.shown(), added, "also when it is asked for again");
  assert.deepEqual(await thread.fork({ sourceMessageIndex: 6 }), added);
  say("and more");
  assert.deepEqual(await thread.shown(), [...added, "and more"]);
  await thread.restart();
  assert.deepEqual(await thread.both(), [...added, "and more"]);
});

await test("another program goes on where the thread was put", async (t) => {
  const thread = await openThread(t);
  await thread.switchTo("Answer 1");
  (await thread.another())("from outside");
  assert.deepEqual(await thread.shown(), [...FIRST, "from outside"]);
  // A switch is the newest then.
  await thread.switchTo("Answer 2");
  assert.deepEqual(await thread.both(), ALL.slice(0, 4));
  await thread.restart();
  assert.deepEqual(await thread.both(), ALL.slice(0, 4));
  const entries = await thread.entries();
  assert.ok(entries.some(({ preview }) => preview === "from outside"));
});

await test("while the model answers, the open thread tells", async (t) => {
  const thread = await openThread(t);
  await thread.switchTo("Answer 1");
  const answering = pause(t);
  thread.whenAsked(answering.here);
  const sending = thread.send("four");
  await answering.arrived;
  (await thread.another())("from outside");
  assert.deepEqual(await thread.shown(), [...FIRST, "four"]);
  answering.release();
  await sending;
  assert.deepEqual(await thread.both(), [...FIRST, "four", "Answer 4"]);
});

await test("an answer that waits to be saved is not hidden by what another program adds", async (t) => {
  const thread = await openThread(t);
  const disk = fullDisk(t, (text) => (text.includes('"role":"assistant"') ? 0 : undefined));
  assert.equal(await thread.send("four"), "sent, with an error");
  disk.free();
  (await thread.another())("from outside");
  assert.deepEqual(await thread.both(), [...ALL, "four", "Answer 4"]);
  await thread.send("five");
  const after = [...ALL, "four", "Answer 4", "five", "Answer 5"];
  assert.deepEqual(await thread.both(), after);
  await thread.restart();
  assert.deepEqual(await thread.both(), after);
});

await test("a switch that cannot be saved still counts, and is saved with what is said next", async (t) => {
  const thread = await openThread(t);
  const disk = fullDisk(t);
  await thread.switchTo("Answer 1");
  assert.deepEqual(await thread.both(), FIRST);
  disk.free();
  await thread.send("four");
  const after = [...FIRST, "four", "Answer 4"];
  assert.deepEqual(await thread.both(), after);
  await thread.restart();
  assert.deepEqual(await thread.both(), after);
});

await test("a switch whose summary cannot be saved did not happen", async (t) => {
  const thread = await openThread(t);
  const disk = fullDisk(t);
  await assert.rejects(thread.switchTo("Answer 1", { summarize: true }), /no room left/);
  assert.deepEqual(await thread.both(), ALL);
  disk.free();
  await thread.send("four");
  assert.deepEqual(thread.asked.at(-1), ["one", "two", "three", "four"]);
  assert.deepEqual(await thread.both(), [...ALL, "four", "Answer 5"]);
});

await test("a switch does not bring a deleted file back", async (t) => {
  const thread = await openThread(t);
  const file = await thread.file();
  rmSync(file);
  await thread.switchTo("Answer 1");
  assert.deepEqual(await thread.both(), FIRST);
  assert.ok(!existsSync(file));
  await thread.send("four");
  const after = [...FIRST, "four", "Answer 4"];
  assert.deepEqual(await thread.both(), after);
  await thread.restart();
  assert.deepEqual(await thread.both(), after);
  await thread.switchTo("Answer 3");
  assert.deepEqual(await thread.both(), ALL);
});

const ANOTHER_THREAD = /its file belongs to another chat now/;

await test("another thread in place of the file is not shown, and not forked from", async (t) => {
  const thread = await openThread(t);
  const file = await thread.file();
  const answer = (await thread.entries()).find(({ preview }) => preview === "Answer 1")!;
  thread.replace(file);
  const replaced = readFileSync(file, "utf8");
  assert.deepEqual(await thread.both(), ALL);
  for (const choice of [
    { sourceMessageIndex: 1 },
    { sourceMessageIndex: 2 },
    { sourceMessageId: answer.id },
  ]) {
    await assert.rejects(thread.fork(choice), ANOTHER_THREAD);
  }
  await thread.close();
  await assert.rejects(thread.shown(), ANOTHER_THREAD, "closed, it is read from the file");
  assert.equal(readFileSync(file, "utf8"), replaced);
});

await test("another thread in place of the file is not copied when it comes after the choice", async (t) => {
  const thread = await openThread(t);
  (await thread.another())("from outside");
  const file = await thread.file();
  const { ref, session } = thread;
  const targetWorkspace = { workspaceId: ref.workspaceId, path: session().sessionManager.getCwd() };
  const threads = async () => (await thread.driver().listSessions()).sessions.length;
  const before = await threads();
  const fork = thread.driver().forkSession(ref, {
    position: "after",
    sourceMessageIndex: 6,
    // Where the copy goes is asked for once the message is found.
    get targetWorkspace() {
      thread.replaceWithLikeness(file);
      return targetWorkspace;
    },
  });
  await assert.rejects(fork, ANOTHER_THREAD);
  assert.equal(await threads(), before);
});

await test("a file whose start was damaged meanwhile is not shown, and not copied", async (t) => {
  const thread = await openThread(t);
  (await thread.another())("from outside");
  const file = await thread.file();
  writeFileSync(file, readFileSync(file, "utf8").replace('"type":"session"', '"type":"sess'));
  assert.deepEqual(await thread.both(), ALL);
  await assert.rejects(thread.fork({ sourceMessageIndex: 1 }), /the start of its file is damaged/);
});

await test("an answer is forked by its ID, or not at all once another branch is shown", async (t) => {
  const thread = await openThread(t);
  const idOf = async (text: string) => {
    const shown = await thread.driver().getTranscript(thread.ref);
    return shown.flatMap((item) =>
      item.kind === "message" && item.text === text ? [item.sourceMessageId!] : [],
    )[0]!;
  };
  const [first, second] = [await idOf("Answer 1"), await idOf("Answer 2")];
  const file = await thread.file();
  const other = SessionManager.open(file);
  other.branch(first);
  for (const content of ["two, otherwise", "Another 2"]) {
    other.appendMessage({ role: "user", content, timestamp: 1 });
  }
  assert.deepEqual(await thread.shown(), [...FIRST, "two, otherwise", "Another 2"]);
  // The same place now has another answer.
  await assert.rejects(
    thread.fork({ sourceMessageId: second, sourceMessageIndex: 3 }),
    /^Error: Nothing was forked, because this chat has changed/,
  );
  assert.deepEqual(await thread.fork({ sourceMessageId: first }), FIRST);
});
