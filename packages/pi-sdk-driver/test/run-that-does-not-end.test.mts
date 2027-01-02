import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { fullDisk } from "./fixtures/full-disk.mts";
import { pause, setUp } from "./fixtures/scripted-thread.mts";

/** What does not listen to a Stop. The last one holds an answer that Pi has, and is about to save. */
const HOLDERS = ["model", "step", "extension"] as const;

/** A thread whose run is held at `held`, also after it was told to stop. */
async function stuck(
  t: TestContext,
  {
    by = "model",
    atEnd = async () => {},
  }: {
    readonly by?: (typeof HOLDERS)[number];
    readonly atEnd?: (pi: ExtensionAPI) => Promise<void>;
  } = {},
) {
  const held = pause(t);
  const ends: string[] = [];
  let isSecond = false;
  const extension: ExtensionFactory = (pi) => {
    pi.on("session_shutdown", async () => {
      ends.push("told");
      await atEnd(pi);
    });
    pi.on("message_end", async ({ message }) => {
      if (isSecond && by === "extension" && message.role === "assistant") await held.here();
    });
    pi.registerTool({
      name: "slow",
      label: "Slow",
      description: "Does not listen to a Stop",
      parameters: Type.Object({}),
      execute: async () => {
        await held.here();
        return { content: [{ type: "text", text: "The late result" }], details: undefined };
      },
    });
  };
  const thread = await setUp(t, extension);
  assert.equal(await thread.send("First"), "sent");
  isSecond = true;
  if (by === "step") callSlow(thread.session());
  if (by === "model") thread.whenAsked(held.here);
  const second = thread.send("Second");
  await held.arrived;
  const file = await thread.file();
  const read = () => readFileSync(file, "utf8");
  return { ...thread, held, second, ends, file, lease: `${file}.lease`, read };
}

function callSlow({ agent }: ReturnType<Awaited<ReturnType<typeof setUp>>["session"]>) {
  const answer = agent.streamFunction;
  let called = false;
  agent.streamFunction = async (...request) => {
    if (called) return answer(...request);
    called = true;
    const message = await (await answer(...request)).result();
    const call: AssistantMessage = {
      ...message,
      content: [{ type: "toolCall", id: "slow-1", name: "slow", arguments: {} }],
      stopReason: "toolUse",
    };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "start", partial: { ...call, content: [] } });
    stream.push({ type: "done", reason: "toolUse", message: call });
    return stream;
  };
}

/** Whether it is over while the run is still held. */
async function isOver(work: Promise<unknown>) {
  const late = new AbortController();
  const limit = setTimeout(10_000, false, { signal: late.signal }).catch(() => false);
  return Promise.race([work.then(() => true), limit]).finally(() => late.abort());
}

for (const by of HOLDERS) {
  await test(`a folder is removed while the ${by} holds the run, and nothing late is saved`, async (t) => {
    const thread = await stuck(t, { by });
    assert.equal(existsSync(thread.lease), true);
    assert.equal(await isOver(thread.driver().removeWorkspace("sent-workspace")), true);
    assert.equal(existsSync(thread.lease), false);
    // Who held the screen for this thread, for example, lets go of it.
    assert.deepEqual(thread.ends, ["told"]);
    const before = thread.read();
    assert.match(before, /Second/);
    const late: string[] = [];
    thread.whenSaved(async (status) => void late.push(status));
    thread.held.release();
    await thread.second;
    await setTimeout(200);
    assert.equal(thread.read(), before);
    assert.deepEqual(late, []);
    assert.deepEqual(thread.ends, ["told"]);
  });
}

await test("what could not be saved is not saved once the thread was given back", async (t) => {
  const thread = await stuck(t);
  const disk = fullDisk(t);
  assert.throws(() => thread.session().setSessionName("Not saved"), /no room left/);
  const removed = thread.driver().removeWorkspace("sent-workspace");
  assert.equal(await isOver(removed), true);
  const before = thread.read();
  disk.free();
  thread.held.release();
  await thread.second;
  await setTimeout(200);
  assert.equal(thread.read(), before);
  assert.doesNotMatch(before, /Not saved/);
});

await test("a thread is closed while its answer does not end, and nothing late is saved", async (t) => {
  const thread = await stuck(t);
  const closed: string[] = [];
  thread.hear((event) => {
    if (event.type === "sessionClosed") closed.push(event.reason);
  });
  assert.equal(await isOver(thread.close()), true);
  assert.deepEqual(closed, ["manual"]);
  assert.equal(existsSync(thread.lease), false);
  const before = thread.read();
  thread.held.release();
  await thread.second;
  await setTimeout(200);
  assert.equal(thread.read(), before);
});

await test("a run that ends late, but in time, has its end saved while the thread is held", async (t) => {
  const thread = await stuck(t);
  const { sessionManager: manager } = thread.session();
  const persist = manager._persist.bind(manager);
  const held: boolean[] = [];
  manager._persist = (entry) => {
    held.push(existsSync(thread.lease));
    persist(entry);
  };
  const removed = thread.driver().removeWorkspace("sent-workspace");
  await setTimeout(500);
  assert.equal(existsSync(thread.lease), true);
  thread.held.release();
  await removed;
  assert.deepEqual(held, [true]);
  assert.match(thread.read().trimEnd().split("\n").at(-1)!, /"stopReason":"aborted"/);
  assert.equal(existsSync(thread.lease), false);
});

await test("an extension that does not end holds nobody, and its late failure is written down", async (t) => {
  const ending = pause(t);
  const thread = await stuck(t, { atEnd: ending.here });
  const session = thread.session();
  const { dispose } = session;
  session.dispose = () => {
    dispose.call(session);
    throw new Error("failed late");
  };
  const warn = t.mock.method(console, "warn", () => undefined);
  const told = () =>
    warn.mock.calls.some(({ arguments: [, error] }) => /failed late/.test(`${error}`));
  thread.held.release();
  await thread.second;
  assert.equal(await isOver(thread.driver().removeWorkspace("sent-workspace")), true);
  assert.equal(existsSync(thread.lease), false);
  assert.equal(told(), false);
  ending.release();
  await setTimeout(200);
  assert.equal(told(), true);
});

/** A thread with an extension that saves something before and after `ending`. Its run is over, or held. */
async function slowToEnd(t: TestContext, { isDone = true } = {}) {
  const ending = pause(t);
  const over = pause(t);
  const thread = await stuck(t, {
    atEnd: async (pi) => {
      pi.appendEntry("in-time", {});
      await ending.here();
      try {
        pi.appendEntry("late", {});
      } finally {
        over.release();
      }
    },
  });
  if (isDone) {
    thread.held.release();
    await thread.second;
  }
  /** That it was given back for good: the late entry does not come behind another writer's. */
  const isGivenBack = async () => {
    assert.equal(existsSync(thread.lease), false);
    const next = SessionManager.open(thread.file);
    const last = next.appendMessage({ role: "user", content: "From elsewhere", timestamp: 1 });
    const before = thread.read();
    ending.release();
    await over.here();
    assert.equal(thread.read(), before);
    assert.equal(SessionManager.open(thread.file).getLeafId(), last);
  };
  return { ...thread, ending, over, isGivenBack };
}

await test("what an extension saves as it ends is kept in time, and is not added to another writer's late", async (t) => {
  const thread = await slowToEnd(t);
  const removed = thread.driver().removeWorkspace("sent-workspace");
  await thread.ending.arrived;
  assert.equal(existsSync(thread.lease), true);
  assert.equal(await isOver(removed), true);
  assert.match(thread.read(), /"in-time"/);
  await thread.isGivenBack();
});

await test("a folder that is removed while its thread is being closed waits for that end", async (t) => {
  const thread = await slowToEnd(t);
  const closed = thread.close();
  await thread.ending.arrived;
  const removed = thread.driver().removeWorkspace("sent-workspace");
  await setTimeout(200);
  assert.equal(existsSync(thread.lease), true);
  assert.equal(await isOver(removed), true);
  await thread.isGivenBack();
  await closed;
});

await test("a thread that is closed twice while its run does not end is ended once", async (t) => {
  const thread = await slowToEnd(t, { isDone: false });
  const first = thread.close();
  await setTimeout(500);
  const second = thread.close();
  assert.equal(await isOver(second), true);
  await thread.isGivenBack();
  assert.deepEqual(thread.ends, ["told"]);
  await first;
});

await test("a thread that is opened again while it still ends is held, and goes on", async (t) => {
  const thread = await slowToEnd(t);
  const closed = thread.close();
  await thread.ending.arrived;
  const opened = thread.open();
  assert.equal(await isOver(Promise.all([closed, opened])), true);
  assert.equal(existsSync(thread.lease), true);
  assert.equal(await thread.send("Third"), "sent");
  const before = thread.read();
  assert.match(before, /Third/);
  thread.ending.release();
  await thread.over.here();
  assert.equal(thread.read(), before);
  // And it can be closed again.
  await thread.close();
  assert.deepEqual(thread.ends, ["told", "told"]);
  assert.equal(existsSync(thread.lease), false);
});

await test("a session that fails to end gives its thread back", async (t) => {
  const thread = await stuck(t);
  thread.held.release();
  await thread.second;
  t.mock.method(console, "warn", () => undefined);
  thread.session().dispose = () => {
    throw new Error("failed at once");
  };
  await thread.close();
  assert.equal(existsSync(thread.lease), false);
});

await test("quitting gives a thread back only once it has ended", async (t) => {
  const thread = await slowToEnd(t);
  const closed = thread.close();
  await thread.ending.arrived;
  thread.stopSending();
  await thread.stopRuns();
  const released = thread.driver().releaseSessionLeases();
  // However long the app waits for this: until then it is not given back.
  await setTimeout(200);
  assert.equal(existsSync(thread.lease), true);
  assert.equal(await isOver(released), true);
  await thread.isGivenBack();
  await closed;
});
