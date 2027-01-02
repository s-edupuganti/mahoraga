import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import test, { type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { buildOwnLease } from "../dist/session-lease.js";
import { fullDisk } from "./fixtures/full-disk.mts";
import { pause, setUp } from "./fixtures/scripted-thread.mts";

/** A thread that answers a second message until it is told to stop, and what it tells. */
async function working(t: TestContext) {
  t.mock.method(console, "warn", () => undefined);
  const thread = await setUp(t);
  assert.equal(await thread.send("First"), "sent");
  const answer = pause(t);
  thread.whenAsked(answer.here);
  const second = thread.send("Second");
  await answer.arrived;
  thread.session().agent.signal?.addEventListener("abort", answer.release);
  const told: string[] = [];
  thread.hear((event) => {
    if (event.type === "sessionClosed") told.push("closed");
    if (event.type === "hostUiRequest" && event.request.kind === "notify")
      told.push(`${event.request.level}: ${event.request.message}`);
  });
  const file = await thread.file();
  const read = (path = file) => existsSync(path) && readFileSync(path, "utf8");
  return { ...thread, second, told, file, lease: `${file}.lease`, queued: `${file}.queue`, read };
}
type Working = Awaited<ReturnType<typeof working>>;

/** Another copy of the app, which took the thread over while this one stood still, and goes on. */
function takeOver({ file, lease }: Pick<Working, "file" | "lease">) {
  const other = { pid: process.pid, hostname: hostname(), token: "another-copy" };
  writeFileSync(lease, JSON.stringify(buildOwnLease(other, Date.now())));
  return SessionManager.open(file).appendMessage({
    role: "user",
    content: "From elsewhere",
    timestamp: 1,
  });
}

/** This one goes on, and looks after its leases as it does once a minute. The run is over then. */
async function wakeUp(thread: Working) {
  await lookAfterLeases(thread);
  await thread.second;
}

function lookAfterLeases({ driver }: Pick<Working, "driver">): Promise<void> {
  const { supervisor } = driver() as unknown as {
    readonly supervisor: { refreshHeldLeases(): Promise<void> };
  };
  return supervisor.refreshHeldLeases();
}

await test("a run whose thread was taken over adds nothing to it, and the person is told why it ended", async (t) => {
  const thread = await working(t);
  const last = takeOver(thread);
  const [before, lease] = [thread.read(), thread.read(thread.lease)];
  await wakeUp(thread);
  assert.equal(thread.read(), before);
  assert.equal(SessionManager.open(thread.file).getLeafId(), last);
  assert.equal(thread.read(thread.lease), lease);
  const [why, closed, ...more] = thread.told;
  assert.match(why!, /^error: This chat was closed here, because another program .*answer/s);
  assert.deepEqual([closed, ...more], ["closed"]);
  await assert.rejects(thread.open(), { code: "SESSION_LEASED" });
});

await test("nothing is added either when the other program is done already", async (t) => {
  const thread = await working(t);
  const last = takeOver(thread);
  rmSync(thread.lease);
  const before = thread.read();
  await wakeUp(thread);
  assert.equal(thread.read(), before);
  // Here the thread goes on from there.
  await thread.open();
  assert.equal(await thread.send("Third"), "sent");
  const saved = SessionManager.open(thread.file);
  assert.ok(saved.getBranch().some(({ id }) => id === last));
});

await test("what waited to be saved is not added to a thread that was taken over, and that is told", async (t) => {
  const thread = await working(t);
  const disk = fullDisk(t);
  assert.throws(() => thread.session().setSessionName("Not saved"), /no room left/);
  disk.free();
  takeOver(thread);
  const before = thread.read();
  await wakeUp(thread);
  assert.equal(thread.read(), before);
  assert.match(thread.told[0]!, /could not be saved/);
});

await test("messages that wait stay with a thread that was taken over, and the others are shown", async (t) => {
  const thread = await working(t);
  await thread.queue("Waits for long", { id: "kept" });
  takeOver(thread);
  const kept = thread.read(thread.queued);
  assert.match(kept || "", /Waits for long/);
  await thread.queue("Came too late", { id: "late" });
  await wakeUp(thread);
  assert.equal(thread.read(thread.queued), kept);
  // That it could not be saved was told before.
  const [why, closed] = thread.told.slice(-2);
  assert.match(why!, /closed here.*Came too late/s);
  assert.doesNotMatch(why!, /Waits for long/);
  assert.equal(closed, "closed");
});

await test("messages that wait are left alone also when the other program is done with them", async (t) => {
  const thread = await working(t);
  await thread.queue("Sent there", { id: "kept" });
  takeOver(thread);
  await thread.queue("Came too late", { id: "late" });
  rmSync(thread.lease);
  rmSync(thread.queued);
  await wakeUp(thread);
  assert.equal(thread.read(thread.queued), false);
});

await test("a thread that did nothing is closed as well when it was taken over", async (t) => {
  const thread = await working(t);
  await thread.stop();
  await thread.second;
  takeOver(thread);
  const before = thread.read();
  await wakeUp(thread);
  assert.equal(thread.read(), before);
  assert.match(thread.told[0]!, /because another program/);
  assert.doesNotMatch(thread.told[0]!, /answer|saved/);
});

await test("what an extension saves last is not added to a thread that was taken over while it closed", async (t) => {
  const lost = pause(t);
  const warn = t.mock.method(console, "warn", () => undefined);
  const ending = pause(t);
  const thread = await setUp(t, (pi) => {
    pi.on("session_shutdown", async () => {
      await ending.here();
      pi.appendEntry("late", {});
    });
  });
  assert.equal(await thread.send("First"), "sent");
  const file = await thread.file();
  const closed = thread.close();
  await ending.arrived;
  takeOver({ file, lease: `${file}.lease` });
  const before = readFileSync(file, "utf8");
  warn.mock.mockImplementation((text: unknown) => {
    if (String(text).includes("lost session lease")) lost.here().catch(() => undefined);
  });
  const looked = lookAfterLeases(thread);
  await lost.arrived;
  ending.release();
  await Promise.all([closed, looked]);
  assert.equal(readFileSync(file, "utf8"), before);
  assert.equal(existsSync(`${file}.lease`), true);
});
