import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fullDisk } from "./fixtures/full-disk.mts";
import { pause, setUp, until } from "./fixtures/scripted-thread.mts";

/** A thread whose model works on "Second" until `answer` is released, while "Third" waits. */
async function working(t: TestContext) {
  const thread = await setUp(t);
  assert.equal(await thread.send("First"), "sent");
  const answer = pause(t);
  thread.whenAsked(answer.here);
  const second = thread.send("Second");
  await answer.arrived;
  await thread.queue("Third");
  return { ...thread, answer, second };
}

/** Whether it is over although what holds the run was not let go. The limit only ends a failed test. */
async function endsWhileHeld(work: Promise<unknown>) {
  const over = new AbortController();
  const limit = setTimeout(10_000, false, { signal: over.signal }).catch(() => false);
  return Promise.race([work.then(() => true), limit]).finally(() => over.abort());
}

await test("quitting ends a run as Stop does, and what waits is kept and not sent", async (t) => {
  const thread = await working(t);
  thread.stopSending();
  const stopped = thread.stopRuns();
  thread.answer.release();
  await stopped;
  assert.equal(await thread.second, "sent");
  // Time for what must not happen.
  await setTimeout(200);
  assert.equal(thread.snapshot()?.status, "idle");
  assert.equal(thread.snapshot()?.lastRunOutcome, "stopped");
  assert.deepEqual(thread.waiting(), ["Third"]);
  assert.deepEqual(thread.errors, []);
  assert.equal(thread.asked.length, 2);
  // Nor does Pi have it, which would send it with whatever it does next.
  assert.equal(thread.session().pendingMessageCount, 0);
});

await test("a change to what waits that was on its way does not give it to Pi while the app quits", async (t) => {
  const thread = await working(t);
  const changed = thread.queue("Fourth", { id: "fourth" });
  thread.stopSending();
  const stopped = thread.stopRuns();
  thread.answer.release();
  await Promise.all([stopped, changed]);
  await setTimeout(200);
  assert.deepEqual(thread.waiting(), ["Third", "Fourth"]);
  assert.equal(thread.session().pendingMessageCount, 0);
  assert.equal(thread.asked.length, 2);
});

await test("the runs are stopped only once their last steps were told", async (t) => {
  const thread = await working(t);
  const telling = pause(t);
  thread.hear(async (event) => {
    if (event.type === "assistantMessageEnded") await telling.here();
  });
  thread.stopSending();
  const stopped = thread.stopRuns().then(() => "stopped");
  thread.answer.release();
  await telling.arrived;
  assert.equal(await Promise.race([stopped, setTimeout(300, "waits")]), "waits");
  telling.release();
  assert.equal(await stopped, "stopped");
  assert.deepEqual(await thread.listed(), ["idle"]);
});

type Moment = "input" | "turn" | "begin";

/**
 * A thread in which "Second" and "From an extension" are held where the test says: in the input step
 * of Pi, while a turn is prepared for it, or as that begins.
 */
async function overlapping(t: TestContext, holds: Readonly<Record<string, Moment>>) {
  const held = { Second: pause(t), "From an extension": pause(t), saving: pause(t) };
  const at = (moment: Moment, text: string) =>
    holds[text] === moment ? held[text as keyof typeof held].here() : undefined;
  let pi!: ExtensionAPI;
  let prepared = "";
  const thread = await setUp(t, (api) => {
    pi = api;
    pi.on("input", async ({ text }) => {
      await at("input", text);
      return { action: "continue" };
    });
    pi.on("before_agent_start", async (event) => {
      if (event.messageType !== "user") return;
      prepared = event.prompt;
      await at("turn", prepared);
    });
    pi.on("agent_start", () => at("begin", prepared));
  });
  assert.equal(await thread.send("First"), "sent");
  await until(() => thread.snapshot()?.status === "idle");
  return {
    ...thread,
    held,
    pi,
    speak: () => pi.sendUserMessage("From an extension"),
    /** As the app sends what stands in the box: it is kept beside its thread. */
    fromBox: () => {
      const sent = thread
        .driver()
        .sendUserMessage(thread.ref, { text: "Second", onKept: () => {} });
      return sent.then(
        () => "sent",
        () => "not sent",
      );
    },
  };
}

/** Quitting must not say that all is saved while this is held. */
async function waits(thread: Awaited<ReturnType<typeof overlapping>>) {
  thread.stopSending();
  const stopped = thread.stopRuns().then(() => "stopped");
  assert.equal(await Promise.race([stopped, setTimeout(300, "waits")]), "waits");
  return { stopped };
}

for (const from of ["box", "queue"] as const)
  await test(`quitting does not wait for a turn that never gets its message from the ${from}`, async (t) => {
    const thread = await overlapping(t, { Second: "turn" });
    const second = from === "box" ? thread.fromBox() : thread.queue("Second");
    await thread.held.Second.arrived;
    // It comes too late for a turn of its own.
    thread.speak();
    await setTimeout();
    assert.equal(thread.stopSending(), 0);
    // The extension still holds it, and would for ever.
    assert.equal(await endsWhileHeld(thread.stopRuns()), true);
    assert.equal(thread.snapshot()?.status, "idle");
    assert.deepEqual(await thread.listed(), ["idle"]);
    assert.deepEqual(thread.waiting(), from === "box" ? [] : ["Second"]);
    thread.held.Second.release();
    assert.equal(await second, from === "box" ? "not sent" : undefined);
    // Time for what must not happen.
    await setTimeout(200);
    assert.equal(thread.asked.length, 1);
    assert.deepEqual(await thread.saved(), ["First", "Answer 1"]);
  });

await test("quitting does not wait for a turn whose message was refused just before", async (t) => {
  const thread = await overlapping(t, { Second: "turn" });
  const second = thread.fromBox();
  await thread.held.Second.arrived;
  thread.stopSending();
  thread.held.Second.release();
  assert.equal(await second, "not sent");
  assert.equal(await endsWhileHeld(thread.stopRuns()), true);
});

for (const [moment, held] of [
  ["is prepared", "turn"],
  // Pi tells its extensions first, so the driver does not know of it yet.
  ["just began", "begin"],
] as const)
  for (const where of [
    "not with Pi yet",
    "with Pi since then",
    "with Pi before that",
    "turned away by then",
  ] as const)
    await test(`quitting waits for a turn of an extension that ${moment} while a message is ${where}`, async (t) => {
      const thread = await overlapping(t, { Second: "input", "From an extension": held });
      const { Second: inPi, saving, "From an extension": extension } = thread.held;
      const comesLater = where === "not with Pi yet" || where === "with Pi since then";
      if (comesLater)
        thread.whenSaved(async (status) => {
          if (status === "running") await saving.here();
        });
      const second = thread.fromBox();
      await (comesLater ? saving : inPi).arrived;
      thread.speak();
      await extension.arrived;
      if (where === "with Pi since then") {
        saving.release();
        await inPi.arrived;
      }
      if (where === "turned away by then") {
        inPi.release();
        assert.equal(await second, "not sent");
      }
      const { stopped } = await waits(thread);
      extension.release();
      saving.release();
      inPi.release();
      assert.equal(await stopped, "stopped");
      assert.equal(await second, "not sent");
      assert.deepEqual(await thread.saved(), ["First", "Answer 1", "From an extension", ""]);
    });

for (const triggerTurn of [undefined, false])
  await test(`quitting does not say that all is saved while Pi still holds what an extension showed (${triggerTurn})`, async (t) => {
    const thread = await overlapping(t, { Second: "turn" });
    const second = thread.fromBox();
    await thread.held.Second.arrived;
    thread.pi.sendMessage(
      { customType: "card", content: "A card", display: true },
      { triggerTurn },
    );
    await waits(thread);
    thread.held.Second.release();
    assert.equal(await second, "not sent");
  });

await test("quitting does not say that all is saved when nobody keeps the message that Pi does not get", async (t) => {
  const thread = await overlapping(t, { Second: "turn" });
  // As an agent or a scheduled task sends it.
  const second = thread.send("Second");
  await thread.held.Second.arrived;
  await waits(thread);
  thread.held.Second.release();
  assert.equal(await second, "not sent");
});

await test("a Stop while the app goes on waits for a turn that is being prepared", async (t) => {
  const thread = await overlapping(t, { Second: "turn" });
  const second = thread.fromBox();
  await thread.held.Second.arrived;
  const stopped = thread.stop().then(() => "stopped");
  assert.equal(await Promise.race([stopped, setTimeout(300, "waits")]), "waits");
  assert.equal(thread.snapshot()?.status, "running");
  thread.held.Second.release();
  assert.equal(await stopped, "stopped");
  assert.equal(await second, "sent");
});

await test("quitting waits for a turn that has its message, also before its run begins", async (t) => {
  const thread = await overlapping(t, { Second: "begin" });
  const second = thread.fromBox();
  await thread.held.Second.arrived;
  const { stopped } = await waits(thread);
  thread.held.Second.release();
  assert.equal(await stopped, "stopped");
  assert.equal(await second, "sent");
  assert.deepEqual(await thread.saved(), ["First", "Answer 1", "Second", ""]);
});

await test("quitting waits for the run of an extension, also while a message comes right after it", async (t) => {
  let speak!: () => void;
  const thread = await setUp(t, (pi) => {
    speak = () => pi.sendUserMessage("From an extension");
  });
  assert.equal(await thread.send("First"), "sent");
  const starting = pause(t);
  thread.whenSaved(async (status) => {
    if (status === "running") await starting.here();
  });
  const second = thread.send("Second");
  await starting.arrived;
  const answer = pause(t);
  thread.whenAsked(answer.here);
  speak();
  await answer.arrived;
  assert.equal(thread.stopSending(), 0);
  const stopped = thread.stopRuns().then(() => "stopped");
  assert.equal(await Promise.race([stopped, setTimeout(300, "waits")]), "waits");
  answer.release();
  starting.release();
  assert.equal(await stopped, "stopped");
  assert.equal(await second, "not sent");
  assert.deepEqual(await thread.saved(), ["First", "Answer 1", "From an extension", ""]);
});

await test("a thread that does nothing stays as it is when the app quits", async (t) => {
  const thread = await setUp(t);
  assert.equal(await thread.send("First"), "sent");
  await until(() => thread.snapshot()?.status === "idle");
  const before = thread.snapshot();
  thread.stopSending();
  await thread.stopRuns();
  assert.equal(thread.snapshot(), before);
  assert.equal(before?.lastRunOutcome, "completed");
});

await test("a thread whose folder is removed while it works is written to only while it is held", async (t) => {
  const thread = await working(t);
  const session = thread.session();
  const { sessionManager: manager } = session;
  const lease = `${await thread.file()}.lease`;
  const persist = manager._persist.bind(manager);
  const held: boolean[] = [];
  manager._persist = (entry) => {
    held.push(existsSync(lease));
    persist(entry);
  };
  session.agent.signal?.addEventListener("abort", thread.answer.release);
  await thread.driver().removeWorkspace("sent-workspace");
  await thread.second;
  assert.deepEqual(held, [true]);
  assert.equal(existsSync(lease), false);
});

await test("quitting is told when a thread could not be saved, and not once it is", async (t) => {
  const thread = await working(t);
  const disk = fullDisk(t);
  thread.stopSending();
  const stopped = thread.stopRuns();
  thread.answer.release();
  await assert.rejects(stopped, /1 threads are not saved/);
  disk.free();
});
