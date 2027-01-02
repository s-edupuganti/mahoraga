import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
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

for (const from of ["box", "queue"] as const)
  await test(`quitting does not wait for a turn that never gets its message from the ${from}`, async (t) => {
    const starting = pause(t);
    const thread = await setUp(t, (pi) => {
      pi.on("before_agent_start", ({ prompt }) =>
        prompt === "Second" ? starting.here() : undefined,
      );
    });
    assert.equal(await thread.send("First"), "sent");
    const second = from === "box" ? thread.send("Second") : thread.queue("Second");
    await starting.arrived;
    assert.equal(thread.stopSending(), 0);
    // The extension still holds it, and would for ever.
    assert.equal(await endsWhileHeld(thread.stopRuns()), true);
    assert.equal(thread.snapshot()?.status, "idle");
    assert.deepEqual(await thread.listed(), ["idle"]);
    assert.deepEqual(thread.waiting(), from === "box" ? [] : ["Second"]);
    starting.release();
    assert.equal(await second, from === "box" ? "not sent" : undefined);
    // Time for what must not happen.
    await setTimeout(200);
    assert.equal(thread.asked.length, 1);
    assert.deepEqual(await thread.saved(), ["First", "Answer 1"]);
  });

await test("a Stop while the app goes on waits for a turn that is being prepared", async (t) => {
  const starting = pause(t);
  const thread = await setUp(t, (pi) => {
    pi.on("before_agent_start", ({ prompt }) =>
      prompt === "Second" ? starting.here() : undefined,
    );
  });
  assert.equal(await thread.send("First"), "sent");
  await until(() => thread.snapshot()?.status === "idle");
  const second = thread.send("Second");
  await starting.arrived;
  const stopped = thread.stop().then(() => "stopped");
  assert.equal(await Promise.race([stopped, setTimeout(300, "waits")]), "waits");
  assert.equal(thread.snapshot()?.status, "running");
  starting.release();
  assert.equal(await stopped, "stopped");
  assert.equal(await second, "sent");
});

await test("quitting waits for a turn that has its message, also before its run begins", async (t) => {
  const beginning = pause(t);
  let isSecond = false;
  const thread = await setUp(t, (pi) => {
    pi.on("agent_start", () => (isSecond ? beginning.here() : undefined));
  });
  assert.equal(await thread.send("First"), "sent");
  isSecond = true;
  const second = thread.send("Second");
  await beginning.arrived;
  assert.equal(thread.stopSending(), 1);
  const stopped = thread.stopRuns().then(() => "stopped");
  assert.equal(await Promise.race([stopped, setTimeout(300, "waits")]), "waits");
  beginning.release();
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
