import assert from "node:assert/strict";
import { chmod, readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { noRoom, pause, setUp, until } from "./fixtures/scripted-thread.mts";

await test("a message whose answer cannot be saved is sent, and is not sent again", async (t) => {
  const { asked, send, file, whenAsked, said, snapshot } = await setUp(t);
  assert.equal(await send("First"), "sent");
  const path = await file();
  whenAsked(() => chmod(path, 0o444));
  assert.equal(await send("Second"), "sent, with an error");
  assert.equal(snapshot()?.status, "failed");
  assert.deepEqual(asked, [["First"], ["First", "Second"]]);
  assert.deepEqual(said().slice(0, 4), ["First", "Answer 1", "Second", "Answer 2"]);
  whenAsked(() => chmod(path, 0o644));
  await chmod(path, 0o644);
  assert.equal(await send("Third"), "sent");
  assert.deepEqual(asked.at(-1), ["First", "Second", "Third"]);
});

await test("a message that cannot be saved is not sent, and Pi forgets it", async (t) => {
  const { asked, send, file, said, saved } = await setUp(t);
  assert.equal(await send("First"), "sent");
  const path = await file();
  await chmod(path, 0o444);
  assert.equal(await send("Second"), "not sent");
  assert.equal(await send("Second"), "not sent");
  assert.equal(asked.length, 1);
  assert.deepEqual(said(), ["First", "Answer 1"]);
  await chmod(path, 0o644);
  assert.equal(await send("Second"), "sent");
  assert.deepEqual(asked.at(-1), ["First", "Second"]);
  assert.deepEqual(said(), ["First", "Answer 1", "Second", "Answer 2"]);
  assert.deepEqual(await saved(), said());
});

await test("a message is not sent if only it cannot be saved, though Pi reports no error", async (t) => {
  const { asked, send, refuseNextMessage, said, saved } = await setUp(t);
  assert.equal(await send("First"), "sent");
  refuseNextMessage();
  assert.equal(await send("Second"), "not sent");
  assert.equal(asked.length, 1);
  assert.deepEqual(said(), ["First", "Answer 1"]);
  assert.deepEqual(await saved(), said());
  assert.equal(await send("Second"), "sent");
  assert.deepEqual(asked.at(-1), ["First", "Second"]);
  assert.deepEqual(await saved(), said());
});

await test("a saved message stays in the thread when Pi fails before it asks the model", async (t) => {
  const { asked, send, session, file, said } = await setUp(t);
  assert.equal(await send("First"), "sent");
  const { agent } = session();
  const { prepareRequest } = agent;
  agent.prepareRequest = async () => {
    agent.prepareRequest = prepareRequest;
    throw new Error("preparing failed");
  };
  assert.equal(await send("Second"), "sent");
  assert.equal(asked.length, 1);
  assert.match(await readFile(await file(), "utf8"), /"Second"/);
  assert.deepEqual(said().slice(0, 3), ["First", "Answer 1", "Second"]);
});

await test("a message counts as sent once the model was asked, also when its thread cannot be read", async (t) => {
  const { asked, send, file, whenAsked, said } = await setUp(t);
  assert.equal(await send("First"), "sent");
  const path = await file();
  whenAsked(() => chmod(path, 0o000));
  assert.equal(await send("Second"), "sent, with an error");
  assert.equal(asked.length, 2);
  assert.deepEqual(said().slice(0, 3), ["First", "Answer 1", "Second"]);
  await chmod(path, 0o644);
});

await test("a message that never reaches Pi is not sent, and leaves the thread alone", async (t) => {
  const { asked, send, session, said } = await setUp(t);
  assert.equal(await send("First"), "sent");
  const before = said();
  const original = session().prompt.bind(session());
  session().prompt = async () => {
    session().prompt = original;
    throw new Error("no key");
  };
  assert.equal(await send("Second"), "not sent");
  assert.deepEqual(said(), before);
  assert.equal(await send("Second"), "sent");
  assert.deepEqual(asked.at(-1), ["First", "Second"]);
});

await test("of two messages with the same words at once, one is sent and the other is not", async (t) => {
  const { asked, send, whenAsked, said, saved } = await setUp(t);
  assert.equal(await send("First"), "sent");
  const answer = pause(t);
  whenAsked(answer.here);
  const second = send("Second");
  assert.equal(await send("Second"), "not sent");
  answer.release();
  assert.equal(await second, "sent");
  assert.deepEqual(asked, [["First"], ["First", "Second"]]);
  assert.deepEqual(said(), ["First", "Answer 1", "Second", "Answer 2"]);
  assert.deepEqual(await saved(), said());
  assert.equal(await send("Second"), "sent");
  assert.deepEqual(asked.at(-1), ["First", "Second", "Second"]);
});

await test("a message is not sent when a turn that something else started comes first", async (t) => {
  let interrupt = false;
  const { asked, send, session, whenAsked, snapshot } = await setUp(t, (pi) => {
    pi.on("input", async () => {
      if (!interrupt) return;
      interrupt = false;
      const before = asked.length;
      pi.sendMessage(
        { customType: "note", content: "Note", display: false },
        { triggerTurn: true },
      );
      await until(() => asked.length > before);
    });
  });
  assert.equal(await send("First"), "sent");
  const answer = pause(t);
  whenAsked(answer.here);
  interrupt = true;
  assert.equal(await send("Second"), "not sent");
  // The other turn goes on, and the thread shows it.
  assert.equal(snapshot()?.status, "running");
  assert.ok(snapshot()?.runningRunId);
  answer.release();
  await session().waitForIdle();
  assert.deepEqual(asked, [["First"], ["First", "Note"]]);
  assert.equal(await send("Second"), "sent");
  assert.deepEqual(asked.at(-1), ["First", "Note", "Second"]);
});

await test("a message sent while the last turn ends waits for it, and leaves out one that was not sent", async (t) => {
  const settling = pause(t);
  let hold = false;
  const { asked, send, refuseNextMessage, said, saved } = await setUp(t, (pi) => {
    pi.on("agent_settled", () => (hold ? settling.here() : undefined));
  });
  assert.equal(await send("First"), "sent");
  hold = true;
  refuseNextMessage();
  const second = send("Second");
  await settling.arrived;
  const third = send("Third");
  await new Promise((resolve) => setTimeout(resolve, 50));
  settling.release();
  assert.deepEqual(await Promise.all([second, third]), ["not sent", "sent"]);
  assert.deepEqual(asked, [["First"], ["First", "Third"]]);
  assert.deepEqual(said(), ["First", "Answer 1", "Third", "Answer 2"]);
  assert.deepEqual(await saved(), said());
});

await test("a waiting message does not take one along that was not sent", async (t) => {
  const leaving = pause(t);
  const { asked, send, queue, refuseNextMessage, said, saved } = await setUp(t, (pi) => {
    pi.on("session_before_tree", () => leaving.here());
  });
  assert.equal(await send("First"), "sent");
  refuseNextMessage();
  const second = send("Second");
  await leaving.arrived;
  await queue("Third");
  await new Promise((resolve) => setTimeout(resolve, 50));
  leaving.release();
  assert.equal(await second, "not sent");
  await until(() => said().includes("Answer 2"));
  assert.deepEqual(asked, [["First"], ["First", "Third"]]);
  assert.deepEqual(said(), ["First", "Answer 1", "Third", "Answer 2"]);
  assert.deepEqual(await saved(), said());
});

for (const [what, refuse] of [
  ["cancels leaving it", undefined],
  ["aborts leaving it", async () => ({ cancelled: true, aborted: true })],
  [
    "cannot leave it",
    async () => {
      throw new Error("leaving failed");
    },
  ],
] as const)
  for (const reopens of [false, true])
    await test(`a message that was not sent is gone also when Pi ${what}${reopens ? ", and after reopening" : ""}`, async (t) => {
      const { asked, send, session, refuseNextMessage, said, saved, close } = await setUp(
        t,
        (pi) => {
          if (!refuse) pi.on("session_before_tree", () => ({ cancel: true }));
        },
      );
      assert.equal(await send("First"), "sent");
      if (refuse) session().navigateTree = refuse;
      refuseNextMessage();
      assert.equal(await send("Second"), "not sent");
      assert.deepEqual(said(), ["First", "Answer 1"]);
      assert.deepEqual(await saved(), said());
      if (reopens) await close();
      assert.equal(await send("Second"), "sent");
      assert.deepEqual(asked, [["First"], ["First", "Second"]]);
      assert.deepEqual(said(), ["First", "Answer 1", "Second", "Answer 2"]);
      assert.deepEqual(await saved(), said());
    });

await test("a message that was not sent is gone also when Pi noted nothing after it", async (t) => {
  const { asked, send, session, refuseNextMessage, said, saved } = await setUp(t);
  assert.equal(await send("First"), "sent");
  refuseNextMessage();
  const manager = session().sessionManager;
  const append = manager.appendMessage.bind(manager);
  manager.appendMessage = (message) => {
    if (message.role !== "assistant") return append(message);
    manager.appendMessage = append;
    // The message is the last entry, where Pi has nothing to leave.
    assert.equal(manager.getBranch().at(-1)?.type, "message");
    assert.equal(said().at(-1), "Second");
    throw new Error("no room for the note");
  };
  assert.equal(await send("Second"), "not sent");
  assert.deepEqual(said(), ["First", "Answer 1"]);
  assert.equal(await send("Second"), "sent");
  assert.deepEqual(asked, [["First"], ["First", "Second"]]);
  assert.deepEqual(await saved(), said());
});

await test("a turn that Pi starts at once is followed like any other", async (t) => {
  const { asked, send, session } = await setUp(t);
  assert.equal(await send("First"), "sent");
  const prompt = session().prompt.bind(session());
  session().prompt = (text, options) => {
    options?.preflightResult?.("started");
    return prompt(text, options);
  };
  assert.equal(await send("Second"), "sent");
  assert.deepEqual(asked.at(-1), ["First", "Second"]);
});

await test("a message that was not sent is not left in a summary that is being made", async (t) => {
  const [settling, summing] = [pause(t), pause(t)];
  let hold = false;
  const { asked, send, compact, refuseNextMessage, said, saved } = await setUp(t, (pi) => {
    pi.on("agent_settled", () => (hold ? settling.here() : undefined));
    pi.on("session_before_compact", async ({ preparation }) => {
      await summing.here();
      const { firstKeptEntryId, tokensBefore } = preparation;
      return { compaction: { summary: "Second", firstKeptEntryId, tokensBefore } };
    });
  });
  assert.equal(await send("First"), "sent");
  hold = true;
  refuseNextMessage();
  const second = send("Second");
  await settling.arrived;
  const compacted = compact();
  await summing.arrived;
  settling.release();
  await new Promise((resolve) => setTimeout(resolve, 50));
  summing.release();
  await compacted;
  assert.equal(await second, "not sent");
  assert.deepEqual(said(), ["First", "Answer 1"]);
  assert.equal(await send("Second"), "sent");
  assert.deepEqual(asked, [["First"], ["First", "Second"]]);
  assert.deepEqual(await saved(), said());
});

await test("a waiting message that could not be saved waits again, and is sent once", async (t) => {
  const settling = pause(t);
  let hold = false;
  const { asked, send, queue, waiting, returned, refuseNextMessage, said, saved } = await setUp(
    t,
    (pi) => {
      pi.on("agent_settled", () => (hold ? settling.here() : undefined));
    },
  );
  assert.equal(await send("First"), "sent");
  hold = true;
  const second = send("Second");
  await settling.arrived;
  await queue("Third");
  refuseNextMessage();
  settling.release();
  assert.equal(await second, "sent");
  await until(() => returned.length > 0 && waiting().length > 0);
  assert.deepEqual(waiting(), ["Third"]);
  assert.equal(asked.length, 2);
  assert.deepEqual(said(), ["First", "Answer 1", "Second", "Answer 2"]);
  await queue("Third");
  await until(() => said().includes("Answer 3"));
  assert.deepEqual(asked.at(-1), ["First", "Second", "Third"]);
  await until(() => waiting().length === 0);
  assert.deepEqual(await saved(), said());
});

await test("a waiting message waits again when its thread cannot be saved, and the next change sends it once", async (t) => {
  const settling = pause(t);
  let hold = false;
  const thread = await setUp(t, (pi) => {
    pi.on("agent_settled", () => (hold ? settling.here() : undefined));
  });
  const { asked, send, queue, waiting, returned, snapshot, errors, whenSaved, said, saved } =
    thread;
  assert.equal(await send("First"), "sent");
  hold = true;
  const second = send("Second");
  await settling.arrived;
  whenSaved(noRoom);
  await queue("Third");
  settling.release();
  assert.equal(await second, "sent");
  await until(() => returned.length > 0 && waiting().length > 0);
  assert.deepEqual(errors, ["no room for the thread's state"]);
  assert.deepEqual(waiting(), ["Third"]);
  assert.equal(snapshot()?.status, "failed");
  assert.equal(snapshot()?.runningRunId, undefined);
  assert.deepEqual(await thread.listed(), ["failed"]);
  assert.equal(asked.length, 2);

  whenSaved(async () => undefined);
  await queue("Third, changed");
  await until(() => said().includes("Answer 3") && snapshot()?.status === "idle");
  assert.deepEqual(asked.slice(2), [["First", "Second", "Third, changed"]]);
  assert.deepEqual(waiting(), []);
  assert.deepEqual(await saved(), said());
});

/** Pi with a message whose start waits until its thread is saved, which then fails. */
async function setUpFailingStart(t: TestContext) {
  let pi!: ExtensionAPI;
  const thread = await setUp(t, (api) => {
    pi = api;
  });
  assert.equal(await thread.send("First"), "sent");
  await until(() => thread.snapshot()?.status === "idle");
  const saving = pause(t);
  thread.whenSaved(async () => {
    thread.whenSaved(async () => undefined);
    await saving.here();
    await noRoom();
  });
  const second = thread.send("Second");
  await saving.arrived;
  return {
    ...thread,
    second,
    fail: saving.release,
    /** Another turn, which no person started. */
    note: () =>
      pi.sendMessage(
        { customType: "note", content: "Note", display: false },
        { triggerTurn: true },
      ),
  };
}

await test("a message that could not start leaves a turn alone that something else started since", async (t) => {
  const { asked, send, second, fail, note, whenAsked, snapshot, session } =
    await setUpFailingStart(t);
  const answer = pause(t);
  whenAsked(answer.here);
  note();
  await answer.arrived;
  await until(() => snapshot()?.status === "running");
  const run = snapshot()?.runningRunId;
  fail();
  assert.equal(await second, "not sent");
  assert.equal(snapshot()?.status, "running");
  assert.equal(snapshot()?.runningRunId, run);
  answer.release();
  await session().waitForIdle();
  await until(() => snapshot()?.status === "idle");
  assert.equal(await send("Second"), "sent");
  assert.deepEqual(asked, [["First"], ["First", "Note"], ["First", "Note", "Second"]]);
});

await test("a Stop for a message that could not start does not stop a later turn", async (t) => {
  const { second, fail, note, stop, said, snapshot } = await setUpFailingStart(t);
  await stop();
  fail();
  assert.equal(await second, "not sent");
  note();
  await until(() => said().includes("Answer 2") && snapshot()?.status === "idle");
});

await test("a thread is told as idle after its turn, also while its state cannot be saved", async (t) => {
  const { send, whenAsked, whenSaved, snapshot, listed, said } = await setUp(t);
  whenAsked(async () => whenSaved(noRoom));
  assert.equal(await send("First"), "sent");
  await until(() => snapshot()?.status === "idle");
  assert.deepEqual(await listed(), ["idle"]);
  assert.deepEqual(said(), ["First", "Answer 1"]);
  whenSaved(async () => undefined);
});

await test("a waiting message that should go first waits like any other when it could not be sent", async (t) => {
  const settling = pause(t);
  let hold = false;
  const { send, queue, returned, refuseNextMessage } = await setUp(t, (pi) => {
    pi.on("agent_settled", () => (hold ? settling.here() : undefined));
  });
  assert.equal(await send("First"), "sent");
  hold = true;
  const second = send("Second");
  await settling.arrived;
  await queue("Third", { mode: "steer" });
  refuseNextMessage();
  settling.release();
  assert.equal(await second, "sent");
  await until(() => returned.length > 0);
  // No turn is running that it could steer.
  assert.equal(returned[0]?.mode, "followUp");
});

await test("no message reaches Pi after the app began to quit, also not one that is on its way", async (t) => {
  const starting = pause(t);
  let hold = false;
  const { send, stopSending, asked, said, saved } = await setUp(t, (pi) => {
    pi.on("before_agent_start", () => (hold ? starting.here() : undefined));
  });
  assert.equal(await send("First"), "sent");
  hold = true;
  const second = send("Second");
  await starting.arrived;
  assert.equal(stopSending(), 0);
  starting.release();
  assert.equal(await second, "not sent");
  assert.equal(await send("Third"), "not sent");
  assert.equal(asked.length, 1);
  assert.deepEqual(said(), ["First", "Answer 1"]);
  assert.deepEqual(await saved(), said());
});

await test("a message that Pi has when the app begins to quit is known to be there", async (t) => {
  const { send, stopSending, whenAsked } = await setUp(t);
  const answer = pause(t);
  whenAsked(answer.here);
  const first = send("First");
  await answer.arrived;
  assert.equal(stopSending(), 1);
  answer.release();
  assert.equal(await first, "sent");
});
