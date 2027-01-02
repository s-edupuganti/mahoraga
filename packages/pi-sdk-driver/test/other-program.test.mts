import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { HostUiRequest, SessionDriverEvent } from "@pi-gui/session-driver";
import { pause, setUp, until } from "./fixtures/scripted-thread.mts";

/**
 * Another program, such as Pi in a terminal, goes on with a thread that is open here. The next
 * message goes on from there, and the model knows all of it. Where that is not safe, the person is
 * told before anything is sent.
 */

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : (content as readonly { readonly text?: string }[]).map(({ text }) => text ?? "").join("");

const answerOf = (text: string, stopReason: "stop" | "toolUse" | "error" = "stop") => ({
  role: "assistant" as const,
  content: [{ type: "text" as const, text }],
  api: "openai-completions" as const,
  provider: "elsewhere",
  model: "other",
  usage: {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason,
  ...(stopReason === "error" ? { errorMessage: "401: refused" } : {}),
  timestamp: Date.now(),
});

/** A thread with one answered message, and another program that has its file open too. */
async function openThread(t: TestContext, extension?: Parameters<typeof setUp>[1]) {
  const thread = await setUp(t, extension);
  assert.equal(await thread.send("one"), "sent");
  const { ref } = thread;
  const file = await thread.file();
  const heard: SessionDriverEvent[] = [];
  thread.hear((event) => void heard.push(event));
  const shown = async () => {
    const { items, markSeen } = await thread.driver().transcriptForDisplay(ref);
    markSeen();
    return items.flatMap((item) => (item.kind === "message" ? [item.text] : []));
  };
  return {
    ...thread,
    heard,
    shown,
    another: () => {
      const manager = SessionManager.open(file);
      const ask = (content: string) =>
        manager.appendMessage({ role: "user", content, timestamp: Date.now() });
      const answer = (text: string, stopReason?: "toolUse" | "error") =>
        manager.appendMessage(answerOf(text, stopReason));
      return {
        manager,
        ask,
        answer,
        says: (question: string, text: string) => {
          ask(question);
          answer(text);
        },
      };
    },
    /** Sends, and answers with the words of a failure. */
    sending: (text: string) =>
      thread
        .driver()
        .sendUserMessage(ref, { text })
        .then(
          () => "sent",
          (error: unknown) => (error as Error).message,
        ),
    /** What is shown, after checking that the model knows exactly that. */
    both: async () => {
      const now = await shown();
      const known = thread
        .session()
        .agent.state.messages.flatMap((message) =>
          message.role === "user" || message.role === "assistant" ? [textOf(message.content)] : [],
        );
      assert.deepEqual(now, known);
      return now;
    },
    /** Every message in the file, on whatever branch, each as often as it is there. */
    inFile: () =>
      SessionManager.open(file)
        .getEntries()
        .flatMap((entry) =>
          entry.type === "message" &&
          (entry.message.role === "user" || entry.message.role === "assistant")
            ? [textOf(entry.message.content)]
            : [],
        ),
    path: file,
  };
}

const HERE = ["one", "Answer 1"];
const NO_ANSWER = /Another program went on with this chat and has no answer yet/;
const ELSEWHERE = /Another program went on with this chat from an earlier place/;
const WRITING = /Another program is just writing to this chat/;
const BUSY = /something in it is still running or waiting for an answer here/;

await test("the next message goes on from what another program added, and its model knows it", async (t) => {
  const thread = await openThread(t);
  thread.another().says("two", "Answer there");
  // No window has to have shown it.
  assert.equal(await thread.sending("three"), "sent");
  assert.deepEqual(thread.asked.at(-1), ["one", "two", "three"]);
  const now = [...HERE, "two", "Answer there", "three", "Answer 2"];
  assert.deepEqual(await thread.both(), now);
  assert.deepEqual(thread.inFile(), now, "each is there once");
  // And once more, in both directions.
  thread.another().says("four", "Answer there again");
  assert.equal(await thread.sending("five"), "sent");
  assert.deepEqual(thread.asked.at(-1), ["one", "two", "three", "four", "five"]);
  await thread.restart();
  assert.deepEqual(await thread.both(), [...now, "four", "Answer there again", "five", "Answer 3"]);
});

await test("whoever shows the thread has all of it before the model is asked", async (t) => {
  const thread = await openThread(t);
  thread.another().says("two", "Answer there");
  const replaced = () =>
    thread.heard.flatMap((event) =>
      event.type === "transcriptReplaced"
        ? [event.transcript.flatMap((item) => (item.kind === "message" ? [item.text] : []))]
        : [],
    );
  let whenAsked: readonly string[][] = [];
  thread.whenAsked(async () => void (whenAsked = replaced()));
  await thread.sending("three");
  assert.deepEqual(whenAsked, [[...HERE, "two", "Answer there"]]);
  assert.deepEqual(replaced(), whenAsked, "and no more than once");
});

await test("nothing is opened again while only this app goes on with the thread", async (t) => {
  let starts = 0;
  const thread = await openThread(t, (pi) => void pi.on("session_start", () => void (starts += 1)));
  await thread.send("two");
  await thread.rename("Another name");
  await thread.compact();
  await thread.send("three");
  assert.equal(starts, 1);
  assert.ok(!thread.heard.some(({ type }) => type === "transcriptReplaced"));
});

await test("a message without an answer is told first, and a second try goes on", async (t) => {
  const thread = await openThread(t);
  const other = thread.another();
  other.ask("two");
  assert.match(await thread.sending("three"), NO_ANSWER);
  assert.equal(thread.asked.length, 1);
  assert.deepEqual(thread.inFile(), [...HERE, "two"], "nothing was sent");
  assert.deepEqual(await thread.both(), [...HERE, "two"]);
  // It is still at work, in a step of its own, so that is told too.
  other.answer("Looking", "toolUse");
  assert.match(await thread.sending("three"), NO_ANSWER);
  assert.equal(await thread.sending("three"), "sent");
  assert.deepEqual(thread.asked.at(-1), ["one", "two", "three"]);
});

await test("while the other program tries again after a failure, that is told first", async (t) => {
  const { another, sending, both, asked } = await openThread(t);
  const { manager, ask, answer } = another();
  ask("two");
  // Pi leaves the failed reply behind, and then waits before it asks again.
  manager.appendContextEdit(answer("", "error"), null);
  assert.match(await sending("three"), /has no answer yet, so nothing was sent/);
  assert.equal(asked.length, 1);
  answer("Answer to two");
  assert.equal(await sending("three"), "sent");
  assert.deepEqual(asked.at(-1), ["one", "two", "three"]);
  assert.deepEqual((await both()).slice(-3), ["Answer to two", "three", "Answer 2"]);
});

await test("a message that failed here is not sent again once the other program went on", async (t) => {
  const { another, driver, ref, sending, shown, said, asked, whenAsked, heard } =
    await openThread(t);
  whenAsked(async () => {
    throw new Error("401: refused");
  });
  assert.equal(await sending("two"), "sent");
  whenAsked(async () => undefined);
  const failure = (await driver().getTranscript(ref)).at(-1)!.id;
  assert.equal(await driver().canSendAgain(ref, failure), true);
  another().says("three", "Answer to three");
  heard.length = 0;
  assert.equal(await driver().canSendAgain(ref, failure), false);
  // The window has the thread as it is now, and can tell why.
  assert.ok(heard.some(({ type }) => type === "transcriptReplaced"));
  await assert.rejects(driver().sendUserMessage(ref, { text: "two", again: failure }));
  assert.equal(asked.length, 2);
  assert.deepEqual(await shown(), ["one", "Answer 1", "two", "three", "Answer to three"]);
  // The reply that failed has no words.
  assert.deepEqual(said(), ["one", "Answer 1", "two", "", "three", "Answer to three"]);
});

await test("a message that failed in the other program can be sent again here, once", async (t) => {
  const { another, driver, ref, both, asked } = await openThread(t);
  const { ask, answer } = another();
  ask("two");
  answer("", "error");
  const failure = (await driver().getTranscript(ref)).at(-1)!;
  assert.equal(failure.kind, "failure");
  assert.equal(await driver().canSendAgain(ref, failure.id), true);
  await driver().sendUserMessage(ref, { text: "two", again: failure.id });
  assert.deepEqual(asked.at(-1), ["one", "two"]);
  assert.deepEqual(await both(), ["one", "Answer 1", "two", "Answer 2"]);
});

await test("once the other program has its answer, nothing is told", async (t) => {
  const thread = await openThread(t);
  const other = thread.another();
  other.ask("two");
  assert.match(await thread.sending("three"), NO_ANSWER);
  other.answer("Answer there");
  assert.equal(await thread.sending("three"), "sent");
  assert.deepEqual(await thread.both(), [...HERE, "two", "Answer there", "three", "Answer 2"]);
});

await test("another branch is told first, unless it was shown already", async (t) => {
  for (const isShown of [false, true]) {
    const thread = await openThread(t);
    // A window read it then, which says nothing about what came later.
    assert.deepEqual(await thread.shown(), HERE);
    await thread.send("two");
    const other = thread.another();
    other.manager.branch(
      other.manager
        .getBranch()
        .find((entry) => entry.type === "message" && entry.message.role === "assistant")!.id,
    );
    other.says("two, otherwise", "Answer there");
    const there = [...HERE, "two, otherwise", "Answer there"];
    // Reading history for a fork title or discarding a slow read does not show that branch.
    await thread.driver().getTranscript(thread.ref);
    if (isShown) assert.deepEqual(await thread.shown(), there);
    else assert.match(await thread.sending("three"), ELSEWHERE);
    assert.equal(thread.asked.length, 2);
    assert.equal(await thread.sending("three"), "sent");
    assert.deepEqual(thread.asked.at(-1), ["one", "two, otherwise", "three"]);
    assert.deepEqual(await thread.both(), [...there, "three", "Answer 3"]);
    // The branch of this app can still be reached.
    const { nodes } = await thread.driver().getSessionTree(thread.ref);
    await thread
      .driver()
      .navigateSessionTree(thread.ref, nodes.find(({ preview }) => preview === "Answer 2")!.id);
    assert.deepEqual(await thread.both(), [...HERE, "two", "Answer 2"]);
  }
});

await test("a compaction by the other program counts here", async (t) => {
  const thread = await openThread(t);
  const { manager } = thread.another();
  manager.appendCompaction("All of it in short", manager.getLeafId()!, 10);
  assert.equal(await thread.sending("two"), "sent");
  assert.deepEqual(thread.asked.at(-1)?.slice(-1), ["two"]);
  assert.ok(!thread.asked.at(-1)!.includes("one"), "the model gets the summary in its place");
  assert.ok(
    thread.session().agent.state.messages.some((message) => message.role === "compactionSummary"),
  );
});

await test("half a line is left alone, and a second try goes on behind it", async (t) => {
  const thread = await openThread(t);
  appendFileSync(thread.path, '{"type":"message","id":"half","par');
  const before = readFileSync(thread.path, "utf8");
  assert.match(await thread.sending("two"), WRITING);
  await assert.rejects(
    (async () => {
      appendFileSync(thread.path, "entId");
      await thread.rename("Another name");
    })(),
    WRITING,
    "it grew, so it is being written",
  );
  assert.equal(readFileSync(thread.path, "utf8"), `${before}entId`);
  assert.equal(await thread.sending("two"), "sent");
  assert.deepEqual(thread.asked.at(-1), ["one", "two"]);
  await thread.restart();
  assert.deepEqual((await thread.shown()).slice(-2), ["two", "Answer 2"]);
});

await test("a line that was completed since is part of the thread", async (t) => {
  const thread = await openThread(t);
  const { says } = thread.another();
  const before = readFileSync(thread.path, "utf8");
  says("two", "Answer there");
  const added = readFileSync(thread.path, "utf8").slice(before.length);
  writeFileSync(thread.path, before + added.slice(0, -30));
  assert.match(await thread.sending("three"), WRITING);
  appendFileSync(thread.path, added.slice(-30));
  assert.equal(await thread.sending("three"), "sent");
  assert.deepEqual(await thread.both(), [...HERE, "two", "Answer there", "three", "Answer 2"]);
});

await test("what was added while a reply ran here is told, and is in the history", async (t) => {
  const thread = await openThread(t);
  const answering = pause(t);
  thread.whenAsked(answering.here);
  const running = thread.send("two");
  await answering.arrived;
  thread.another().says("from there", "Answer there");
  answering.release();
  assert.equal(await running, "sent");
  const here = [...HERE, "two", "Answer 2"];
  assert.deepEqual(await thread.both(), here);
  const { nodes } = await thread.driver().getSessionTree(thread.ref);
  assert.ok(nodes.some(({ preview }) => preview === "Answer there"));
  assert.equal(await thread.sending("three"), "sent");
  assert.deepEqual(thread.asked.at(-1), ["one", "two", "three"]);
  assert.equal(thread.notices.filter((each) => /on a branch of its own/.test(each)).length, 1);
  await thread.send("four");
  assert.equal(thread.notices.filter((each) => /on a branch of its own/.test(each)).length, 1);
});

await test("waiting messages go on from what was added, each once", async (t) => {
  const thread = await openThread(t);
  await thread.queue("A", { id: "a" }).catch(() => undefined);
  await until(() => thread.said().includes("Answer 2"));
  const answering = pause(t);
  thread.whenAsked(answering.here);
  const running = thread.send("two");
  await answering.arrived;
  await thread.queue("B", { id: "b" });
  await thread.hold("b");
  answering.release();
  await running;
  thread.another().says("from there", "Answer there");
  await thread.letGo("b");
  await until(() => thread.said().includes("Answer 4"));
  assert.deepEqual(thread.asked.at(-1), ["one", "A", "two", "from there", "B"]);
  assert.deepEqual(
    thread.inFile().filter((text) => text === "B"),
    ["B"],
  );
  await until(() => thread.waiting().length === 0);
});

await test("a waiting message goes on waiting while the other program has no answer", async (t) => {
  const thread = await openThread(t);
  const answering = pause(t);
  thread.whenAsked(answering.here);
  const running = thread.send("two");
  await answering.arrived;
  await thread.queue("A", { id: "a" });
  await thread.hold("a");
  answering.release();
  await running;
  const other = thread.another();
  other.ask("from there");
  await thread.letGo("a");
  await until(() => thread.notices.some((each) => NO_ANSWER.test(each)));
  assert.deepEqual(thread.waiting(), ["A"]);
  assert.equal(thread.asked.length, 2);
  other.answer("Answer there");
  // It is sent after what the person sends next.
  assert.equal(await thread.sending("three"), "sent");
  await until(() => thread.waiting().length === 0 && thread.snapshot()?.status === "idle");
  assert.deepEqual(thread.asked.at(-1), ["one", "two", "from there", "three", "A"]);
});

await test("an open question of an extension is not thrown away", async (t) => {
  let ask: () => void = () => undefined;
  const answers: unknown[] = [];
  const thread = await openThread(t, (pi) => {
    pi.on("session_start", (_event, { ui }) => {
      ask = () => {
        ui.confirm("Really?", "").then(
          (answer) => answers.push(answer),
          () => undefined,
        );
      };
    });
  });
  const question = new Promise<HostUiRequest>((resolve) =>
    thread.hear((event) => {
      if (event.type === "hostUiRequest" && event.request.kind === "confirm")
        resolve(event.request);
    }),
  );
  ask();
  const { requestId } = await question;
  thread.another().says("two", "Answer there");
  assert.match(await thread.sending("three"), BUSY);
  assert.deepEqual(answers, []);
  await thread.driver().respondToHostUiRequest(thread.ref, { requestId, confirmed: true });
  await until(() => answers.length > 0);
  assert.deepEqual(answers, [true]);
  assert.equal(await thread.sending("three"), "sent");
  assert.deepEqual(thread.asked.at(-1), ["one", "two", "three"]);
});

await test("an extension starts anew, with what it saved as it ended", async (t) => {
  const events: string[] = [];
  const thread = await openThread(t, (pi) => {
    pi.on("session_start", ({ reason }, { sessionManager }) => {
      const saved = sessionManager
        .getBranch()
        .flatMap((entry) =>
          entry.type === "custom" && entry.customType === "count" ? [entry] : [],
        );
      events.push(`start ${reason} ${saved.length}`);
    });
    pi.on("session_shutdown", () => {
      events.push("end");
      pi.appendEntry("count", 1);
    });
  });
  events.length = 0;
  thread.another().says("two", "Answer there");
  assert.equal(await thread.sending("three"), "sent");
  assert.deepEqual(events, ["end", "start resume 1"]);
  assert.deepEqual(await thread.both(), [...HERE, "two", "Answer there", "three", "Answer 2"]);
});

await test("the model and level that were chosen here stay", async (t) => {
  const thread = await openThread(t);
  const choice = { provider: "sent-test", modelId: "second" };
  await thread.driver().setSessionModel(thread.ref, choice);
  const other = thread.another();
  await thread.driver().setSessionThinkingLevel(thread.ref, "high");
  other.manager.appendModelChange("sent-test", "scripted");
  other.manager.appendThinkingLevelChange("low");
  other.says("two", "Answer there");
  await thread.send("three");
  const { model } = thread.session();
  assert.deepEqual({ provider: model?.provider, modelId: model?.id }, choice);
  await until(() => thread.snapshot()?.config?.modelId === "second");
  assert.equal((await stateOf(thread)).level, "high");
  await thread.restart();
  assert.equal(thread.session().model?.id, "second");
  assert.equal(thread.session().thinkingLevel, "high");
});

await test("a new name, model or summary here does not hide what was added", async (t) => {
  for (const change of ["name", "model", "level", "summary"] as const) {
    const thread = await openThread(t);
    thread.another().says("two", "Answer there");
    const { ref, driver } = thread;
    if (change === "name") await thread.rename("Another name");
    if (change === "level") await driver().setSessionThinkingLevel(ref, "off");
    if (change === "summary") await thread.compact();
    if (change === "model")
      await driver().setSessionModel(ref, { provider: "sent-test", modelId: "scripted" });
    if (change === "summary") assert.ok((await thread.shown()).includes("Answer there"));
    else assert.deepEqual(await thread.both(), [...HERE, "two", "Answer there"], change);
  }
});

await test("the history shows what was added, and a switch there works", async (t) => {
  const thread = await openThread(t);
  thread.another().says("two", "Answer there");
  const { nodes, leafId } = await thread.driver().getSessionTree(thread.ref);
  const added = nodes.find(({ preview }) => preview === "Answer there")!;
  assert.equal(leafId, added.id);
  const first = nodes.find(({ preview }) => preview === "Answer 1")!;
  await thread.driver().navigateSessionTree(thread.ref, first.id);
  assert.deepEqual(await thread.both(), HERE);
  await thread.driver().navigateSessionTree(thread.ref, added.id);
  assert.deepEqual(await thread.both(), [...HERE, "two", "Answer there"]);
});

/** Has something happen, once, when the thread is being opened again and was read already. */
function whenOpenedAgain(thread: Awaited<ReturnType<typeof openThread>>, then: () => unknown) {
  const { supervisor } = thread.driver() as unknown as {
    supervisor: { createAgentSessionRuntimeImpl: (options: unknown) => Promise<unknown> };
  };
  const create = supervisor.createAgentSessionRuntimeImpl;
  supervisor.createAgentSessionRuntimeImpl = async (options) => {
    supervisor.createAgentSessionRuntimeImpl = create;
    await then();
    return create(options);
  };
}

await test("what is added while the thread is opened again is not lost either", async (t) => {
  const thread = await openThread(t);
  const other = thread.another();
  other.says("two", "Answer there");
  whenOpenedAgain(thread, () => other.says("more", "Another answer"));
  assert.match(await thread.sending("three"), WRITING);
  assert.equal(thread.asked.length, 1);
  assert.equal(await thread.sending("three"), "sent");
  assert.deepEqual(thread.asked.at(-1), ["one", "two", "more", "three"]);
});

await test("a question that comes while the thread is opened again can be answered", async (t) => {
  let ask: () => void = () => undefined;
  const answers: unknown[] = [];
  const thread = await openThread(t, (pi) => {
    pi.on("session_start", (_event, { ui }) => {
      ask = () => {
        ui.confirm("Really?", "").then(
          (answer) => answers.push(answer),
          () => undefined,
        );
      };
    });
  });
  const question = new Promise<HostUiRequest>((resolve) =>
    thread.hear((event) => {
      if (event.type === "hostUiRequest" && event.request.kind === "confirm")
        resolve(event.request);
    }),
  );
  thread.another().says("two", "Answer there");
  whenOpenedAgain(thread, () => ask());
  assert.match(await thread.sending("three"), BUSY);
  const { requestId } = await question;
  await thread.driver().respondToHostUiRequest(thread.ref, { requestId, confirmed: true });
  await until(() => answers.length > 0);
  assert.deepEqual(answers, [true]);
  assert.equal(await thread.sending("three"), "sent");
  assert.deepEqual(thread.asked.at(-1), ["one", "two", "three"]);
});

await test("when it cannot be opened again, the thread stays as it was and nothing is sent", async (t) => {
  const thread = await openThread(t);
  whenOpenedAgain(thread, () => {
    throw new Error("It cannot be opened.");
  });
  thread.another().says("two", "Answer there");
  assert.equal(await thread.sending("three"), "It cannot be opened.");
  assert.deepEqual(thread.inFile(), [...HERE, "two", "Answer there"]);
  assert.deepEqual(await thread.shown(), [...HERE, "two", "Answer there"]);
  assert.equal(await thread.sending("three"), "sent");
  assert.deepEqual(thread.asked.at(-1), ["one", "two", "three"]);
});

type Thread = Awaited<ReturnType<typeof openThread>>;

/** What a person, or an extension through the app, can change of a thread, and how it is after that. */
const CHANGES: Readonly<
  Record<string, { readonly make: (thread: Thread) => Promise<void>; readonly then: object }>
> = {
  name: { make: (thread) => thread.rename("New name"), then: { name: "New name" } },
  model: {
    make: ({ driver, ref }) =>
      driver().setSessionModel(ref, { provider: "sent-test", modelId: "second" }),
    then: { model: "second" },
  },
  level: {
    make: ({ driver, ref }) => driver().setSessionThinkingLevel(ref, "high"),
    then: { level: "high" },
  },
};

/** The name, model and level as the session, the app and the file have them, which has to be one. */
async function stateOf(thread: Thread) {
  await until(() => thread.snapshot()?.status === "idle");
  const { sessionManager, model, thinkingLevel } = thread.session();
  const file = SessionManager.open(thread.path);
  const snapshot = thread.snapshot();
  const states = [
    { name: sessionManager.getSessionName(), model: model?.id, level: thinkingLevel },
    {
      name: file.getSessionName(),
      model: file.buildSessionContext().model?.modelId,
      level: file.buildSessionContext().thinkingLevel,
    },
    {
      name: thread.snapshot()?.title,
      model: snapshot?.config?.modelId,
      level: snapshot?.config?.thinkingLevel ?? "off",
    },
  ] as const;
  assert.deepEqual(states[1], states[0]);
  assert.deepEqual(states[2], states[0]);
  return states[0];
}

const BEFORE = { name: "Old name", model: "scripted", level: "low" };

/** A thread whose extension waits as it ends, and another program that went on with the thread. */
async function endingThread(t: TestContext, atEnd?: (pi: ExtensionAPI) => Promise<void> | void) {
  const ending = pause(t);
  let isReady = false;
  const thread = await openThread(t, (pi) => {
    pi.on("session_shutdown", async () => {
      if (!isReady) return;
      await atEnd?.(pi);
      await ending.here();
    });
  });
  await thread.rename(BEFORE.name);
  await thread.driver().setSessionThinkingLevel(thread.ref, BEFORE.level);
  isReady = true;
  return { ...thread, ending, goOnElsewhere: () => thread.another().says("two", "Answer there") };
}

const WITH_THREE = [...HERE, "two", "Answer there", "three", "Answer 2"];

for (const [what, { make, then }] of Object.entries(CHANGES)) {
  await test(`a new ${what} stays when it comes while the session before is ending`, async (t) => {
    const thread = await endingThread(t);
    thread.goOnElsewhere();
    const sending = thread.sending("three");
    await thread.ending.arrived;
    // It does not wait for the extension, which can be what asks for it.
    await make(thread);
    thread.ending.release();
    assert.equal(await sending, "sent");
    assert.deepEqual(await stateOf(thread), { ...BEFORE, ...then });
    assert.deepEqual(await thread.both(), WITH_THREE);
    await thread.restart();
    assert.deepEqual(await stateOf(thread), { ...BEFORE, ...then });
  });

  await test(`a new ${what} that comes while the thread is being read waits, and hides nothing`, async (t) => {
    const thread = await endingThread(t);
    thread.goOnElsewhere();
    let changed: Promise<void> | undefined;
    whenOpenedAgain(thread, () => {
      changed = make(thread);
    });
    const sending = thread.sending("three");
    await thread.ending.arrived;
    await changed;
    thread.ending.release();
    assert.equal(await sending, "sent");
    assert.deepEqual(await stateOf(thread), { ...BEFORE, ...then });
    assert.deepEqual(await thread.both(), WITH_THREE);
    assert.deepEqual(thread.notices, []);
  });

  await test(`an extension can wait for a new ${what} of its thread as it ends and as it starts`, async (t) => {
    for (const event of ["session_shutdown", "session_start"] as const) {
      let change: (() => Promise<void>) | undefined;
      const thread = await openThread(t, (pi) => {
        const handler = async () => {
          const now = change;
          change = undefined;
          await now?.();
        };
        if (event === "session_start") pi.on("session_start", handler);
        else pi.on("session_shutdown", handler);
      });
      await thread.rename(BEFORE.name);
      await thread.driver().setSessionThinkingLevel(thread.ref, BEFORE.level);
      thread.another().says("two", "Answer there");
      change = () => make(thread);
      assert.equal(await thread.sending("three"), "sent");
      assert.deepEqual(await stateOf(thread), { ...BEFORE, ...then }, event);
      assert.deepEqual(await thread.both(), WITH_THREE);
    }
  });

  await test(`a new ${what} stays also when it comes during an ordinary reload`, async (t) => {
    const thread = await endingThread(t);
    const reloading = thread.driver().reloadSession(thread.ref);
    await thread.ending.arrived;
    await make(thread);
    thread.ending.release();
    await reloading;
    assert.deepEqual(await stateOf(thread), { ...BEFORE, ...then });
    await thread.restart();
    assert.deepEqual(await stateOf(thread), { ...BEFORE, ...then });
  });
}

await test("what an extension itself changes or says as it ends stays too", async (t) => {
  const thread = await endingThread(t, async (pi) => {
    pi.setSessionName("Name at the end");
    await pi.setModel({ ...thread.session().model!, id: "second" });
    pi.setThinkingLevel("medium");
    pi.sendMessage({ customType: "last-words", content: "Last words", display: true });
  });
  thread.goOnElsewhere();
  thread.ending.release();
  // It opens the thread again, and changes nothing else.
  await thread.driver().canSendAgain(thread.ref, "none");
  const known = thread.session().messages.map((each) => "content" in each && each.content);
  assert.ok(known.includes("Last words"));
  assert.equal(await thread.sending("three"), "sent");
  assert.deepEqual(await stateOf(thread), {
    name: "Name at the end",
    model: "second",
    level: "medium",
  });
  assert.deepEqual(await thread.both(), WITH_THREE);
});

await test("two changes at once wait for the same opening", async (t) => {
  const thread = await endingThread(t);
  thread.goOnElsewhere();
  thread.ending.release();
  await Promise.all([CHANGES.name!.make(thread), CHANGES.model!.make(thread)]);
  await until(() => thread.snapshot()?.title === "New name");
  assert.deepEqual(await stateOf(thread), { ...BEFORE, name: "New name", model: "second" });
  assert.deepEqual(await thread.both(), [...HERE, "two", "Answer there"]);
});

await test("who hears of a thread can wait for a change of it", async (t) => {
  const thread = await endingThread(t);
  let change = true;
  thread.hear(async (event) => {
    if (event.type !== "hostUiRequest" || !change) return;
    change = false;
    thread.goOnElsewhere();
    await thread.rename("New name");
  });
  thread.ending.release();
  await thread.driver().reloadSession(thread.ref);
  await until(() => !change && thread.snapshot()?.title === "New name");
  assert.equal(await thread.sending("three"), "sent");
  assert.deepEqual(await thread.both(), WITH_THREE);
});

await test("a summary and another branch wait until the extensions have started", async (t) => {
  for (const what of ["summary", "branch"] as const) {
    const thread = await endingThread(t);
    const { nodes } = await thread.driver().getSessionTree(thread.ref);
    const first = nodes.find(({ preview }) => preview === "Answer 1")!;
    thread.goOnElsewhere();
    const naming = thread.rename("New name");
    await thread.ending.arrived;
    let isOver = false;
    const changing = (
      what === "summary"
        ? thread.compact()
        : thread.driver().navigateSessionTree(thread.ref, first.id)
    ).then(() => (isOver = true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(isOver, false);
    thread.ending.release();
    await Promise.all([naming, changing]);
    const entries = SessionManager.open(thread.path).getBranch();
    if (what === "summary") assert.ok(entries.some(({ type }) => type === "compaction"));
    else assert.deepEqual(await thread.both(), HERE);
    assert.ok(thread.inFile().includes("Answer there"));
    assert.equal(thread.session().sessionManager.getSessionName(), "New name");
  }
});

await test("a thread that is closed or removed while it is opened again is let go", async (t) => {
  for (const when of ["being read", "ending"] as const) {
    for (const how of ["closed", "removed"] as const) {
      const thread = await endingThread(t);
      const letGo = () =>
        how === "closed" ? thread.close() : thread.driver().removeWorkspace(thread.ref.workspaceId);
      thread.goOnElsewhere();
      if (when === "being read") whenOpenedAgain(thread, letGo);
      const sending = thread.sending("three");
      if (when === "ending") {
        await thread.ending.arrived;
        await letGo();
      }
      thread.ending.release();
      assert.match(await sending, /was closed meanwhile/, `${when}, ${how}`);
      assert.equal(thread.asked.length, 1);
      assert.equal(existsSync(`${thread.path}.lease`), false, `${when}, ${how}`);
      if (how === "removed") continue;
      // It can be opened anew at once, with all that is in it.
      assert.equal(await thread.sending("three"), "sent");
      assert.deepEqual(await thread.both(), WITH_THREE);
    }
  }
});

await test("a thread that is closed and opened anew at once has only the new session", async (t) => {
  const thread = await endingThread(t);
  thread.goOnElsewhere();
  const sending = thread.sending("three");
  await thread.ending.arrived;
  await thread.close();
  await thread.open();
  const opened = thread.session();
  thread.ending.release();
  assert.match(await sending, /was closed meanwhile/);
  assert.equal(thread.session(), opened);
  assert.equal(await thread.sending("four"), "sent");
  assert.deepEqual(await thread.both(), [...HERE, "two", "Answer there", "four", "Answer 2"]);
});

await test("a thread that is closed while its extensions start anew gives its lease back", async (t) => {
  const starting = pause(t);
  const thread = await openThread(t, (pi) => {
    pi.on("session_start", ({ reason }) => (reason === "resume" ? starting.here() : undefined));
  });
  thread.another().says("two", "Answer there");
  const sending = thread.sending("three");
  await starting.arrived;
  await thread.close();
  starting.release();
  assert.match(await sending, /was closed meanwhile/);
  assert.equal(existsSync(`${thread.path}.lease`), false);
  assert.equal(await thread.sending("three"), "sent");
  assert.deepEqual(await thread.both(), WITH_THREE);
});

/** Holds the key of the next model that is chosen back. */
function slowKey(t: TestContext, thread: Awaited<ReturnType<typeof openThread>>) {
  const { modelRuntime } = thread.session();
  const lookingUp = pause(t);
  const getAuth = modelRuntime.getAuth.bind(modelRuntime);
  modelRuntime.getAuth = (async (...args: Parameters<typeof getAuth>) => {
    await lookingUp.here();
    return getAuth(...args);
  }) as typeof getAuth;
  return lookingUp;
}

await test("a model whose key is still being looked up goes to the new session", async (t) => {
  const thread = await endingThread(t);
  const lookingUp = slowKey(t, thread);
  const changing = CHANGES.model!.make(thread);
  await lookingUp.arrived;
  thread.goOnElsewhere();
  thread.ending.release();
  assert.equal(await thread.sending("three"), "sent");
  lookingUp.release();
  await changing;
  assert.deepEqual(await stateOf(thread), { ...BEFORE, model: "second" });
});

const GIVING_UP: Record<
  string,
  (thread: Awaited<ReturnType<typeof openThread>>) => Promise<unknown>
> = {
  closed: (thread) => thread.close(),
  "closed with its project": (thread) => thread.driver().removeWorkspace(thread.ref.workspaceId),
  "given back as the app quits": (thread) => {
    thread.stopSending();
    return thread.driver().releaseSessionLeases();
  },
};

for (const [how, giveUp] of Object.entries(GIVING_UP))
  await test(`a model whose key comes only after the thread was ${how} changes nothing`, async (t) => {
    const thread = await openThread(t);
    const lookingUp = slowKey(t, thread);
    const changing = CHANGES.model!.make(thread);
    await lookingUp.arrived;
    await giveUp(thread);
    const text = readFileSync(thread.path, "utf8");
    lookingUp.release();
    await assert.rejects(changing, /was closed meanwhile/);
    assert.equal(readFileSync(thread.path, "utf8"), text);
    assert.equal(existsSync(`${thread.path}.lease`), false);
  });

await test("a switch to another branch that an extension still looks at is not broken off", async (t) => {
  const looking = pause(t);
  const thread = await openThread(t, (pi) => {
    pi.on("session_before_tree", () => looking.here());
  });
  assert.equal(await thread.sending("two"), "sent");
  const { nodes } = await thread.driver().getSessionTree(thread.ref);
  const first = nodes.find(({ preview }) => preview === "Answer 1")!;
  const switching = thread.driver().navigateSessionTree(thread.ref, first.id);
  await looking.arrived;
  thread.another().says("from there", "Answer there");
  assert.match(await thread.sending("three"), BUSY);
  looking.release();
  await switching;
  assert.deepEqual(await thread.both(), HERE);
  assert.equal(await thread.sending("three"), "sent");
  assert.deepEqual(thread.asked.at(-1), ["one", "three"]);
  assert.deepEqual(await thread.both(), [...HERE, "three", "Answer 3"]);
});

await test("a change during an ordinary reload never waits for it, also when the file has gone on", async (t) => {
  let change: (() => Promise<void>) | undefined;
  const thread = await openThread(t, (pi) => {
    pi.on("session_start", () => change?.());
  });
  thread.another().says("two", "Answer there");
  change = () => thread.rename("New name");
  await thread.driver().reloadSession(thread.ref);
  change = undefined;
  assert.equal(thread.session().sessionManager.getSessionName(), "New name");
  // What was added is on a branch of its own then, and that is told.
  assert.equal(await thread.sending("three"), "sent");
  assert.ok(thread.inFile().includes("Answer there"));
  assert.ok(thread.notices.some((each) => /on a branch of its own/.test(each)));
});

await test("nothing is sent or written any more when the app quits meanwhile", async (t) => {
  const thread = await endingThread(t);
  thread.goOnElsewhere();
  let released: Promise<void> | undefined;
  let text = "";
  whenOpenedAgain(thread, () => {
    thread.stopSending();
    released = thread.driver().releaseSessionLeases();
    text = readFileSync(thread.path, "utf8");
  });
  thread.ending.release();
  assert.notEqual(await thread.sending("three"), "sent");
  await released;
  assert.equal(readFileSync(thread.path, "utf8"), text);
  assert.equal(thread.asked.length, 1);
});

await test("a Stop and a message that waits while the thread is opened again go to the new session", async (t) => {
  const thread = await endingThread(t);
  thread.goOnElsewhere();
  const naming = thread.rename("New name");
  await thread.ending.arrived;
  await thread.queue("A", { id: "a" });
  await thread.hold("a");
  await thread.driver().cancelCurrentRun(thread.ref);
  await thread.queue("B", { id: "b" });
  thread.ending.release();
  await naming;
  await until(() => thread.said().includes("Answer 2") && thread.waiting().length === 1);
  assert.deepEqual(await thread.both(), [...HERE, "two", "Answer there", "B", "Answer 2"]);
  assert.deepEqual(thread.waiting(), ["A"]);
  assert.equal((await stateOf(thread)).name, "New name");
});
