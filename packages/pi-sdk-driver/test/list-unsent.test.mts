import assert from "node:assert/strict";
import { mkdir, rename, rmdir, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname } from "node:path";
import test, { type TestContext } from "node:test";
import type { PiSdkDriver } from "../dist/pi-sdk-driver.js";
import { pause, setUp } from "./fixtures/scripted-thread.mts";

/** Whether the list of threads says that messages wait for the person. */
const shows = async (driver: PiSdkDriver) => {
  const { sessions } = await driver.listSessions();
  assert.equal(sessions.length, 1);
  return sessions[0]!.hasUnsentMessages ?? false;
};

/** A thread in which "A" waits while the model works on "Second". */
async function waiting(t: TestContext) {
  const thread = await setUp(t);
  assert.equal(await thread.send("First"), "sent");
  const answer = pause(t);
  thread.whenAsked(answer.here);
  const second = thread.send("Second");
  await answer.arrived;
  await thread.queue("A", { id: "a" });
  const quit = async () => {
    thread.stopSending();
    await thread.driver().releaseSessionLeases();
  };
  return { ...thread, second, quit };
}

await test("of two copies of the app, only the one that can send what was left over shows it", async (t) => {
  const thread = await waiting(t);
  const other = thread.another();
  assert.equal(await shows(thread.driver()), false, "it is sent when its turn comes");
  assert.equal(await shows(other), false, "it waits in the other copy");

  await thread.quit();
  assert.equal(await shows(other), true, "nobody has the thread, and it was not opened");
  await other.openSession(thread.ref);
  assert.equal(await shows(other), true);
  const third = thread.another();
  assert.equal(await shows(third), false);

  await other.changeQueuedMessages(thread.ref, () => []);
  assert.equal(await shows(other), false);
  await other.closeSession(thread.ref);
  assert.equal(await shows(third), false);
});

await test("the lock that a copy left behind when it crashed hides nothing", async (t) => {
  const thread = await waiting(t);
  const lease = `${await thread.file()}.lease`;
  await thread.quit();
  const holder = { hostname: hostname(), startedAt: "then", surface: "pi-gui", token: "gone" };
  const other = thread.another();
  await writeFile(lease, JSON.stringify({ ...holder, pid: process.pid }));
  assert.equal(await shows(other), false, "that one still runs");
  // No process has such a number.
  await writeFile(lease, JSON.stringify({ ...holder, pid: 2 ** 31 - 1 }));
  assert.equal(await shows(other), true);
});

await test("the threads are listed when their folder is gone or a lock cannot be read", async (t) => {
  const thread = await waiting(t);
  const file = await thread.file();
  await thread.quit();
  const other = thread.another();
  assert.equal(await shows(other), true);
  // Nobody can read a folder as a lock, so it is not known who has the thread.
  await mkdir(`${file}.lease`);
  assert.equal(await shows(other), false);
  await rmdir(`${file}.lease`);
  const away = `${dirname(file)}-away`;
  await rename(dirname(file), away);
  assert.equal(await shows(other), false);
  await rename(away, dirname(file));
  assert.equal(await shows(other), true);
});
