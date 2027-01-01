import assert from "node:assert/strict";
import fs, { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import type {
  AgentSessionRuntime,
  ExtensionCommandContextActions,
} from "@earendil-works/pi-coding-agent";
import type { JsonCatalogStore } from "@pi-gui/catalogs/node";
import type { SessionRef } from "@pi-gui/session-driver";
import { createAgentSessionRuntimeWithNpmFallback } from "../dist/npm-package-fallback.js";
import { PiSdkDriver } from "../dist/pi-sdk-driver.js";
import { buildOwnLease, sessionLeasePath } from "../dist/session-lease.js";
import type { SessionHolder } from "../dist/session-saving.js";

type StreamFunction = AgentSessionRuntime["session"]["agent"]["streamFunction"];
const NOTE = "Something here could not be saved";
const provider = "full-disk-test";

const textOf = (content: unknown) =>
  typeof content === "string"
    ? content
    : (content as { text?: string }[]).map((part) => part.text ?? "").join("");

/** Real installed Pi and driver. Only the provider is scripted, and it keeps what it was told. */
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pi-gui-full-disk-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "workspace");
  const otherCwd = join(root, "other");
  for (const folder of [agentDir, cwd, otherCwd]) await mkdir(folder);
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  });
  await writeFile(join(agentDir, "auth.json"), "{}");
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({ packages: [], compaction: { enabled: false }, cacheWarming: "off" }),
  );
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        [provider]: {
          baseUrl: "http://127.0.0.1:9/never-contact",
          apiKey: "LOCAL_TEST_CANARY",
          api: "openai-completions",
          models: [{ id: "scripted", input: ["text"], contextWindow: 128000, maxTokens: 4096 }],
        },
      },
    }),
  );
  const told: string[][] = [];
  const streamFunction: StreamFunction = (model, context) => {
    // As Pi's services do, without its own note about a failed run.
    const asked = context.messages.filter(
      (message) =>
        message.role !== "system" &&
        !(message.role === "assistant" && message.stopReason === "error"),
    );
    told.push(asked.map(({ content }) => textOf(content)));
    const stream = createAssistantMessageEventStream();
    const message: AssistantMessage = {
      role: "assistant",
      content: [{ type: "text", text: `${textOf(asked.at(-1)?.content)}!` }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    };
    stream.push({ type: "start", partial: { ...message, content: [] } });
    stream.push({ type: "done", reason: "stop", message });
    return stream;
  };
  const start = () =>
    new PiSdkDriver({
      agentDir,
      catalogFilePath: join(root, "catalogs.json"),
      createAgentSessionRuntimeImpl: async (runtimeOptions) => {
        const runtime = await createAgentSessionRuntimeWithNpmFallback(runtimeOptions);
        runtime.session.agent.streamFunction = streamFunction;
        return runtime;
      },
    });
  const driver = start();
  const { ref } = await driver.createSession(
    { workspaceId: "full-disk", path: cwd },
    { initialModel: { provider, modelId: "scripted" } },
  );
  const sessions = join(agentDir, "sessions");
  const name = (await readdir(sessions, { recursive: true })).find((each) =>
    each.endsWith(".jsonl"),
  );
  return { start, driver, ref, told, file: join(sessions, name!), folders: [cwd, otherCwd] };
}

const say = (driver: PiSdkDriver, ref: SessionRef, text: string) =>
  driver.sendUserMessage(ref, { text });
const shown = async (driver: PiSdkDriver, ref: SessionRef) =>
  (await driver.getTranscript(ref)).flatMap((item) =>
    item.kind === "message" || item.kind === "custom"
      ? [item.text.startsWith(NOTE) ? NOTE : item.text]
      : [],
  );

/** As a full disk does: this much of the next entries fits, then every save fails. */
function fullDisk(t: TestContext, room: number) {
  const { appendFileSync } = fs;
  const free = () => {
    fs.appendFileSync = appendFileSync;
    syncBuiltinESMExports();
  };
  fs.appendFileSync = ((file: string, text: string) => {
    appendFileSync(file, text.slice(0, room));
    room = Math.max(0, room - text.length);
    if (room === 0) throw Object.assign(new Error("ENOSPC: no space, write"), { code: "ENOSPC" });
  }) as never;
  syncBuiltinESMExports();
  t.after(free);
  return free;
}

await test("a run on a full disk fails in plain words, and is all saved with the next message", async (t) => {
  const { start, driver, ref, told, file } = await fixture(t);
  const statuses: string[] = [];
  driver.subscribe(ref, (event) => {
    if (event.type === "sessionUpdated") statuses.push(event.snapshot.status);
  });
  await say(driver, ref, "one");
  // The message fits, half of the answer does.
  const free = fullDisk(t, 420);
  const noRoom = /^Error: There is no room left on the disk, .*yet/;
  await assert.rejects(say(driver, ref, "two"), noRoom);
  const asked = told.length;
  await assert.rejects(say(driver, ref, "two"), noRoom);
  assert.equal(told.length, asked, "the model is not asked while nothing can be saved");
  assert.equal(statuses.at(-1), "failed", "and the thread does not look busy");
  free();
  await say(driver, ref, "three");
  const all = ["one", "one!", "two", "two!", "three", "three!"];
  assert.deepEqual(await shown(driver, ref), all);
  await driver.closeSession(ref);
  assert.deepEqual(await shown(driver, ref), all);
  assert.ok(!readFileSync(file, "utf8").includes(NOTE));

  const next = start();
  await say(next, ref, "four");
  assert.deepEqual(told.at(-1), [...all, "four"]);
  await next.closeSession(ref);
});

await test("the last that is told of a turn that could not be saved is that it failed, however slow the disk is", async (t) => {
  t.mock.method(console, "warn", () => undefined);
  const { driver, ref } = await fixture(t);
  const told: string[] = [];
  driver.subscribe(ref, (event) => {
    if (event.type === "sessionUpdated") told.push(event.snapshot.status);
    if (event.type === "runFailed") told.push(event.type);
  });
  const { supervisor } = driver as unknown as {
    readonly supervisor: {
      readonly catalogs: JsonCatalogStore;
      readonly records: ReadonlyMap<string, { readonly status: string }>;
    };
  };
  const [record] = supervisor.records.values();
  // The list of threads is saved before each part of the turn is told.
  let goOn = () => {};
  const held = new Promise<void>((resolve) => (goOn = resolve));
  const list = t.mock.method(supervisor.catalogs.sessions, "upsertSession", () => held);
  list.mock.mockImplementationOnce(() => Promise.resolve(), 0);
  fullDisk(t, 420);
  const sent = assert.rejects(say(driver, ref, "one"), /^Error: There is no room left/);
  /** Whatever does not wait for the list is done after that. */
  const settle = async () => {
    for (let turn = 0; turn < 50; turn += 1) await setImmediate();
  };
  while (record!.status !== "failed") await setImmediate();
  await settle();
  assert.equal(
    told.at(-1),
    "running",
    "the driver knows of the failure, and tells what came before",
  );
  goOn();
  await sent;
  await settle();
  assert.deepEqual(told.slice(-2), ["runFailed", "failed"]);
});

await test(
  "a message that cannot be sent leaves the row of its thread as it was",
  { timeout: 60_000 },
  async (t) => {
    t.mock.method(console, "warn", () => undefined);
    const { driver, ref } = await fixture(t);
    const rows: { readonly status: string; readonly preview: string | undefined }[] = [];
    driver.subscribe(ref, (event) => {
      if (event.type === "sessionUpdated") rows.push(event.snapshot);
    });
    const { supervisor } = driver as unknown as {
      readonly supervisor: {
        readonly catalogs: JsonCatalogStore;
        readonly records: ReadonlyMap<string, Record<string, unknown>>;
      };
    };
    const { catalogs } = supervisor;
    const { sessions } = catalogs;
    const savedRow = async () => (await sessions.getSession(ref))?.previewSnippet;
    await say(driver, ref, "one");

    await t.test("its own list of threads cannot be saved", async (t) => {
      const fails = Object.assign(new Error("ENOSPC: no space, write"), { code: "ENOSPC" });
      const full = t.mock.method(sessions, "upsertSession", () => Promise.reject(fails));
      await assert.rejects(say(driver, ref, "Never sent"), fails);
      assert.deepEqual([rows.at(-1)?.status, rows.at(-1)?.preview], ["failed", "one!"]);
      full.mock.restore();
      await driver.renameSession(ref, "Another name");
      assert.deepEqual([rows.at(-1)?.preview, await savedRow()], ["one!", "one!"]);
    });

    await t.test("only a part of it could be saved, with the message", async (t) => {
      const full = t.mock.method(catalogs, "setSessionFile", () =>
        Promise.reject(new Error("full")),
      );
      await assert.rejects(say(driver, ref, "Never sent"), /full/);
      full.mock.restore();
      assert.equal((await sessions.getSession(ref))?.status, "failed");
      assert.equal(await savedRow(), "one!");
    });

    await t.test("the end of the thread is not saved yet", async (t) => {
      const free = fullDisk(t, 420);
      await assert.rejects(say(driver, ref, "two"));
      const { preview } = rows.at(-1)!;
      assert.match(preview!, /^There is no room left on the disk/);
      await assert.rejects(say(driver, ref, "Never sent"));
      assert.deepEqual([rows.at(-1)?.status, rows.at(-1)?.preview], ["failed", preview]);
      assert.equal(await savedRow(), preview);
      assert.ok(rows.every((row) => row.preview !== "Never sent"));
      free();
    });

    await t.test("Stop was pressed meanwhile, and something waited for its end", async (t) => {
      let fail: (error: Error) => void = () => undefined;
      const saving = new Promise<void>((_done, failed) => (fail = failed));
      const full = t.mock.method(sessions, "upsertSession", () => saving);
      const sending = say(driver, ref, "Never sent");
      while (full.mock.callCount() === 0) await setImmediate();
      const [record] = supervisor.records.values();
      record!.preview = "Said meanwhile";
      const stopping = driver.cancelCurrentRun(ref);
      assert.equal(await driver.reloadSessionWhenIdle(ref), "deferred");
      fail(new Error("full"));
      await assert.rejects(sending, /full/);
      await stopping;
      full.mock.restore();
      assert.equal(rows.at(-1)?.preview, "Said meanwhile");
      assert.deepEqual([record!.abortOnRunStart, record!.cancellationRequested], [false, false]);
      while (record!.reloadPending) await setImmediate();
    });
    await driver.closeSession(ref);
  },
);

await test("a lock is seen also before this app has a name for its own", async (t) => {
  const { driver, file } = await fixture(t);
  const { supervisor } = driver as unknown as {
    readonly supervisor: { self: unknown; leasesClosed: boolean; sessionHolder: SessionHolder };
  };
  supervisor.self = undefined;
  const other = { pid: process.pid, hostname: "h", token: "other-app" };
  for (const closed of [false, true]) {
    supervisor.leasesClosed = closed;
    for (const lock of [JSON.stringify(buildOwnLease(other, Date.now())), "{"]) {
      writeFileSync(sessionLeasePath(file), lock);
      assert.equal(supervisor.sessionHolder(file), "other");
    }
    rmSync(sessionLeasePath(file));
    assert.equal(supervisor.sessionHolder(file), closed ? "released" : "nobody");
  }
});

await test("closing a thread saves what its disk had no room for", async (t) => {
  const { driver, ref } = await fixture(t);
  await say(driver, ref, "one");
  const free = fullDisk(t, 420);
  await assert.rejects(say(driver, ref, "two"));
  free();
  await driver.closeSession(ref);
  assert.deepEqual(await shown(driver, ref), ["one", "one!", "two", "two!"]);
});

await test("what waits is not saved once another copy of the app holds the thread", async (t) => {
  t.mock.method(console, "warn", () => undefined);
  const { driver, ref, told, file } = await fixture(t);
  await say(driver, ref, "one");
  const free = fullDisk(t, 420);
  await assert.rejects(say(driver, ref, "two"));
  free();
  const other = { pid: process.pid, hostname: "h", token: "other-app" };
  writeFileSync(sessionLeasePath(file), JSON.stringify(buildOwnLease(other, Date.now())));
  const before = readFileSync(file, "utf8");
  const asked = told.length;
  await assert.rejects(
    say(driver, ref, "three"),
    /another program changed its file or has it open/,
  );
  assert.equal(told.length, asked, "nothing is sent that cannot be saved");
  await driver.closeSession(ref);
  assert.equal(readFileSync(file, "utf8"), before);
});

await test("a copy of a thread has its end too, or says why it cannot be made", async (t) => {
  const { driver, ref, folders } = await fixture(t);
  await say(driver, ref, "one");
  const free = fullDisk(t, 420);
  await assert.rejects(say(driver, ref, "two"));
  const answer = (await driver.getTranscript(ref)).find(
    (item) => item.kind === "message" && item.text === "two!",
  );
  const copy = (path: string) =>
    driver.forkSession(ref, {
      targetWorkspace: { workspaceId: path === folders[0] ? "full-disk" : "other", path },
      sourceMessageId: answer!.id,
      position: "after",
    });
  for (const path of folders) await assert.rejects(copy(path), /no room left on the disk/);
  free();
  for (const path of folders) {
    const { snapshot } = await copy(path);
    await driver.closeSession(snapshot.ref);
    assert.deepEqual(await shown(driver, snapshot.ref), ["one", "one!", "two", "two!"]);
  }
  await driver.closeSession(ref);
});

await test("a copy that an extension makes has the end of the thread too", async (t) => {
  const { driver, ref } = await fixture(t);
  await say(driver, ref, "one");
  const free = fullDisk(t, 420);
  await assert.rejects(say(driver, ref, "two"));
  const { supervisor } = driver as unknown as {
    readonly supervisor: {
      readonly records: ReadonlyMap<string, { readonly ref: SessionRef }>;
      createCommandContextActions(record: object): ExtensionCommandContextActions;
    };
  };
  const [record] = supervisor.records.values();
  const answer = (await driver.getTranscript(ref)).find(
    (item) => item.kind === "message" && item.text === "two!",
  );
  const { fork } = supervisor.createCommandContextActions(record!);
  await assert.rejects(fork(answer!.id, { position: "at" }), /no room left on the disk/);
  free();
  await fork(answer!.id, { position: "at" });
  assert.notEqual(record!.ref.sessionId, ref.sessionId);
  assert.deepEqual(await shown(driver, record!.ref), ["one", "one!", "two", "two!"]);
  assert.deepEqual(await shown(driver, ref), ["one", "one!", "two", "two!"]);
  await driver.closeSession(record!.ref);
});

await test("a thread whose file is gone says so, without a path", async (t) => {
  const { driver, ref, file } = await fixture(t);
  await say(driver, ref, "one");
  await driver.closeSession(ref);
  rmSync(file);
  const gone = { message: "This chat cannot be opened, because its file is gone." };
  await assert.rejects(driver.getTranscript(ref), gone);
  await assert.rejects(say(driver, ref, "two"), gone);
  // With its whole folder there is no place for its lock either.
  rmSync(dirname(file), { recursive: true });
  await assert.rejects(driver.getTranscript(ref), gone);
  await assert.rejects(say(driver, ref, "two"), gone);
});

await test("a thread whose folder may not be changed says so, without a path", async (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0) return t.skip("Uses its rights");
  const { driver, ref, file } = await fixture(t);
  await say(driver, ref, "one");
  await driver.closeSession(ref);
  chmodSync(dirname(file), 0o500);
  t.after(() => chmodSync(dirname(file), 0o700));
  await assert.rejects(say(driver, ref, "two"), {
    message: "This chat cannot go on, because its file may not be changed. Nothing in it was lost.",
  });
  chmodSync(dirname(file), 0o700);
  await say(driver, ref, "two");
  assert.deepEqual(await shown(driver, ref), ["one", "one!", "two", "two!"]);
});

await test("what waits is saved while the app quits, though its leases are gone by then", async (t) => {
  const { driver, ref } = await fixture(t);
  await say(driver, ref, "one");
  const free = fullDisk(t, 420);
  await assert.rejects(say(driver, ref, "two"));
  await driver.releaseSessionLeases();
  free();
  await driver.closeSession(ref);
  assert.deepEqual(await shown(driver, ref), ["one", "one!", "two", "two!"]);
});

await test("a thread with a gap: the person, the model and copies get all of it", async (t) => {
  const { start, driver, ref, told, file, folders } = await fixture(t);
  for (const text of ["one", "two", "three"]) await say(driver, ref, text);
  await driver.closeSession(ref);
  const damaged = readFileSync(file, "utf8")
    .split(/(?<=\n)/)
    .map((line) => (line.includes('"two!"') ? line.slice(0, 160) : line))
    .join("");
  writeFileSync(file, damaged);

  const next = start();
  const all = ["one", "one!", "two", NOTE, "three", "three!"];
  assert.deepEqual(await shown(next, ref), all, "read from the file");
  assert.equal(readFileSync(file, "utf8"), damaged);
  await say(next, ref, "four");
  assert.deepEqual(
    told.at(-1)?.map((text) => (text.startsWith(NOTE) ? NOTE : text)),
    [...all, "four"],
  );
  assert.deepEqual(await shown(next, ref), [...all, "four", "four!"], "read from the open thread");
  assert.ok(readFileSync(file, "utf8").startsWith(damaged));

  const answer = (await next.getTranscript(ref)).find(
    (item) => item.kind === "message" && item.text === "three!",
  );
  for (const path of folders) {
    const { snapshot } = await next.forkSession(ref, {
      targetWorkspace: { workspaceId: path === folders[0] ? "full-disk" : "other", path },
      sourceMessageId: answer!.id,
      position: "after",
    });
    await next.closeSession(snapshot.ref);
    assert.deepEqual(await shown(next, snapshot.ref), all, `a copy in ${path}`);
  }
  await next.closeSession(ref);
});
