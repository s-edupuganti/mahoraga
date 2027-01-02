import assert from "node:assert/strict";
import fs, {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { type AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { sessionLeasePath } from "../dist/session-lease.js";
import { fullDisk } from "./fixtures/full-disk.mts";
import { openDriver } from "./fixtures/unfinished-threads.mts";

/** What Pi alone reads from a copy of the file, from the first line on. */
function inFile(file: string): readonly string[] {
  const copy = join(mkdtempSync(join(tmpdir(), "pi-gone-copy-")), "copy.jsonl");
  copyFileSync(file, copy);
  return SessionManager.open(copy)
    .getBranch()
    .flatMap((entry) => {
      if (entry.type !== "message") return [];
      const { message } = entry;
      if (message.role === "bashExecution") return [`! ${message.command}`];
      if (message.role === "system" || !("content" in message)) return [];
      const parts =
        typeof message.content === "string"
          ? [{ type: "text" as const, text: message.content }]
          : message.content;
      // Pi's own note about a failed run has no text.
      return parts
        .map((part) => (part.type === "text" ? part.text.trim() : `(${part.type})`))
        .filter((text) => text !== "");
    });
}

const BEFORE = ["finished", "All done.", "two", "Going on."];

interface Open {
  /** Undefined once the thread is closed. */
  readonly session: AgentSession | undefined;
  readonly eventQueue: Promise<void>;
}

/** An open thread in which something was said, in the real driver and the real Pi. */
async function openThread(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pi-gone-"));
  const app = openDriver(root);
  const ref = await app.create("finished");
  const say = (text: string) => app.driver.sendUserMessage(ref, { text });
  for (const text of ["finished", "two"]) await say(text);
  const { supervisor } = app.driver as unknown as {
    readonly supervisor: {
      readonly records: ReadonlyMap<string, Open>;
      refreshHeldLeases(): Promise<void>;
    };
  };
  const record = () => [...supervisor.records.values()][0]!;
  // The end of the last run is still being put into the list of threads.
  for (let last; last !== record().eventQueue;) await (last = record().eventQueue);
  const file = (await app.driver.getSessionFilePath(ref))!;
  assert.deepEqual(inFile(file), BEFORE);
  t.after(() => app.driver.closeSession(ref));
  return {
    ...app,
    root,
    ref,
    file,
    say,
    session: () => record().session!,
    isOpen: () => record().session !== undefined,
    heartbeat: () => supervisor.refreshHeldLeases(),
    /** What the app does when its window comes to the front. Tells whether it still has the thread. */
    toFront: async () => {
      const { sessions } = (await app.driver.reconcileWorkspace(ref.workspaceId))!;
      return sessions.some(({ sessionRef }) => sessionRef.sessionId === ref.sessionId);
    },
    /** The thread as another start of the app shows it, and what its model is told then. */
    async afterRestart() {
      await app.driver.closeSession(ref);
      const next = openDriver(root);
      await next.driver.reconcileWorkspace(ref.workspaceId);
      const shown = (await next.driver.getTranscript(ref)).flatMap((item) =>
        item.kind === "message" ? [item.text] : [],
      );
      await next.driver.sendUserMessage(ref, { text: "after a restart" });
      const told = next.histories.get("finished")!.flatMap(({ role, content }) => {
        if (role !== "user" && role !== "assistant") return [];
        const parts = typeof content === "string" ? [{ type: "text", text: content }] : content;
        return parts.flatMap((part) => ("text" in part ? [part.text] : []));
      });
      await next.driver.closeSession(ref);
      return { shown, told };
    },
  };
}

const until = async (isSo: () => boolean) => {
  while (!isSo()) await delay(10);
};

type Thread = Awaited<ReturnType<typeof openThread>>;
/** Ways in which a file goes away without this app. */
const DELETIONS: Readonly<Record<string, (thread: Thread) => void>> = {
  "its file": ({ file }) => rmSync(file),
  "its whole folder": ({ file }) => rmSync(dirname(file), { recursive: true }),
  "all threads": ({ root }) => rmSync(join(root, "agent", "sessions"), { recursive: true }),
};

await test("what is said after an open thread was deleted from outside opens later, with all before it", async (t) => {
  for (const [name, remove] of Object.entries(DELETIONS)) {
    await t.test(`${name}, while nothing happens in it`, async (t) => {
      const thread = await openThread(t);
      remove(thread);
      for (const text of ["three", "four"]) await thread.say(text);
      const all = [...BEFORE, "three", "Going on.", "four", "Going on."];
      assert.deepEqual(inFile(thread.file), all, "also if the app were killed now");
      const { shown, told } = await thread.afterRestart();
      assert.deepEqual(shown, all);
      assert.deepEqual(told, [...all, "after a restart"]);
    });

    await t.test(`${name}, while a reply is running`, async (t) => {
      const thread = await openThread(t);
      const running = thread.say("command");
      await until(() => existsSync(thread.root + "/workspace/command.txt"));
      remove(thread);
      await thread.toFront();
      await thread.heartbeat();
      writeFileSync(join(thread.root, "workspace", "go.txt"), "");
      await running;
      const said = [...BEFORE, "command", "(toolCall)", "(no output)", "Going on."];
      assert.deepEqual(inFile(thread.file), said);
      const { shown } = await thread.afterRestart();
      assert.deepEqual(shown, [...BEFORE, "command", "Going on."]);
    });
  }
});

const TOLD = /^(?:Error: )?The file of this chat was deleted, and /;
const toldOf = (reason: RegExp) => (error: Error) => {
  assert.match(error.message, TOLD);
  assert.match(error.message, reason);
  assert.doesNotMatch(error.message, /\/|[A-Z]{4}/);
  return true;
};

await test("a deleted thread that cannot be saved anew says so, and is saved whole once it can", async (t) => {
  /** Whether a message that failed is kept in the thread is not what this is about. */
  const without = (failed: string, texts: readonly string[]) =>
    texts.filter((text) => text !== failed);

  for (const [name, remove] of Object.entries(DELETIONS)) {
    for (const fits of [0, 700]) {
      await t.test(`${name}, and ${fits} bytes fit, while nothing happens in it`, async (t) => {
        const thread = await openThread(t);
        remove(thread);
        const disk = fullDisk(t, () => fits);
        await assert.rejects(thread.say("three"), toldOf(/no room left on the disk/));
        await thread.toFront();
        await thread.heartbeat();
        disk.free();
        await thread.say("four");
        const all = [...BEFORE, "four", "Going on."];
        assert.deepEqual(without("three", inFile(thread.file)), all);
        assert.deepEqual(without("three", (await thread.afterRestart()).shown), all);
      });
    }

    await t.test(`${name}, and there is no room, while a reply is running`, async (t) => {
      const thread = await openThread(t);
      const running = thread.say("command");
      await until(() => existsSync(join(thread.root, "workspace", "command.txt")));
      remove(thread);
      const disk = fullDisk(t);
      writeFileSync(join(thread.root, "workspace", "go.txt"), "");
      await assert.rejects(running, toldOf(/no room left on the disk/));
      await thread.toFront();
      await thread.heartbeat();
      disk.free();
      await thread.say("four");
      const said = ["command", "(toolCall)", "(no output)", "Going on.", "four", "Going on."];
      assert.deepEqual(inFile(thread.file), [...BEFORE, ...said]);
    });
  }

  await t.test(
    "its folder may not be written to",
    { skip: process.platform === "win32" || process.getuid?.() === 0 },
    async (t) => {
      const thread = await openThread(t);
      rmSync(thread.file);
      chmodSync(dirname(thread.file), 0o500);
      t.after(() => chmodSync(dirname(thread.file), 0o700));
      await assert.rejects(thread.say("three"), toldOf(/no new one can be made/));
      assert.ok(!existsSync(thread.file));
      assert.equal(await thread.toFront(), true, "what was said is only here, so it stays");
      chmodSync(dirname(thread.file), 0o700);
      await thread.say("four");
      assert.deepEqual(without("three", inFile(thread.file)), [...BEFORE, "four", "Going on."]);
    },
  );
});

await test("a deleted thread stays open while there is no room for its lock either", async (t) => {
  const thread = await openThread(t);
  DELETIONS["its whole folder"]!(thread);
  const full = t.mock.method(fs, "writeFileSync", () => {
    throw Object.assign(new Error("ENOSPC: injected, write"), { code: "ENOSPC" });
  });
  syncBuiltinESMExports();
  await assert.rejects(thread.say("three"), toldOf(/no room left on the disk/));
  full.mock.restore();
  syncBuiltinESMExports();
  const lock = sessionLeasePath(thread.file);
  assert.ok(!existsSync(lock), "half a lock would look like another app's");
  await thread.heartbeat();
  assert.equal(await thread.toFront(), true);
  await thread.say("four");
  assert.equal(thread.runtimes(), 1, "it was never closed");
  assert.ok(existsSync(lock));
  assert.deepEqual(inFile(thread.file).slice(0, 4), BEFORE);
  assert.deepEqual(inFile(thread.file).slice(-2), ["four", "Going on."]);
});

await test("another thread's file in its place is refused, and the model is not asked again", async (t) => {
  const thread = await openThread(t);
  const theirs = SessionManager.create(thread.root, thread.root);
  theirs.appendMessage({ role: "user", content: "Another thread", timestamp: 1 });
  renameSync(theirs.getSessionFile()!, thread.file);
  const content = readFileSync(thread.file, "utf8");
  t.mock.method(console, "warn", () => undefined);
  await assert.rejects(thread.say("three"), /another program changed its file/);
  const asked = thread.histories.get("finished");
  await assert.rejects(thread.say("four"), /another program changed its file/);
  assert.equal(thread.histories.get("finished"), asked);
  await thread.driver.closeSession(thread.ref);
  assert.equal(readFileSync(thread.file, "utf8"), content);
  await assert.rejects(thread.say("five"), /belongs to another chat now/);
  assert.equal(readFileSync(thread.file, "utf8"), content);
});

await test("the lock comes back with the thread, and is this app's", async (t) => {
  const thread = await openThread(t);
  const lock = sessionLeasePath(thread.file);
  const before = JSON.parse(readFileSync(lock, "utf8")) as { readonly token: string };
  DELETIONS["its whole folder"]!(thread);
  await thread.heartbeat();
  assert.ok(!existsSync(dirname(thread.file)), "looking after the locks brings nothing back");
  await thread.say("three");
  const now = JSON.parse(readFileSync(lock, "utf8")) as { readonly token: string };
  assert.equal(now.token, before.token);
  const other = openDriver(thread.root);
  await assert.rejects(other.driver.sendUserMessage(thread.ref, { text: "x" }), {
    code: "SESSION_LEASED",
  });
  await thread.heartbeat();
  await thread.say("four");
  assert.equal(thread.runtimes(), 1, "it was never closed");
  await thread.driver.closeSession(thread.ref);
  assert.ok(!existsSync(lock));

  await t.test("not when somebody else took it", async (t) => {
    const thread = await openThread(t);
    const lock = sessionLeasePath(thread.file);
    const theirs = readFileSync(lock, "utf8").replace(/"token": "[^"]+"/, '"token": "other-app"');
    rmSync(thread.file);
    writeFileSync(lock, theirs);
    t.mock.method(console, "warn", () => undefined);
    await assert.rejects(thread.say("three"), /another program .* has it open now/);
    assert.ok(!existsSync(thread.file));
    assert.equal(readFileSync(lock, "utf8"), theirs);
    await thread.heartbeat();
    assert.ok(!thread.isOpen(), "it is theirs now");
    assert.ok(!existsSync(thread.file));
  });

  await t.test("not when it was given back, because the app quits", async (t) => {
    const thread = await openThread(t);
    const running = thread.say("command");
    await until(() => existsSync(join(thread.root, "workspace", "command.txt")));
    rmSync(thread.file);
    thread.driver.stopSending();
    await thread.driver.stopRuns();
    await thread.driver.releaseSessionLeases();
    await running;
    assert.ok(!existsSync(sessionLeasePath(thread.file)));
    assert.deepEqual(inFile(thread.file).slice(0, 5), [...BEFORE, "command"]);
  });
});

await test("a thread that was deleted on purpose does not come back", async (t) => {
  const leave: Readonly<Record<string, (thread: Thread) => Promise<unknown>>> = {
    "it is renamed": ({ driver, ref }) => driver.renameSession(ref, "Another name"),
    "its thinking level changes": ({ driver, ref }) => driver.setSessionThinkingLevel(ref, "low"),
    "its cache was kept warm": async ({ session }) =>
      session().sessionManager.appendUsage("cache_warm", "p", "m", {} as never, undefined),
    "it is archived": ({ driver, ref }) => driver.archiveSession(ref),
    "it is archived by an agent": ({ driver, ref }) => driver.archiveSessionIfIdle(ref),
    "it is closed": ({ driver, ref }) => driver.closeSession(ref),
    "its project is removed": ({ driver, ref }) => driver.removeWorkspace(ref.workspaceId),
    "the window comes to the front": async ({ toFront }) => assert.equal(await toFront(), false),
    "the app quits": ({ driver }) => driver.releaseSessionLeases(),
  };
  for (const [where, remove] of Object.entries(DELETIONS)) {
    for (const [name, then] of Object.entries(leave)) {
      await t.test(`${where}, and ${name}`, async (t) => {
        t.mock.method(console, "warn", () => undefined);
        const thread = await openThread(t);
        remove(thread);
        await then(thread);
        await thread.heartbeat();
        await thread.driver.closeSession(thread.ref);
        // Pi can make the empty folder again when it looks for threads.
        const folder = dirname(thread.file);
        assert.deepEqual(existsSync(folder) ? readdirSync(folder) : [], []);
      });
    }
  }

  for (const name of ["its project is removed", "the window comes to the front"]) {
    await t.test(`${name} while a command of the person still runs in it`, async (t) => {
      t.mock.method(console, "warn", () => undefined);
      const thread = await openThread(t);
      const running = thread.session().executeBash("sleep 30");
      rmSync(thread.file);
      await leave[name]!(thread);
      await running;
      assert.ok(!existsSync(thread.file));
    });
  }

  await t.test("its project is removed while a reply is running", async (t) => {
    t.mock.method(console, "warn", () => undefined);
    const thread = await openThread(t);
    const running = thread.say("command").catch(() => undefined);
    await until(() => existsSync(join(thread.root, "workspace", "command.txt")));
    const { agent } = thread.session();
    rmSync(thread.file);
    await thread.driver.removeWorkspace(thread.ref.workspaceId);
    writeFileSync(join(thread.root, "workspace", "go.txt"), "");
    await Promise.race([running, agent.waitForIdle()]);
    assert.ok(!existsSync(thread.file));
  });
});
