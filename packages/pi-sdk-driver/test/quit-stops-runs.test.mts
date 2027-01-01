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
