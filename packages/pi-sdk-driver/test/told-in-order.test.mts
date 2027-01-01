import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { noRoom, pause, setUp, until } from "./fixtures/scripted-thread.mts";

/**
 * A thread whose first answer is told slowly, as on a slow disk. So its run is over while the news
 * of its last steps still waits.
 */
async function slowToTell(t: TestContext) {
  const thread = await setUp(t);
  const telling = pause(t);
  const heard: string[] = [];
  thread.hear(async (event) => {
    if (event.type === "sessionUpdated") heard.push(event.snapshot.status);
    if (event.type === "sessionClosed") heard.push("closed");
    if (event.type !== "assistantMessageEnded") return;
    heard.push("answer");
    // The driver tells the next news once everybody has heard this.
    await telling.here();
  });
  return {
    ...thread,
    /** What was told since the first run began, without repeating itself. */
    heard: () => heard.slice(1).filter((each, index, all) => each !== all[index - 1]),
    telling,
  };
}

const ONE_RUN = ["running", "answer", "running", "idle"];

await test("a thread is running for everybody until the last steps of its run were told", async (t) => {
  const thread = await slowToTell(t);
  assert.equal(await thread.send("one"), "sent");
  await thread.telling.arrived;
  const first: string[] = [];
  thread.hear((event) => {
    if (event.type === "sessionUpdated") first.push(event.snapshot.status);
  });
  assert.deepEqual(
    { listed: await thread.listed(), opened: (await thread.open()).status, first: first[0] },
    { listed: ["running"], opened: "running", first: "running" },
  );

  // Other news is told at once, and does not tell it either.
  await thread.rename("New name");
  assert.equal(thread.snapshot()?.title, "New name");
  assert.ok(!thread.heard().includes("idle"));

  thread.telling.release();
  await until(() => thread.snapshot()?.status === "idle");
  assert.deepEqual(thread.heard(), ONE_RUN);
  assert.deepEqual(await thread.listed(), ["idle"]);
});

await test("an agent archives a thread only once the last steps of its run were told", async (t) => {
  const thread = await slowToTell(t);
  await thread.send("one");
  await thread.telling.arrived;
  const archiving = thread.archiveIfIdle().then(() => "archived");
  // Time for what must not happen.
  assert.equal(await Promise.race([archiving, setTimeout(300, "waits")]), "waits");
  thread.telling.release();
  await archiving;
  assert.deepEqual(thread.heard(), ONE_RUN);
});

await test("a run that was stopped is over once its last steps were told, and a second Stop is not in vain", async (t) => {
  const thread = await slowToTell(t);
  const working = pause(t);
  thread.whenAsked(working.here);
  const sent = thread.send("one");
  await working.arrived;
  const { runningRunId } = await thread.open();
  const stopped = thread.stop(runningRunId);
  working.release();
  assert.equal(await stopped, true);
  await sent;
  await thread.telling.arrived;
  assert.deepEqual(await thread.listed(), ["running"]);
  assert.ok(!thread.heard().includes("idle"));
  assert.equal(await thread.stop(runningRunId), true);
  assert.equal(await thread.stop("another run"), false);
  thread.telling.release();
  await until(() => thread.snapshot()?.status === "idle");
  assert.deepEqual(thread.heard(), ONE_RUN);
  assert.deepEqual(await thread.listed(), ["idle"]);
});

await test("a Stop ends a run also when Pi never tells of its end", async (t) => {
  t.mock.method(console, "warn", () => undefined);
  const thread = await setUp(t);
  const [working, telling] = [pause(t), pause(t)];
  const heard: string[] = [];
  thread.hear(async (event) => {
    if (event.type !== "sessionUpdated") return;
    heard.push(event.snapshot.status);
    // The first is from before the run, and the second from the driver itself.
    if (heard.length === 3) await telling.here();
  });
  thread.whenAsked(working.here);
  const sent = thread.send("one");
  await Promise.all([working.arrived, telling.arrived]);
  const abort = t.mock.method(thread.session(), "abort", async () => {
    throw new Error("Pi does not answer");
  });
  assert.equal(await thread.stop(), true);
  assert.equal(heard.at(-1), "running");
  telling.release();
  await until(() => heard.at(-1) === "idle");
  assert.deepEqual(await thread.listed(), ["idle"]);

  abort.mock.restore();
  working.release();
  await sent;
});

await test("the next message does not wait until everything before it was told", async (t) => {
  const thread = await slowToTell(t);
  await thread.send("one");
  await thread.telling.arrived;
  assert.equal(await thread.send("two"), "sent");
  assert.deepEqual(thread.asked.at(-1), ["one", "two"]);
  assert.deepEqual(await thread.listed(), ["running"]);
  assert.ok(!thread.heard().includes("idle"));
  thread.telling.release();
  await until(() => thread.heard().length === 2 * ONE_RUN.length);
  assert.deepEqual(thread.heard(), [...ONE_RUN, ...ONE_RUN]);
  assert.deepEqual(await thread.listed(), ["idle"]);
});

await test("a message that waits is not told to be gone by news from before it was added", async (t) => {
  const thread = await setUp(t);
  const [working, telling] = [pause(t), pause(t)];
  const told: string[] = [];
  let news = 0;
  thread.hear(async (event) => {
    if (event.type !== "sessionUpdated") return;
    told.push((event.snapshot.queuedMessages ?? []).map(({ text }) => text).join());
    // The first is from before the run, the second from the driver itself, and then Pi begins.
    if (++news === 3) await telling.here();
  });
  thread.whenAsked(working.here);
  const sent = thread.send("one");
  await Promise.all([working.arrived, telling.arrived]);
  await thread.queue("two", { id: "a" });
  await thread.queue("three", { id: "b" });
  assert.equal(await thread.remove("b"), true);
  telling.release();
  working.release();
  await sent;
  await until(() => thread.asked.length === 2 && thread.snapshot()?.status === "idle");
  const changes = told.filter((each, index) => each !== told[index - 1]);
  assert.deepEqual(changes, ["", "two", "two,three", "two", ""]);
});

await test("a thread that is closed while its last steps wait is told of them first", async (t) => {
  const thread = await slowToTell(t);
  await thread.send("one");
  await thread.telling.arrived;
  const closing = thread.close();
  // Time for what must not happen.
  assert.equal(await Promise.race([closing, setTimeout(300, "waits")]), "waits");
  thread.telling.release();
  await closing;
  assert.deepEqual(thread.heard(), [...ONE_RUN, "closed"]);
  assert.deepEqual(await thread.listed(), ["idle"]);
});

await test("a run ends and a thread is closed also when that cannot be saved", async (t) => {
  t.mock.method(console, "warn", () => undefined);
  const thread = await slowToTell(t);
  thread.telling.release();
  thread.whenAsked(async () => thread.whenSaved(noRoom));
  assert.equal(await thread.send("one"), "sent");
  await until(() => thread.snapshot()?.status === "idle");
  assert.deepEqual(thread.heard(), ONE_RUN);
  assert.deepEqual(await thread.listed(), ["idle"]);
  await assert.rejects(thread.close(), /no room/);
  assert.equal(thread.heard().at(-1), "closed");
  thread.whenSaved(async () => undefined);
});
