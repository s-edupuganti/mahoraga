import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { noRoom, pause, setUp, until } from "./fixtures/scripted-thread.mts";

/** A thread whose model works on "Second" until `answer` is released. */
async function working(t: TestContext, extension?: ExtensionFactory) {
  const thread = await setUp(t, extension);
  assert.equal(await thread.send("First"), "sent");
  const answer = pause(t);
  thread.whenAsked(answer.here);
  const second = thread.send("Second");
  await answer.arrived;
  const idle = () => until(() => ["idle", "failed"].includes(thread.snapshot()?.status ?? ""));
  return {
    ...thread,
    second,
    answer,
    idle,
    /** The thread after its turn, and with time for what must not happen. */
    end: async () => {
      answer.release();
      assert.equal(await second, "sent");
      await new Promise((resolve) => setTimeout(resolve, 100));
      await idle();
    },
  };
}

/** A thread whose turn is over, though not for the app, until `settling` is released. */
async function settling(t: TestContext, extension?: ExtensionFactory) {
  const [settling, starting] = [pause(t), pause(t)];
  let hold = false;
  const thread = await setUp(t, (pi) => {
    pi.on("agent_settled", () => (hold ? settling.here() : undefined));
    pi.on("before_agent_start", ({ prompt }) => (prompt === "A" ? starting.here() : undefined));
    return extension?.(pi);
  });
  assert.equal(await thread.send("First"), "sent");
  hold = true;
  const second = thread.send("Second");
  await settling.arrived;
  /** `starting` is the moment before Pi starts a turn with "A". */
  return { ...thread, second, settling, starting };
}

await test("of two messages that are added at once, both are sent", async (t) => {
  const { queue, end, asked } = await working(t);
  await Promise.all([queue("A", { id: "a" }), queue("B", { id: "b" })]);
  await end();
  assert.deepEqual(asked.at(-1), ["First", "Second", "A", "B"]);
});

await test("a message that is removed takes no other one along that was just added", async (t) => {
  const { queue, remove, end, asked } = await working(t);
  await queue("A", { id: "a" });
  assert.deepEqual(await Promise.all([queue("B", { id: "b" }), remove("a")]), [undefined, true]);
  await end();
  assert.deepEqual(asked.at(-1), ["First", "Second", "B"]);
});

await test("a message that comes back is still there when another one is added in that moment", async (t) => {
  const thread = await settling(t);
  const { queue, second, refuseNextMessage } = thread;
  await queue("A", { id: "a" });
  refuseNextMessage();
  thread.starting.release();
  thread.settling.release();
  await until(() => thread.started.includes("A"));
  await queue("B", { id: "b" });
  assert.equal(await second, "sent");
  await until(() => thread.returned.length > 0);
  await queue("C", { id: "c" });
  await until(() => thread.asked.at(-1)?.includes("C") ?? false);
  assert.deepEqual(thread.asked.at(-1), ["First", "Second", "A", "B", "C"]);
});

await test("a message is not sent while a person changes it, and then once, as it is then", async (t) => {
  const { queue, hold, end, idle, asked, waiting } = await working(t);
  await queue("A", { id: "a" });
  await queue("B", { id: "b" });
  assert.equal((await hold("a"))?.text, "A");
  await end();
  // The others go on.
  assert.deepEqual(asked.at(-1), ["First", "Second", "B"]);
  assert.deepEqual(waiting(), ["A"]);
  await queue("A, changed", { id: "a" });
  await until(() => asked.length === 4);
  await idle();
  assert.deepEqual(asked.at(-1), ["First", "Second", "B", "A, changed"]);
  assert.deepEqual(waiting(), []);
});

await test("a message that is not changed after all is sent as it was, in its place", async (t) => {
  const { queue, hold, letGo, end, asked } = await working(t);
  await queue("A", { id: "a" });
  await queue("B", { id: "b" });
  await hold("a");
  assert.equal((await letGo("a"))?.text, "A");
  await end();
  assert.deepEqual(asked.at(-1), ["First", "Second", "A", "B"]);
});

await test("a message cannot be changed or removed any more while it is being sent", async (t) => {
  const thread = await settling(t);
  const { queue, hold, remove, second, starting } = thread;
  await queue("A", { id: "a" });
  thread.settling.release();
  await starting.arrived;
  assert.deepEqual(thread.waiting(), ["A"]);
  assert.equal(await hold("a"), undefined);
  assert.equal(await remove("a"), false);
  starting.release();
  assert.equal(await second, "sent");
  await until(() => thread.said().includes("Answer 3") && thread.waiting().length === 0);
  assert.deepEqual(thread.asked.at(-1), ["First", "Second", "A"]);
  assert.deepEqual(thread.started, ["A"]);
});

await test("a message cannot be changed or removed any more once Pi took it", async (t) => {
  // Before it starts the message, Pi can make a summary, which takes long.
  const taking = pause(t);
  let holdTurn = false;
  const { queue, hold, remove, answer, end, asked, waiting, started } = await working(t, (pi) => {
    pi.on("turn_start", () => (holdTurn ? taking.here() : undefined));
  });
  await queue("A", { id: "a" });
  holdTurn = true;
  answer.release();
  await taking.arrived;
  assert.deepEqual(waiting(), ["A"]);
  assert.equal(await hold("a"), undefined);
  assert.equal(await remove("a"), false);
  await queue("B", { id: "b" });
  taking.release();
  await end();
  assert.deepEqual(asked.at(-1), ["First", "Second", "A", "B"]);
  assert.deepEqual(started, ["A", "B"]);
});

await test("a message that Pi took waits again when the turn fails before it starts", async (t) => {
  const { queue, end, session, idle, asked, errors } = await working(t);
  await queue("A", { id: "a" });
  const { agent } = session();
  agent.prepareNextTurnWithContext = () => {
    agent.prepareNextTurnWithContext = undefined;
    throw new Error("preparing failed");
  };
  await end();
  await until(() => asked.length === 3);
  await idle();
  assert.deepEqual(errors, ["preparing failed"]);
  assert.deepEqual(asked.at(-1), ["First", "Second", "A"]);
});

await test("a command that cannot wait does not touch the messages that do", async (t) => {
  const { queue, end, asked, waiting } = await working(t, (pi) => {
    pi.registerCommand("plan", { handler: async () => undefined });
  });
  await queue("A", { id: "a" });
  await assert.rejects(queue("/plan it", { id: "command" }), /\/plan is a command/);
  await assert.rejects(queue("/plan it", { id: "a" }), /\/plan is a command/);
  await queue("B", { id: "b" });
  assert.deepEqual(waiting(), ["A", "B"]);
  await end();
  assert.deepEqual(asked.at(-1), ["First", "Second", "A", "B"]);
});

await test("a message that Pi sends with other words is shown when it starts, and waits no more", async (t) => {
  const { queue, end, asked, waiting, started } = await working(t, (pi) => {
    pi.on("input", ({ text }) =>
      text === "A" ? { action: "transform", text: "A, as Pi says it" } : undefined,
    );
  });
  await queue("A", { id: "a" });
  await end();
  assert.deepEqual(asked.at(-1), ["First", "Second", "A, as Pi says it"]);
  assert.deepEqual(started, ["A"]);
  assert.deepEqual(waiting(), []);
});

for (const reopens of [false, true])
  await test(`a waiting message that joins a turn and cannot be saved waits again${reopens ? ", also after reopening" : ""}`, async (t) => {
    const { queue, end, refuseNextMessage, idle, send, close, ...thread } = await working(t);
    await queue("A", { id: "a" });
    refuseNextMessage();
    await end();
    await until(() => thread.returned.length > 0);
    assert.deepEqual(thread.waiting(), ["A"]);
    assert.equal(thread.asked.length, 2);
    assert.deepEqual(thread.errors, ["no room for the message"]);
    const before = ["First", "Answer 1", "Second", "Answer 2"];
    assert.deepEqual(thread.said(), before);
    assert.deepEqual(await thread.saved(), before);
    if (reopens) {
      // It is not in the thread then, and is not sent with the next one.
      await close();
      assert.equal(await send("Third"), "sent");
      assert.deepEqual(thread.asked.at(-1), ["First", "Second", "Third"]);
      assert.equal(thread.snapshot()?.queuedMessages?.[0]?.leftOver, "notSent");
      return;
    }
    await queue("A, changed", { id: "a" });
    await until(() => thread.asked.length === 3);
    await idle();
    assert.deepEqual(thread.asked.at(-1), ["First", "Second", "A, changed"]);
    assert.deepEqual(await thread.saved(), thread.said());
  });

await test("what is written after a Stop is sent, also when the turn takes long to end", async (t) => {
  const { queue, stop, answer, second, whenSaved, asked, waiting } = await working(t);
  await queue("A", { id: "a" });
  // The end of the turn reaches the app late.
  whenSaved(() => new Promise((resolve) => setTimeout(resolve, 50)));
  const stopped = stop();
  await queue("B", { id: "b" });
  answer.release();
  await Promise.all([stopped, second]);
  await until(() => asked.length === 3);
  assert.deepEqual(asked.at(-1), ["First", "Second", "B"]);
  // What waited before it still does.
  await until(() => waiting().length === 1);
  assert.deepEqual(waiting(), ["A"]);
});

await test("a Stop leaves the message that a person is changing, and does not send it", async (t) => {
  const { queue, hold, letGo, stop, answer, second, idle, asked, waiting, ...thread } =
    await working(t);
  await queue("A", { id: "a" });
  await queue("B", { id: "b" });
  await hold("a");
  const stopped = stop();
  answer.release();
  await Promise.all([stopped, second]);
  assert.deepEqual(waiting(), ["A", "B"]);
  assert.equal((await letGo("a"))?.text, "A");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(asked.length, 2);
  // Nor does it go along with something else, as they left it as it was.
  const left = () => thread.snapshot()?.queuedMessages?.map(({ leftOver }) => leftOver);
  await until(() => left()?.[0] === "notSent");
  assert.deepEqual(left(), ["notSent", "notSent"]);
  await queue("A, changed", { id: "a" });
  await until(() => asked.length === 3);
  await idle();
  assert.deepEqual(asked.at(-1), ["First", "Second", "A, changed"]);
  assert.deepEqual(waiting(), ["B"]);
});

await test("a waiting message is not sent to another thread that an extension opens instead", async (t) => {
  const thread = await settling(t, (pi) => {
    pi.registerCommand("fresh", {
      handler: async (_args, ctx) => {
        await ctx.newSession();
      },
    });
  });
  const { queue, refuseNextMessage, returned, waiting, errors, started } = thread;
  await queue("A", { id: "a" });
  refuseNextMessage();
  thread.starting.release();
  thread.settling.release();
  await until(() => returned.length > 0);
  const before = errors.length;
  assert.equal(await thread.send("/fresh"), "sent");
  assert.equal((await thread.listed()).length, 2);
  await new Promise((resolve) => setTimeout(resolve, 200));
  // It is there to be sent or removed, as the person likes.
  assert.deepEqual(waiting(), ["A"]);
  assert.deepEqual(started, ["A"]);
  assert.equal(errors.length, before);
});

await test("a message that an extension takes for itself waits no more, nor does it stop the next", async (t) => {
  const thread = await settling(t, (pi) => {
    pi.on("input", ({ text }) => (text === "Taken" ? { action: "handled" } : undefined));
  });
  await thread.queue("Taken", { id: "taken" });
  await thread.queue("B", { id: "b" });
  thread.settling.release();
  assert.equal(await thread.second, "sent");
  const idle = () => thread.snapshot()?.status === "idle" && thread.waiting().length === 0;
  await until(() => thread.asked.length === 3 && idle());
  assert.deepEqual(thread.asked.at(-1), ["First", "Second", "B"]);
  assert.deepEqual(thread.started, ["B"]);
  await thread.queue("Taken", { id: "taken" });
  await until(idle);
});

await test("a Stop works, and tells that what waited was not sent, also while nothing can be saved", async (t) => {
  const { queue, stop, answer, second, whenSaved, snapshot } = await working(t);
  await queue("A", { id: "a" });
  whenSaved(noRoom);
  const stopping = stop();
  answer.release();
  await Promise.all([stopping, second]);
  await until(
    () => snapshot()?.status === "idle" && snapshot()?.queuedMessages?.[0]?.leftOver === "notSent",
  );
  whenSaved(async () => undefined);
});

await test("a waiting message that could not be sent is not lost when a Stop comes in that moment", async (t) => {
  const thread = await settling(t);
  await thread.queue("A", { id: "a" });
  thread.settling.release();
  await thread.starting.arrived;
  thread.refuseNextMessage();
  const stopping = thread.stop();
  thread.starting.release();
  await stopping;
  await until(() => thread.returned.length > 0 && thread.waiting().length > 0);
  assert.deepEqual(thread.waiting(), ["A"]);
  assert.equal(thread.asked.length, 2);
  assert.deepEqual(thread.said(), ["First", "Answer 1", "Second", "Answer 2"]);
  // The person stopped it, so it does not go along with what they send next either.
  assert.equal(await thread.send("Third"), "sent");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(thread.asked.at(-1), ["First", "Second", "Third"]);
  assert.equal(thread.snapshot()?.queuedMessages?.[0]?.leftOver, "notSent");
});
