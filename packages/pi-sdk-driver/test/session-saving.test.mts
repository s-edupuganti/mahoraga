import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { copyFileSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  closeSaving,
  hasUnsavedEntries,
  keepUnsavedEntries,
  makeReady,
  type SessionHolder,
} from "../dist/session-saving.js";
import { openSession } from "../dist/session-history.js";

const user = (text: string) => ({ role: "user" as const, content: text, timestamp: 1 });

/** A disk with this much room. As a real one, it writes what fits and then fails. */
function smallDisk(t: TestContext) {
  const real = { ...fs };
  const disk = { room: Infinity, code: "ENOSPC" };
  const write = (target: unknown, text: unknown, flag: string) => {
    const bytes = Buffer.from(String(text));
    const fits = bytes.subarray(0, disk.room);
    if (disk.code === "ENOSPC") real.writeFileSync(target as string, fits, { flag });
    disk.room -= fits.length;
    if (fits.length === bytes.length) return;
    throw Object.assign(new Error(`${disk.code}: no space left, write '/a/path'`), {
      code: disk.code,
    });
  };
  fs.appendFileSync = ((file: unknown, text: unknown) => write(file, text, "a")) as never;
  fs.writeFileSync = ((file: unknown, text: unknown) => write(file, text, "w")) as never;
  syncBuiltinESMExports();
  t.after(() => {
    fs.appendFileSync = real.appendFileSync;
    fs.writeFileSync = real.writeFileSync;
    syncBuiltinESMExports();
  });
  return disk;
}

function thread() {
  const folder = mkdtempSync(join(tmpdir(), "saving-"));
  const manager = SessionManager.create(folder, folder);
  keepUnsavedEntries(manager);
  return { folder, manager, file: manager.getSessionFile()! };
}

/** What Pi alone reads from a copy of the file, so a gap would show. */
function inFile(file: string) {
  copyFileSync(file, `${file}-copy`);
  const manager = SessionManager.open(`${file}-copy`);
  return {
    entries: manager.getEntries().length,
    texts: manager
      .buildSessionContext()
      .messages.map((message) => (message as { content: string }).content),
  };
}

const noRoom = (error: Error) => {
  assert.match(error.message, /^There is no room left on the disk, .*not saved yet/);
  assert.doesNotMatch(error.message, /\/|ENOSPC/);
  assert.equal((error.cause as NodeJS.ErrnoException).code, "ENOSPC");
  return true;
};

for (const fits of [0, 1, 60, 145]) {
  await test(`after ${fits} bytes of an entry fit, the next one saves both`, (t) => {
    const disk = smallDisk(t);
    const { manager, file } = thread();
    manager.appendMessage(user("one"));
    const before = readFileSync(file);
    disk.room = fits;
    assert.throws(() => manager.appendMessage(user("two ".repeat(50))), noRoom);
    assert.equal(readFileSync(file).length, before.length + fits);
    disk.room = Infinity;
    manager.appendMessage(user("three"));
    assert.deepEqual(inFile(file), { entries: 3, texts: ["one", "two ".repeat(50), "three"] });
    assert.deepEqual(readFileSync(file).subarray(0, before.length), before);
    manager.appendMessage(user("four"));
    assert.equal(inFile(file).entries, 4);
  });
}

await test("while the disk stays full every entry waits, and none is written twice", (t) => {
  const disk = smallDisk(t);
  const { manager, file } = thread();
  manager.appendMessage(user("one"));
  const length = readFileSync(file, "utf8").trim().split("\n").at(-1)!.length;
  const words = ["two", "three", "four", "five", "six"];
  for (const [index, word] of words.entries()) {
    // Each try has room for one of those that wait and half of the next one.
    disk.room = word === "two" ? length / 2 : length * 1.5;
    assert.throws(() => manager.appendMessage(user(word)), noRoom);
    // If the app were killed now, the file would hold the start of the thread without a gap.
    disk.room = Infinity;
    assert.deepEqual(inFile(file).texts, ["one", ...words].slice(0, index + 1));
  }
  disk.room = Infinity;
  manager.appendMessage(user("seven"));
  assert.deepEqual(inFile(file), { entries: 7, texts: ["one", ...words, "seven"] });
});

await test("an entry of which only the line's end is missing is not written twice", (t) => {
  const disk = smallDisk(t);
  const { manager, file } = thread();
  manager.appendMessage(user("one"));
  const line = readFileSync(file, "utf8").trim().split("\n").at(-1)!;
  // The next line is as long, and its parent's id takes the place of null.
  disk.room = line.length + '"12345678"'.length - "null".length;
  assert.throws(() => manager.appendMessage(user("two")), noRoom);
  disk.room = Infinity;
  manager.appendMessage(user("three"));
  assert.deepEqual(inFile(file), { entries: 3, texts: ["one", "two", "three"] });
});

await test("a thread whose very first save fails is saved whole later", (t) => {
  const disk = smallDisk(t);
  const { manager, file } = thread();
  manager.appendSessionInfo("A name");
  disk.room = 90;
  assert.throws(() => manager.appendMessage(user("one")), noRoom);
  disk.room = Infinity;
  manager.appendMessage(user("two"));
  assert.deepEqual(inFile(file), { entries: 3, texts: ["one", "two"] });
});

await test("a thread whose very first save stopped in its header is saved, also when the disk fills again", (t) => {
  const disk = smallDisk(t);
  const folder = mkdtempSync(join(tmpdir(), "saving-"));
  const manager = SessionManager.create(folder, folder);
  keepUnsavedEntries(manager, () => "us");
  disk.room = 30;
  assert.throws(() => manager.appendMessage(user("one")), noRoom);
  // Now the whole header fits, and a part of what comes after it.
  disk.room = 400;
  assert.throws(() => manager.appendMessage(user("two ".repeat(200))), noRoom);
  disk.room = Infinity;
  manager.appendMessage(user("three"));
  assert.deepEqual(inFile(manager.getSessionFile()!).texts, ["one", "two ".repeat(200), "three"]);
});

await test("a new thread that never had a file is saved when it is closed", (t) => {
  const disk = smallDisk(t);
  const { manager, file } = thread();
  const { openSync } = fs;
  fs.openSync = (() => {
    throw Object.assign(new Error("ENOSPC: no space left, open"), { code: "ENOSPC" });
  }) as never;
  syncBuiltinESMExports();
  assert.throws(() => manager.appendMessage(user("one")), noRoom);
  assert.ok(!existsSync(file));
  fs.openSync = openSync;
  syncBuiltinESMExports();
  disk.room = Infinity;
  closeSaving(manager);
  assert.deepEqual(inFile(file).texts, ["one"]);
});

await test("a file that may not be changed is said in plain words, and saved once it may", (t) => {
  const disk = smallDisk(t);
  const { manager, file } = thread();
  manager.appendMessage(user("one"));
  disk.code = "EACCES";
  disk.room = 0;
  assert.throws(
    () => manager.appendMessage(user("two")),
    /not saved yet, because its file may not be changed\.$/,
  );
  disk.room = Infinity;
  disk.code = "ENOSPC";
  manager.appendMessage(user("three"));
  assert.deepEqual(inFile(file).texts, ["one", "two", "three"]);
});

/** All of another thread's file. */
function anotherThread() {
  const { manager, file } = thread();
  manager.appendMessage(user("Another thread"));
  return readFileSync(file, "utf8");
}

await test("a new thread that got no lease on a full disk is saved while nothing else changed", async (t) => {
  for (const [name, held, change, saved] of [
    ["nothing happened", "nobody", undefined, true],
    ["it got its lease since", "us", undefined, true],
    ["another copy has it now", "other", undefined, false],
    ["something was added", "nobody", (file: string) => fs.writeFileSync(file, "x"), false],
    [
      "a file came, and it has its lease",
      "us",
      (file: string) => fs.writeFileSync(file, "x"),
      false,
    ],
    [
      "another thread was written into it, and it has its lease",
      "us",
      (file: string) => fs.writeFileSync(file, anotherThread()),
      false,
    ],
    [
      "another thread was added to it, and it has its lease",
      "us",
      (file: string) => fs.appendFileSync(file, `\n${anotherThread()}`),
      false,
    ],
  ] as const) {
    for (const room of [undefined, 0, 90]) {
      await t.test(`${name}, ${room ?? "no file and no"} bytes fit`, (t) => {
        const disk = smallDisk(t);
        let holder: ReturnType<SessionHolder> = "nobody";
        const folder = mkdtempSync(join(tmpdir(), "saving-"));
        const manager = SessionManager.create(folder, folder);
        keepUnsavedEntries(manager, () => holder);
        const file = manager.getSessionFile()!;
        const { openSync } = fs;
        if (room === undefined) {
          fs.openSync = (() => {
            throw Object.assign(new Error("ENOSPC: no space left, open"), { code: "ENOSPC" });
          }) as never;
          syncBuiltinESMExports();
        } else disk.room = room;
        assert.throws(() => manager.appendMessage(user("one")), noRoom);
        fs.openSync = openSync;
        syncBuiltinESMExports();
        disk.room = Infinity;
        holder = held;
        change?.(file);
        const before = existsSync(file) ? readFileSync(file, "utf8") : undefined;
        if (saved) {
          manager.appendMessage(user("two"));
          assert.deepEqual(inFile(file).texts, ["one", "two"]);
        } else {
          assert.throws(
            () => manager.appendMessage(user("two")),
            /another program changed its file/,
          );
          assert.equal(existsSync(file) ? readFileSync(file, "utf8") : undefined, before);
        }
      });
    }
  }
});

await test("another failure is passed on as it is, and saved later like the others", async (t) => {
  for (const code of ["EIO", "EMFILE", "EBUSY", "ENOENT"]) {
    for (const reads of [
      "while it can be read",
      "while it cannot be read",
      "while nothing is known of it",
    ]) {
      // When it is not there to be read either, it really is gone.
      if (code === "ENOENT" && reads !== "while it can be read") continue;
      await t.test(`${code}, ${reads}`, (t) => {
        const { manager, file } = thread();
        manager.appendMessage(user("one"));
        const { appendFileSync } = fs;
        const fails = () => {
          throw Object.assign(new Error(code), { code });
        };
        t.mock.method(fs, "appendFileSync", (target: number, text: string) => {
          appendFileSync(target, text.slice(0, 40));
          fails();
        });
        if (reads !== "while it can be read") t.mock.method(fs, "openSync", fails);
        if (reads === "while nothing is known of it") t.mock.method(fs, "statSync", fails);
        syncBuiltinESMExports();
        for (const text of ["two", "three"]) {
          assert.throws(() => manager.appendMessage(user(text)), { code });
        }
        t.mock.restoreAll();
        syncBuiltinESMExports();
        manager.appendMessage(user("four"));
        assert.deepEqual(inFile(file).texts, ["one", "two", "three", "four"]);
      });
    }
  }
});

await test("a mistake in an entry is not kept", () => {
  const { manager, file } = thread();
  manager.appendMessage(user("one"));
  const circle: Record<string, unknown> = {};
  circle.itself = circle;
  assert.throws(() => manager.appendCustomEntry("circle", circle), TypeError);
  assert.equal(hasUnsavedEntries(manager), false);
  assert.equal(inFile(file).texts.length, 1);
});

await test("closing a thread saves what waits; a disk that is still full only warns", (t) => {
  const disk = smallDisk(t);
  const warn = t.mock.method(console, "warn", () => undefined);
  const { manager, file } = thread();
  manager.appendMessage(user("one"));
  disk.room = 10;
  assert.throws(() => manager.appendMessage(user("two")), noRoom);
  disk.room = Infinity;
  closeSaving(manager);
  assert.deepEqual(inFile(file).texts, ["one", "two"]);
  disk.room = 10;
  assert.throws(() => manager.appendMessage(user("three")), noRoom);
  disk.room = 0;
  closeSaving(manager);
  assert.equal(warn.mock.callCount(), 1);
  disk.room = Infinity;
  assert.deepEqual(inFile(file).texts, ["one", "two"]);
});

/** A thread that holds half of its last message in the file, because no more than that did fit. */
function waitingThread(t: TestContext, fits = 40) {
  const disk = smallDisk(t);
  let holder: ReturnType<SessionHolder> = "us";
  const folder = mkdtempSync(join(tmpdir(), "saving-"));
  const manager = SessionManager.create(folder, folder);
  keepUnsavedEntries(manager, () => holder);
  // Longer than what is remembered of its end.
  manager.appendMessage(user("one ".repeat(2_000)));
  disk.room = fits;
  assert.throws(() => manager.appendMessage(user("two")), noRoom);
  disk.room = Infinity;
  const file = manager.getSessionFile()!;
  return {
    manager,
    file,
    hold: (now: typeof holder) => (holder = now),
    id: manager.getSessionId(),
  };
}
const CHANGED =
  /^Error: The end of this chat is not saved, because another program changed its file/;

await test("a mistake in an entry keeps no other one from being saved", (t) => {
  const disk = smallDisk(t);
  const { manager, file } = thread();
  manager.appendMessage(user("one"));
  disk.room = 10;
  assert.throws(() => manager.appendMessage(user("two")), noRoom);
  const circle: Record<string, unknown> = {};
  circle.itself = circle;
  assert.throws(() => manager.appendCustomEntry("circle", circle), TypeError);
  disk.room = Infinity;
  manager.appendMessage(user("three"));
  assert.equal(hasUnsavedEntries(manager), false);
  const inside = readFileSync(file, "utf8");
  assert.ok(inside.includes('"two"') && inside.includes('"three"'));
});

await test("what is saved after the leases are gone never follows what was said since", async (t) => {
  for (const isSame of [true, false]) {
    await t.test(isSame ? "nothing was said" : "something was said", (t) => {
      const { manager, file, hold } = waitingThread(t);
      hold("released");
      if (!isSame) {
        // On a line of its own, as the other copy of the app does it.
        fs.appendFileSync(file, `\n${JSON.stringify({ type: "message", id: "theirs" })}\n`);
      }
      const before = readFileSync(file, "utf8");
      if (isSame) manager.appendMessage(user("three"));
      else assert.throws(() => manager.appendMessage(user("three")), CHANGED);
      assert.equal(readFileSync(file, "utf8") === before, !isSame);
    });
  }
});

await test("what another program adds behind half an entry of ours is never cut", async (t) => {
  for (const fits of [0, 40]) {
    await t.test(`${fits} bytes of ours fit before that`, (t) => {
      const { manager, file } = waitingThread(t, fits);
      const half = readFileSync(file, "utf8");
      const message = user("From the terminal");
      const theirs = `${JSON.stringify({ type: "message", id: "theirs", parentId: manager.getBranch()[0]!.id, timestamp: "", message })}\n`;
      fs.appendFileSync(file, theirs);
      manager.appendMessage(user("three"));
      const now = readFileSync(file, "utf8");
      assert.ok(now.startsWith(half + theirs), "all of theirs and of ours stays where it was");
      assert.deepEqual(inFile(file).texts.slice(1), ["two", "three"]);
    });
  }
});

await test("what waited is not saved into a file that changed or was taken over meanwhile", async (t) => {
  type Thread = ReturnType<typeof waitingThread>;
  const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "none");
  const another = () => {
    const { manager, file } = thread();
    manager.appendMessage(user("Another thread"));
    return file;
  };
  const changes: readonly (readonly [string, (thread: Thread) => void])[] = [
    ["another thread was put in its place", ({ file }) => fs.renameSync(another(), file)],
    [
      "another thread was written into it",
      ({ file }) => fs.writeFileSync(file, read(another()).padEnd(20_000, " ")),
    ],
    [
      "only its first line names another thread",
      ({ file, id }) => fs.writeFileSync(file, read(file).replace(id, "x".repeat(id.length))),
    ],
    [
      "it was put back from a copy",
      ({ file }) => {
        copyFileSync(file, `${file}.copy`);
        fs.renameSync(`${file}.copy`, file);
      },
    ],
    [
      "it was written anew, as long as before",
      ({ file }) => fs.writeFileSync(file, read(file).replace(/.{40}$/s, "y".repeat(40))),
    ],
    ["it is shorter", ({ file }) => fs.writeFileSync(file, read(file).slice(0, -50))],
    ["another copy of the app holds it", ({ hold }) => hold("other")],
    ["nobody holds it", ({ hold }) => hold("nobody")],
  ];
  for (const [name, change] of changes) {
    await t.test(name, (t) => {
      const waiting = waitingThread(t);
      change(waiting);
      const before = read(waiting.file);
      for (const text of ["three", "four"]) {
        assert.throws(() => waiting.manager.appendMessage(user(text)), CHANGED);
        assert.equal(read(waiting.file), before, "nothing was written to it");
      }
    });
  }
  await t.test("it is swapped during the write", (t) => {
    const { manager, file } = waitingThread(t);
    const other = another();
    const theirs = read(other);
    const { appendFileSync } = fs;
    t.mock.method(fs, "appendFileSync", (target: number, text: string) => {
      appendFileSync(target, text);
      fs.renameSync(other, file);
    });
    syncBuiltinESMExports();
    assert.throws(() => manager.appendMessage(user("three")), CHANGED);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    assert.equal(read(file), theirs);
    assert.ok(hasUnsavedEntries(manager), "it does not count as saved");
  });
});

await test("no file stays open when it cannot be read before a late write", async (t) => {
  for (const step of ["fstatSync", "readSync"] as const) {
    await t.test(step, (t) => {
      const { manager, file } = waitingThread(t);
      const { openSync, closeSync } = fs;
      const open = new Set<number>();
      t.mock.method(fs, "openSync", (...args: Parameters<typeof openSync>) => {
        const handle = openSync(...args);
        open.add(handle);
        return handle;
      });
      t.mock.method(fs, "closeSync", (handle: number) => {
        closeSync(handle);
        open.delete(handle);
      });
      const failed = t.mock.method(fs, step, () => {
        throw Object.assign(new Error("EIO"), { code: "EIO" });
      });
      syncBuiltinESMExports();
      const before = readFileSync(file, "utf8");
      for (let time = 0; time < 5; time += 1) {
        assert.throws(() => manager.appendMessage(user(`more ${time}`)), { code: "EIO" });
      }
      assert.equal(open.size, 0);
      assert.ok(failed.mock.callCount() >= 5);
      t.mock.restoreAll();
      syncBuiltinESMExports();
      assert.equal(readFileSync(file, "utf8"), before);
      manager.appendMessage(user("three"));
      const { texts } = inFile(file);
      assert.deepEqual(texts.slice(1), [
        "two",
        ...[0, 1, 2, 3, 4].map((n) => `more ${n}`),
        "three",
      ]);
    });
  }
});

await test("what is saved late never follows what was said since, and one copy at a time can wait", (t) => {
  const disk = smallDisk(t);
  const warn = t.mock.method(console, "warn", () => undefined);
  const waits = () => {
    disk.room = Infinity;
    const { manager, file } = thread();
    manager.appendMessage(user("one"));
    disk.room = 10;
    assert.throws(() => manager.appendMessage(user("two")), noRoom);
    disk.room = Infinity;
    return { manager, file };
  };
  const old = waits();
  // Someone else goes on with the file.
  SessionManager.open(old.file).appendMessage(user("three"));
  const before = readFileSync(old.file, "utf8");
  closeSaving(old.manager);
  assert.equal(readFileSync(old.file, "utf8"), before);
  assert.equal(warn.mock.callCount(), 1);

  // The next copy in this app closes the one before, which has its last try then.
  const first = waits();
  const second = SessionManager.open(first.file);
  makeReady(second);
  assert.equal(hasUnsavedEntries(first.manager), false);
  assert.deepEqual(inFile(first.file).texts, ["one", "two"]);
});

await test("the end of the app saves what waits", () => {
  const { folder } = thread();
  const script = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { SessionManager } from "@earendil-works/pi-coding-agent";
    import { keepUnsavedEntries } from ${JSON.stringify(new URL("../dist/session-saving.js", import.meta.url).href)};
    const manager = SessionManager.create(${JSON.stringify(folder)}, ${JSON.stringify(folder)});
    keepUnsavedEntries(manager);
    const say = (content) => manager.appendMessage({ role: "user", content, timestamp: 1 });
    say("one");
    const { appendFileSync } = fs;
    fs.appendFileSync = () => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); };
    syncBuiltinESMExports();
    try { say("two"); } catch {}
    fs.appendFileSync = appendFileSync;
    syncBuiltinESMExports();
    console.log(manager.getSessionFile());
  `;
  const cwd = new URL("..", import.meta.url);
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd });
  assert.deepEqual(inFile(out.toString().trim()).texts, ["one", "two"]);
});

/** A thread in which this was said, and all of what is said in it later. */
function longThread(holder?: SessionHolder) {
  const folder = join(mkdtempSync(join(tmpdir(), "saving-")), "threads");
  const manager = SessionManager.create(folder, folder);
  keepUnsavedEntries(manager, holder);
  const said = ["one", "two ".repeat(100), "three"];
  for (const text of said) manager.appendMessage(user(text));
  return { folder, manager, file: manager.getSessionFile()!, said };
}
const DELETED = /^The file of this chat was deleted, and /;
const deleted = (error: Error) => {
  assert.match(error.message, DELETED);
  assert.doesNotMatch(error.message, /\/|[A-Z]{4}/);
  return true;
};

await test("a thread whose file was deleted is saved whole with the next message", async (t) => {
  await t.test("nothing waited", () => {
    const { manager, file, said } = longThread();
    const before = readFileSync(file, "utf8");
    fs.rmSync(file);
    manager.appendMessage(user("four"));
    manager.appendMessage(user("five"));
    assert.deepEqual(inFile(file), { entries: 5, texts: [...said, "four", "five"] });
    assert.ok(readFileSync(file, "utf8").startsWith(before), "each entry is what it was");
  });
  await t.test("its folder is gone too", () => {
    const { folder, manager, file, said } = longThread();
    fs.rmSync(folder, { recursive: true });
    manager.appendMessage(user("four"));
    assert.deepEqual(inFile(file).texts, [...said, "four"]);
  });
  await t.test("its end waited for room", (t) => {
    const { manager, file, id } = waitingThread(t);
    fs.rmSync(file);
    manager.appendMessage(user("three"));
    assert.deepEqual(inFile(file).texts.slice(1), ["two", "three"]);
    assert.equal(manager.getSessionId(), id);
    assert.equal(hasUnsavedEntries(manager), false);
  });
  await t.test("it was deleted again", () => {
    const { manager, file, said } = longThread();
    for (const text of ["four", "five"]) {
      fs.rmSync(file);
      manager.appendMessage(user(text));
      said.push(text);
      assert.deepEqual(inFile(file).texts, said);
    }
  });
  await t.test("something in it could never be saved", () => {
    const { manager, file, said } = longThread();
    const circle: Record<string, unknown> = {};
    circle.itself = circle;
    assert.throws(() => manager.appendCustomEntry("circle", circle), TypeError);
    manager.branch(manager.getEntries().at(-2)!.id);
    fs.rmSync(file);
    manager.appendMessage(user("four"));
    assert.deepEqual(inFile(file), { entries: 4, texts: [...said, "four"] });
  });
  await t.test("it had lost something before, and what is in its place comes once", async () => {
    const { manager: whole, file } = longThread();
    const [lost] = whole.getEntries().slice(1);
    const lines = readFileSync(file, "utf8").split("\n");
    fs.writeFileSync(file, lines.filter((line) => !line.includes(`"id":"${lost!.id}"`)).join("\n"));
    const manager = await openSession(file, () => undefined);
    makeReady(manager);
    const texts = () =>
      manager
        .buildSessionContext()
        .messages.map((message) => "content" in message && message.content);
    const shown = texts();
    assert.equal(shown.length, 3);
    fs.rmSync(file);
    manager.appendMessage(user("four"));
    assert.deepEqual(inFile(file), { entries: 4, texts: [...shown, "four"] });
    // To what was lost, too.
    manager.appendLabelChange(lost!.id, "Here");
    assert.equal(inFile(file).entries, 5);
  });
});

await test("a deleted thread waits whole until there is room for it", async (t) => {
  const { size } = (() => {
    const { file } = longThread();
    return fs.statSync(file);
  })();
  for (const room of [undefined, 0, 30, 200, 400, size - 20, size + 20]) {
    await t.test(`${room ?? "no file and no"} bytes of it fit`, (t) => {
      const disk = smallDisk(t);
      const { manager, file, said } = longThread();
      fs.rmSync(file);
      const { openSync } = fs;
      const noFile = () => {
        throw Object.assign(new Error("ENOSPC: no space left, open"), { code: "ENOSPC" });
      };
      if (room === undefined) {
        fs.openSync = noFile as never;
        syncBuiltinESMExports();
      }
      const isStart = () => {
        // If the app were killed now, the file would hold the start of the thread without a gap.
        if (!existsSync(file) || !/^\{"type":"session".*\}\n/m.test(readFileSync(file, "utf8")))
          return;
        const { texts } = inFile(file);
        assert.deepEqual(texts, said.slice(0, texts.length));
      };
      for (const [text, fits] of [
        ["four", room ?? 0],
        ["five", 5],
      ] as const) {
        said.push(text);
        disk.room = fits;
        assert.throws(() => manager.appendMessage(user(text)), deleted);
        assert.ok(hasUnsavedEntries(manager));
        disk.room = Infinity;
        isStart();
      }
      fs.openSync = openSync;
      syncBuiltinESMExports();
      manager.appendMessage(user("six"));
      assert.deepEqual(inFile(file), { entries: 6, texts: [...said, "six"] });
      assert.equal(hasUnsavedEntries(manager), false);
      // From now on it is a file like any other.
      disk.room = 0;
      for (const text of ["seven", "eight"]) {
        assert.throws(() => manager.appendMessage(user(text)), noRoom);
      }
    });
  }
});

await test("what was said after the deletion is saved when the thread is closed, if there is room by then", (t) => {
  const disk = smallDisk(t);
  const { folder, manager, file, said } = longThread();
  fs.rmSync(folder, { recursive: true });
  disk.room = 0;
  assert.throws(() => manager.appendMessage(user("four")), deleted);
  disk.room = Infinity;
  fs.rmSync(folder, { recursive: true });
  t.mock.method(console, "warn", () => undefined);
  closeSaving(manager);
  assert.ok(!existsSync(file), "but not when it was deleted once more");

  const other = longThread();
  fs.rmSync(other.file);
  disk.room = 300;
  assert.throws(() => other.manager.appendMessage(user("four")), deleted);
  disk.room = Infinity;
  closeSaving(other.manager);
  assert.deepEqual(inFile(other.file).texts, [...said, "four"]);
});

await test("that no new file can be made is said in plain words, whatever the reason", async (t) => {
  for (const code of ["EACCES", "EROFS", "EIO", "ENAMETOOLONG"]) {
    for (const step of ["openSync", "mkdirSync"] as const) {
      await t.test(`${code}, ${step}`, (t) => {
        const { folder, manager, file, said } = longThread();
        fs.rmSync(folder, { recursive: true });
        t.mock.method(fs, step, () => {
          throw Object.assign(new Error(`${code}: '/a/path'`), { code });
        });
        syncBuiltinESMExports();
        assert.throws(
          () => manager.appendMessage(user("four")),
          (error: Error) => {
            assert.match(error.message, /no new one can be made/);
            return deleted(error);
          },
        );
        t.mock.restoreAll();
        syncBuiltinESMExports();
        manager.appendMessage(user("five"));
        assert.deepEqual(inFile(file).texts, [...said, "four", "five"]);
      });
    }
  }
});

await test("a file that came in place of a deleted one is left as it is", async (t) => {
  const theirs = anotherThread();
  const [, ...headless] = theirs.split("\n");
  for (const [name, content] of [
    ["another thread's", theirs],
    ["one without a start", headless.join("\n")],
    ["an empty one", ""],
  ] as const) {
    await t.test(`${name}, before anything is said`, () => {
      const { manager, file, said } = longThread();
      fs.rmSync(file);
      fs.writeFileSync(file, content);
      for (const text of ["four", "five"]) {
        assert.throws(() => manager.appendMessage(user(text)), CHANGED);
        assert.equal(readFileSync(file, "utf8"), content);
      }
      fs.rmSync(file);
      manager.appendMessage(user("six"));
      assert.deepEqual(inFile(file).texts, [...said, "four", "five", "six"]);
    });
    await t.test(`${name}, while there is no room`, (t) => {
      const disk = smallDisk(t);
      const { manager, file } = longThread();
      fs.rmSync(file);
      disk.room = 50;
      assert.throws(() => manager.appendMessage(user("four")), deleted);
      disk.room = Infinity;
      fs.rmSync(file);
      fs.writeFileSync(file, content);
      assert.throws(() => manager.appendMessage(user("five")), CHANGED);
      assert.equal(readFileSync(file, "utf8"), content);
    });
    await t.test(`${name}, at the last moment`, (t) => {
      const { manager, file } = longThread();
      fs.rmSync(file);
      const { mkdirSync } = fs;
      t.mock.method(fs, "mkdirSync", (...args: Parameters<typeof mkdirSync>) => {
        fs.writeFileSync(file, content);
        return mkdirSync(...args);
      });
      syncBuiltinESMExports();
      assert.throws(() => manager.appendMessage(user("four")), CHANGED);
      t.mock.restoreAll();
      syncBuiltinESMExports();
      assert.equal(readFileSync(file, "utf8"), content);
    });
  }
});

await test("a deleted file does not come back unless something is said in the thread", async (t) => {
  /** What the app and Pi add by themselves, or what is only set. */
  const quiet = (manager: SessionManager) => {
    manager.appendUsage("cache_warm", "p", "m", {} as never, undefined);
    manager.appendModelChange("p", "m");
    manager.appendThinkingLevelChange("low");
    manager.appendSessionInfo("Another name");
    manager.appendCustomEntry("note", {});
  };
  await t.test("only then, with all that came meanwhile", () => {
    const { folder, manager, file, said } = longThread();
    fs.rmSync(folder, { recursive: true });
    quiet(manager);
    assert.ok(!existsSync(folder));
    assert.equal(hasUnsavedEntries(manager), false, "and nobody is told that something waits");
    manager.appendMessage(user("four"));
    assert.deepEqual(inFile(file), { entries: 9, texts: [...said, "four"] });
  });
  await t.test("it is closed", (t) => {
    const warn = t.mock.method(console, "warn", () => undefined);
    const { manager, file } = longThread();
    fs.rmSync(file);
    quiet(manager);
    closeSaving(manager);
    assert.equal(warn.mock.callCount(), 0);
    // Such as the end of a command that ran when the thread was removed.
    manager.appendMessage(user("four"));
    assert.ok(!existsSync(file));
    assert.equal(warn.mock.callCount(), 1);
  });
  await t.test("it is closed while its end waited for room", (t) => {
    const warn = t.mock.method(console, "warn", () => undefined);
    const { manager, file } = waitingThread(t);
    fs.rmSync(file);
    closeSaving(manager);
    assert.ok(!existsSync(file));
    assert.equal(warn.mock.callCount(), 1);
  });
});

await test("only a deleted thread asks for its lease again, and not once it is closed", (t) => {
  const disk = smallDisk(t);
  const asked: boolean[] = [];
  let isThere = true;
  const { folder, manager, file, said } = longThread((of, again = false) => {
    assert.equal(of, file);
    asked.push(again);
    if (again) {
      assert.ok(existsSync(dirname(of)), "its folder is there by then");
      isThere = true;
    }
    return isThere ? "us" : "nobody";
  });
  assert.throws(() => {
    disk.room = 0;
    manager.appendMessage(user("four"));
  }, noRoom);
  assert.ok(asked.length > 0 && !asked.includes(true));
  fs.rmSync(folder, { recursive: true });
  isThere = false;
  assert.throws(() => manager.appendMessage(user("five")), deleted);
  assert.equal(asked.at(-1), true);
  isThere = false;
  disk.room = Infinity;
  closeSaving(manager);
  assert.equal(asked.at(-1), false);
  assert.deepEqual(inFile(file).texts, [...said, "four", "five"]);
});
