import assert from "node:assert/strict";
import fs, {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  type ExtensionCommandContextActions,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { buildOwnLease, sessionLeasePath } from "../dist/session-lease.js";
import { openHeldSession } from "../dist/session-opening.js";
import { keepUnsavedEntries } from "../dist/session-saving.js";
import { fullDisk } from "./fixtures/full-disk.mts";
import { openDriver } from "./fixtures/unfinished-threads.mts";

const US = { pid: 1, hostname: "same-name", machineId: "this-mac", token: "this-app" };
const OTHER = { ...US, pid: process.pid, token: "other-app" };
const HALF = '{"type":"message","id":"half';
const lease = (holder: typeof US) => JSON.stringify(buildOwnLease(holder, Date.now()));

/** Something that happens once, at the first look at this file while it is being opened. */
function happensWhileOpening(t: TestContext, file: string, change: () => void) {
  const { open } = fsPromises;
  let after: string | undefined;
  t.mock.method(fsPromises, "open", (async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (args[0] === file && after === undefined) {
      change();
      after = readFileSync(file, "utf8");
    }
    return handle;
  }) as typeof open);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return () => after;
}

function thread() {
  const folder = mkdtempSync(join(tmpdir(), "pi-opening-"));
  const manager = SessionManager.create(folder, folder);
  manager.appendMessage({ role: "user", content: "One", timestamp: 1 });
  const file = manager.getSessionFile()!;
  // Pi ends such a line when it opens the file, and that is a write too.
  fs.appendFileSync(file, HALF);
  writeFileSync(sessionLeasePath(file), lease(US));
  return { file, id: manager.getSessionId() };
}

await test("a thread is opened to go on with it only by its holder, and only if it is that thread", async (t) => {
  const ANOTHER = /its file belongs to another chat now/;
  const LOST = /its lock was lost/;
  const changes: readonly (readonly [string, (file: string, id: string) => void, RegExp])[] = [
    [
      "another copy holds it",
      (file) => writeFileSync(sessionLeasePath(file), lease(OTHER)),
      /held by pi-gui/,
    ],
    ["its lock is gone", (file) => rmSync(sessionLeasePath(file)), LOST],
    ["its lock cannot be read", (file) => writeFileSync(sessionLeasePath(file), "{"), LOST],
    ["another thread was put in its place", (file) => renameSync(thread().file, file), ANOTHER],
    [
      "it is a copy of it, as a fork is",
      (file, id) => writeFileSync(file, readFileSync(file, "utf8").replace(id, "a-fork")),
      ANOTHER,
    ],
  ];
  for (const [name, change, refusal] of changes) {
    await t.test(`${name} before it is opened`, async () => {
      const { file, id } = thread();
      change(file, id);
      const now = readFileSync(file, "utf8");
      await assert.rejects(openHeldSession(file, id, US), refusal);
      assert.equal(readFileSync(file, "utf8"), now, "not even a line end was added");
    });
    await t.test(`${name} while it is opened`, async (t) => {
      const { file, id } = thread();
      const now = happensWhileOpening(t, file, () => change(file, id));
      await assert.rejects(openHeldSession(file, id, US), refusal);
      assert.equal(readFileSync(file, "utf8"), now(), "not even a line end was added");
    });
  }
  await t.test("nothing happened", async () => {
    const { file, id } = thread();
    const opened = await openHeldSession(file, id, US);
    assert.equal(opened.getEntries().length, 1);
  });
});

await test("what an earlier copy could not save is saved before the file is read", async (t) => {
  const { file, id } = thread();
  const earlier = SessionManager.open(file);
  keepUnsavedEntries(earlier);
  const disk = fullDisk(t);
  const user = (content: string) => ({ role: "user" as const, content, timestamp: 1 });
  assert.throws(() => earlier.appendMessage(user("Two")));
  disk.free();
  const opened = await openHeldSession(file, id, US);
  opened.appendMessage(user("Three"));
  const { messages } = SessionManager.open(file).buildSessionContext();
  assert.deepEqual(
    messages.map((message) => "content" in message && message.content),
    ["One", "Two", "Three"],
  );
});

await test("an older thread is not brought up to date for one who does not hold it", async (t) => {
  const { file, id } = thread();
  const old = readFileSync(file, "utf8")
    .replace(/"version":\d+/, '"version":2')
    .replace(HALF, "");
  writeFileSync(file, old);
  happensWhileOpening(t, file, () => writeFileSync(sessionLeasePath(file), lease(OTHER)));
  await assert.rejects(openHeldSession(file, id, US), { code: "SESSION_LEASED" });
  assert.equal(readFileSync(file, "utf8"), old);
});

/** What an extension's command can do, as it gets it from the driver. */
function commandActions({ driver }: ReturnType<typeof openDriver>) {
  const { supervisor } = driver as unknown as {
    readonly supervisor: {
      readonly records: ReadonlyMap<string, object>;
      createCommandContextActions(record: object): ExtensionCommandContextActions;
    };
  };
  return supervisor.createCommandContextActions([...supervisor.records.values()][0]!);
}

await test("an extension that switches to an older thread on a full disk costs nothing", async (t) => {
  const app = openDriver(mkdtempSync(join(tmpdir(), "pi-switch-")));
  await app.create("finished");
  const { switchSession } = commandActions(app);
  const { file } = thread();
  rmSync(sessionLeasePath(file));
  const old = readFileSync(file, "utf8").replace(/"version":\d+/, '"version":2');
  writeFileSync(file, old);
  const { writeFileSync: write } = fs;
  const full = t.mock.method(fs, "writeFileSync", (target: unknown, ...rest: [string]) => {
    if (typeof target !== "number") return write(target as string, ...rest);
    throw Object.assign(new Error("ENOSPC: injected, write"), { code: "ENOSPC" });
  });
  syncBuiltinESMExports();
  await assert.rejects(switchSession(file), /no room left on the disk/);
  full.mock.restore();
  syncBuiltinESMExports();
  assert.equal(readFileSync(file, "utf8"), old);
  assert.ok(!existsSync(sessionLeasePath(file)), "and its lock is given back");

  await switchSession(file);
  const folder = dirname(file);
  const originals = readdirSync(folder).filter((name) => name.includes(".jsonl.v2-"));
  assert.equal(originals.length, 1);
  assert.equal(readFileSync(join(folder, originals[0]!), "utf8"), old);
  // A file that is not there yet is Pi's to make.
  assert.deepEqual(await switchSession(join(folder, "new.jsonl")), { cancelled: false });
});

await test(
  "a thread that is lost while it is reopened never starts",
  { timeout: 30_000 },
  async (t) => {
    for (const [name, refusal] of [
      ["taken over", { code: "SESSION_LEASED" }],
      ["swapped", /belongs to another chat now/],
    ] as const) {
      await t.test(name, async (t) => {
        const app = openDriver(mkdtempSync(join(tmpdir(), "pi-reopen-")));
        const ref = await app.create("finished");
        await app.driver.sendUserMessage(ref, { text: "finished" });
        const file = (await app.driver.getSessionFilePath(ref))!;
        await app.driver.closeSession(ref);
        const started = app.runtimes();
        const theirs = lease(OTHER);
        const now = happensWhileOpening(t, file, () => {
          if (name === "taken over") writeFileSync(sessionLeasePath(file), theirs);
          else writeFileSync(file, readFileSync(file, "utf8").replace(ref.sessionId, "another"));
        });
        await assert.rejects(app.driver.openSession(ref), refusal);
        assert.equal(app.runtimes(), started, "no runtime was started");
        assert.equal(readFileSync(file, "utf8"), now(), "nothing was written to it");
        const held =
          existsSync(sessionLeasePath(file)) && readFileSync(sessionLeasePath(file), "utf8");
        assert.equal(
          held,
          name === "taken over" ? theirs : false,
          "the lock is left to its holder",
        );
      });
    }
  },
);
