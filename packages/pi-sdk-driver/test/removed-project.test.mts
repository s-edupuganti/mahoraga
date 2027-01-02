import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { SessionManager, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { SessionFileCatalogStorage } from "@pi-gui/catalogs";
import type { SessionRef, WorkspaceRef } from "@pi-gui/session-driver";
import { pause, setUp, until } from "./fixtures/scripted-thread.mts";

const PROJECT = "sent-workspace";

/** Where this driver keeps its projects and threads. */
const catalogsOf = (driver: object) =>
  (driver as { readonly supervisor: { readonly catalogs: SessionFileCatalogStorage } }).supervisor
    .catalogs;

/**
 * A thread of a project that was added as the app does it. It works on "Second", and its news of that
 * waits until it `goOn`s.
 */
async function working(t: TestContext) {
  const thread = await setUp(t);
  const driver = thread.driver();
  assert.equal(await thread.send("First"), "sent");
  await until(() => thread.snapshot()?.status === "idle");
  const path = SessionManager.open(await thread.file()).getCwd();
  await driver.removeWorkspace(PROJECT);
  const { workspace: project, sessions } = await driver.syncWorkspace(path);
  const ref = sessions[0]!.sessionRef;
  await driver.openSession(ref);
  t.after(() => driver.closeSession(ref));
  const [answer, telling] = [pause(t), pause(t)];
  thread.whenAsked(answer.here);
  let told = 0;
  driver.subscribe(ref, async (event) => {
    // The first is what it does now, and the second comes from the driver itself, before the run.
    if (event.type === "sessionUpdated" && ++told === 3) await telling.here();
  });
  const second = driver.sendUserMessage(ref, { text: "Second" }).catch(() => undefined);
  await Promise.all([answer.arrived, telling.arrived]);
  thread.session().agent.signal?.addEventListener("abort", answer.release);
  return {
    driver,
    answer,
    session: thread.session,
    ref,
    project,
    listed: thread.listed,
    file: (await driver.getSessionFilePath(ref))!,
    remove: () => driver.removeWorkspace(project.workspaceId),
    /** What waited is handled now. */
    goOn: async () => {
      telling.release();
      await second;
      await setTimeout(200);
    },
  };
}

await test("what waits to be told when a project is removed does not list its thread again", async (t) => {
  const thread = await working(t);
  await thread.remove();
  await thread.goOn();
  assert.deepEqual(await thread.listed(), []);
});

await test("a project that is added again shows its thread, and not as running", async (t) => {
  const thread = await working(t);
  await thread.remove();
  const { sessions } = await thread.driver.syncWorkspace(thread.project.path);
  assert.deepEqual(
    sessions.map(({ status }) => status),
    ["idle"],
  );
  await thread.goOn();
  assert.deepEqual(await thread.listed(), ["idle"]);
});

await test("a thread that is being closed when its project is removed is not listed again", async (t) => {
  const thread = await working(t);
  const closed = thread.driver.closeSession(thread.ref);
  await thread.remove();
  await thread.goOn();
  await closed;
  assert.deepEqual(await thread.listed(), []);
});

for (const [what, happens] of [
  ["told", (thread) => thread.goOn()],
  [
    "closed",
    async (thread) => {
      const closed = thread.driver.closeSession(thread.ref);
      await thread.goOn();
      await closed;
    },
  ],
] satisfies [string, (thread: Awaited<ReturnType<typeof working>>) => Promise<void>][]) {
  await test(`a thread that is ${what} just when its project is removed is not listed again`, async (t) => {
    const thread = await working(t);
    const removing = pause(t);
    const { workspaces } = catalogsOf(thread.driver);
    const remove = workspaces.deleteWorkspace.bind(workspaces);
    workspaces.deleteWorkspace = async (id) => {
      await remove(id);
      await removing.here();
    };
    const removed = thread.remove();
    await removing.arrived;
    const happened = happens(thread);
    // Of a run that is not told to stop, nothing else comes.
    await setTimeout(200);
    removing.release();
    await removed;
    await thread.goOn();
    await happened;
    assert.deepEqual(await thread.listed(), []);
  });
}

await test("a thread that is being saved when its project is removed leaves nothing there", async (t) => {
  const thread = await working(t);
  const catalogs = catalogsOf(thread.driver);
  const saving = pause(t);
  const save = catalogs.sessions.upsertSession.bind(catalogs.sessions);
  catalogs.sessions.upsertSession = async (entry) => {
    await save(entry);
    await saving.here();
  };
  const renamed = thread.driver.renameSession(thread.ref, "New name");
  await saving.arrived;
  await thread.remove();
  saving.release();
  await renamed;
  await thread.goOn();
  assert.equal(await catalogs.getSessionFile(thread.ref), undefined);
  assert.deepEqual(await thread.listed(), []);
});

await test("a thread whose file is gone is not listed again either", async (t) => {
  const thread = await working(t);
  thread.answer.release();
  await until(() => thread.session().isIdle);
  rmSync(thread.file);
  await thread.driver.reconcileWorkspace(thread.project.workspaceId);
  await thread.goOn();
  assert.deepEqual(await thread.listed(), []);
});

await test("a thread that is being opened when its project is removed stays closed", async (t) => {
  let opening: ReturnType<typeof pause> | undefined;
  const extension: ExtensionFactory = async () => opening?.here();
  const thread = await setUp(t, extension);
  await thread.send("First");
  const lease = `${await thread.file()}.lease`;
  await thread.close();
  opening = pause(t);
  const opened = assert.rejects(thread.open(), /not in the catalog/);
  await opening.arrived;
  await thread.driver().removeWorkspace(PROJECT);
  opening.release();
  await opened;
  assert.equal(existsSync(lease), false);
  await thread.close();
  assert.deepEqual(await thread.listed(), []);
});

await test("an extension that does not end keeps no thread whose project was removed while it opened", async (t) => {
  let opening: ReturnType<typeof pause> | undefined;
  const ending = pause(t);
  const thread = await setUp(t, async (pi) => {
    if (!opening) return;
    await opening.here();
    pi.on("session_shutdown", async () => {
      await ending.here();
      pi.appendEntry("late", {});
    });
  });
  await thread.send("First");
  const file = await thread.file();
  await thread.close();
  opening = pause(t);
  const opened = assert.rejects(thread.open(), /not in the catalog/);
  await opening.arrived;
  await thread.driver().removeWorkspace(PROJECT);
  opening.release();
  await ending.arrived;
  assert.equal(existsSync(`${file}.lease`), true);
  const before = readFileSync(file, "utf8");
  await opened;
  assert.equal(existsSync(`${file}.lease`), false);
  ending.release();
  await setTimeout(200);
  assert.equal(readFileSync(file, "utf8"), before);
});

await test("a thread that is being made when its project is removed is not kept open", async (t) => {
  let opening: ReturnType<typeof pause> | undefined;
  const ends: string[] = [];
  const thread = await setUp(t, async (pi) => {
    await opening?.here();
    pi.on("session_shutdown", () => void ends.push("told"));
  });
  const { workspaces } = await thread.driver().listWorkspaces();
  const noted = t.mock.method(catalogsOf(thread.driver()), "setSessionFile");
  opening = pause(t);
  const made = assert.rejects(thread.driver().createSession(workspaces[0]!), /not in the catalog/);
  await opening.arrived;
  await thread.driver().removeWorkspace(PROJECT);
  assert.deepEqual(ends, ["told"]);
  opening.release();
  await made;
  assert.deepEqual(ends, ["told", "told"]);
  assert.deepEqual(await thread.listed(), []);
  assert.equal(noted.mock.callCount(), 0);
});

type Thread = Awaited<ReturnType<typeof setUp>>;
const fork = ({ driver }: Thread, project: WorkspaceRef, ref: SessionRef) =>
  driver().forkSession(ref, { targetWorkspace: project, sourceMessageIndex: 0 });
for (const [what, opening, open] of [
  ["opened", 1, ({ open }) => open()],
  ["made", 1, async ({ driver }, project) => driver().createSession(project)],
  // A fork opens its source first.
  ["opened for a fork", 1, fork],
  ["forked", 2, fork],
] satisfies [
  string,
  number,
  (thread: Thread, project: WorkspaceRef, ref: SessionRef) => Promise<unknown>,
][]) {
  await test(`a project that is removed just when a thread of it was ${what} takes the thread with it`, async (t) => {
    let opened = Infinity;
    let isReady = false;
    const extension: ExtensionFactory = () => void (isReady = ++opened === opening);
    const thread = await setUp(t, extension);
    await thread.send("First");
    await until(() => thread.snapshot()?.status === "idle");
    const ref = thread.snapshot()!.ref;
    const file = await thread.file();
    const project = (await thread.driver().listWorkspaces()).workspaces[0]!;
    await thread.close();
    const { workspaces } = catalogsOf(thread.driver());
    const looking = pause(t);
    const look = workspaces.getWorkspace.bind(workspaces);
    workspaces.getWorkspace = async (id) => {
      const found = await look(id);
      if (isReady) {
        isReady = false;
        await looking.here();
      }
      return found;
    };
    opened = 0;
    const done = open(thread, project, ref).catch(() => undefined);
    await looking.arrived;
    const removed = thread.driver().removeWorkspace(PROJECT);
    await setTimeout(200);
    looking.release();
    await Promise.all([done, removed]);
    assert.deepEqual(await thread.listed(), []);
    assert.deepEqual((await thread.driver().listWorkspaces()).workspaces, []);
    const folder = dirname(file);
    assert.deepEqual(
      readdirSync(folder).filter((name) => name.endsWith(".lease")),
      [],
    );
  });
}

await test("a project that cannot be removed stays, and its thread goes on", async (t) => {
  const thread = await setUp(t);
  const removal = t.mock.method(
    catalogsOf(thread.driver()).workspaces,
    "deleteWorkspace",
    async () => {
      throw new Error("no room to remove it");
    },
  );
  await assert.rejects(thread.driver().removeWorkspace(PROJECT), /no room to remove it/);
  removal.mock.restore();
  const session = thread.session();
  assert.equal(await thread.send("Goes on"), "sent");
  assert.equal(thread.session(), session);
  await until(() => thread.snapshot()?.status === "idle");
  assert.deepEqual(await thread.listed(), ["idle"]);
});
