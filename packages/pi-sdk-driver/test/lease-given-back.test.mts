import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { pause, setUp } from "./fixtures/scripted-thread.mts";

/** Once a lease is given back, another writer can have the file, and nothing of ours may follow. */

/** Two threads, with an extension that can go from one to another, as `/go <file>` asks. */
async function twoThreads(t: TestContext) {
  const pis = new Map<string, ExtensionAPI>();
  const starts: { readonly file: string; readonly isHeld: boolean }[] = [];
  let mayGo: () => boolean | Promise<boolean> = () => true;
  let whenLoaded = async () => {};
  const thread = await setUp(t, async (pi) => {
    await whenLoaded();
    pi.on("session_start", (_event, ctx) => {
      const file = ctx.sessionManager.getSessionFile()!;
      pis.set(file, pi);
      starts.push({ file, isHeld: existsSync(`${file}.lease`) });
    });
    pi.on("session_before_switch", async () => ({ cancel: !(await mayGo()) }));
    pi.registerCommand("go", {
      handler: async (file, ctx) => void (await ctx.switchSession(file)),
    });
  });
  const { sessionManager } = thread.session();
  assert.equal(await thread.send("First"), "sent");
  const file = await thread.file();
  const driver = thread.driver();
  const workspace = (await driver.listWorkspaces()).workspaces[0]!;
  const create = async () => {
    const { ref } = await driver.createSession(
      { workspaceId: workspace.workspaceId, path: workspace.path },
      { initialModel: { provider: "sent-test", modelId: "scripted" } },
    );
    await driver.sendUserMessage(ref, { text: "There" });
    return { ref, file: (await driver.getSessionFilePath(ref))! };
  };
  return {
    ...thread,
    /** Of the first thread. */
    sessionManager,
    file,
    create,
    other: await create(),
    pis,
    starts,
    whenAsked: (answer: typeof mayGo) => (mayGo = answer),
    whenLoaded: (then: () => Promise<void>) => (whenLoaded = then),
  };
}

const isHeld = (file: string) => existsSync(`${file}.lease`);

/** What another writer adds stays the end of the file, whatever `late` does. */
function staysWith(file: string, late: () => void) {
  const next = SessionManager.open(file);
  const last = next.appendMessage({ role: "user", content: "From elsewhere", timestamp: 1 });
  const before = readFileSync(file, "utf8");
  late();
  assert.equal(readFileSync(file, "utf8"), before);
  assert.equal(SessionManager.open(file).getLeafId(), last);
}

await test("an open thread saves nothing any more once quitting has given it back", async (t) => {
  const thread = await twoThreads(t);
  thread.stopSending();
  await thread.stopRuns();
  await thread.driver().releaseSessionLeases();
  for (const { file } of [thread, thread.other]) {
    assert.equal(isHeld(file), false);
    staysWith(file, () => thread.pis.get(file)!.appendEntry("late", {}));
  }
});

await test("a thread that is still being opened while the app quits saves nothing", async (t) => {
  const thread = await twoThreads(t);
  await thread.close();
  const opens = pause(t);
  thread.whenLoaded(opens.here);
  const opened = thread.open();
  await opens.arrived;
  thread.stopSending();
  await thread.driver().releaseSessionLeases();
  opens.release();
  await opened;
  staysWith(thread.file, () => {
    thread.session().sessionManager.appendCustomEntry("late", {});
  });
});

await test("a thread that is open stays held when going to it from another is refused", async (t) => {
  const thread = await twoThreads(t);
  thread.whenAsked(() => false);
  assert.equal(await thread.send(`/go ${thread.other.file}`), "sent");
  assert.equal(isHeld(thread.file), true);
  assert.equal(isHeld(thread.other.file), true);
});

await test("a thread that is open stays held while another one goes to it", async (t) => {
  const thread = await twoThreads(t);
  const { file } = thread.other;
  thread.starts.length = 0;
  assert.equal(await thread.send(`/go ${file}`), "sent");
  assert.deepEqual(thread.starts, [{ file, isHeld: true }]);
  assert.equal(isHeld(file), true);
});

await test("a thread that was left for another one saves nothing once it is given back", async (t) => {
  const thread = await twoThreads(t);
  assert.equal(await thread.send(`/go ${thread.other.file}`), "sent");
  assert.equal(isHeld(thread.file), false);
  staysWith(thread.file, () => {
    thread.sessionManager.appendCustomEntry("late", {});
  });
});

await test("one that is refused takes no lease from another that goes to the same thread", async (t) => {
  const thread = await twoThreads(t);
  const driver = thread.driver();
  const { ref, file } = await thread.create();
  await driver.closeSession(ref);
  assert.equal(isHeld(file), false);
  const asked = pause(t);
  let isFirst = true;
  thread.whenAsked(async () => {
    if (!isFirst) return false;
    isFirst = false;
    await asked.here();
    return true;
  });
  thread.starts.length = 0;
  const went = thread.send(`/go ${file}`);
  await asked.arrived;
  await driver.sendUserMessage(thread.other.ref, { text: `/go ${file}` });
  assert.equal(isHeld(file), true);
  asked.release();
  assert.equal(await went, "sent");
  assert.deepEqual(thread.starts, [{ file, isHeld: true }]);
  assert.equal(isHeld(file), true);
});

await test("one that is refused takes no lease from a thread that is being opened", async (t) => {
  const thread = await twoThreads(t);
  const driver = thread.driver();
  const { ref, file } = await thread.create();
  await driver.closeSession(ref);
  const opens = pause(t);
  thread.whenLoaded(opens.here);
  const opened = driver.openSession(ref);
  await opens.arrived;
  thread.whenAsked(() => false);
  await driver.sendUserMessage(thread.other.ref, { text: `/go ${file}` });
  assert.equal(isHeld(file), true);
  opens.release();
  await opened;
  assert.equal(isHeld(file), true);
  await driver.closeSession(ref);
  assert.equal(isHeld(file), false);
});
