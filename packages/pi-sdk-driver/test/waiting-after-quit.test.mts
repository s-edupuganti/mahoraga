import assert from "node:assert/strict";
import fs, {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { chmod, stat, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { SessionQueuedMessage } from "@pi-gui/session-driver";
import { openSession } from "../dist/session-history.js";
import { restoreQueue } from "../dist/session-queue-file.js";
import { fullDisk } from "./fixtures/full-disk.mts";
import { pause, setUp, until } from "./fixtures/scripted-thread.mts";

const picture = { kind: "image", mimeType: "image/png", data: "iVBORw0KGgo=", name: "a.png" };
const note = { kind: "file", mimeType: "text/plain", name: "note.txt", fsPath: "/tmp/note.txt" };

/** A thread whose model works on "Second" until `answer` is released. */
async function working(t: TestContext, extension?: ExtensionFactory) {
  const thread = await setUp(t, extension);
  assert.equal(await thread.send("First"), "sent");
  const answer = pause(t);
  thread.whenAsked(answer.here);
  const second = thread.send("Second");
  await answer.arrived;
  const { ref } = thread;
  const change = (
    then: (all: readonly SessionQueuedMessage[]) => readonly SessionQueuedMessage[],
  ) => thread.driver().changeQueuedMessages(ref, then);
  return {
    ...thread,
    second,
    answer,
    change,
    /** As when a person presses Send on one of them. */
    release: (id: string) =>
      change((all) =>
        all.map((message) => {
          const { leftOver: _leftOver, ...free } = message;
          return message.id === id ? free : message;
        }),
      ),
    /** What waits, with what is known of whether it was sent. */
    left: () =>
      (thread.snapshot()?.queuedMessages ?? []).map(({ text, leftOver }) => [text, leftOver]),
    idle: () => until(() => thread.snapshot()?.status === "idle"),
    /** Time for what must not happen. */
    rest: () => new Promise((resolve) => setTimeout(resolve, 100)),
    beside: async () => {
      const file = await thread.file();
      return readdirSync(dirname(file)).filter((name) => name.startsWith(`${basename(file)}.q`));
    },
  };
}

for (const killed of [false, true])
  await test(`what waits is there again after ${killed ? "the app was killed" : "a quit"}, and is not sent`, async (t) => {
    const thread = await working(t);
    await thread.queue("A", { id: "a" });
    await thread.change((all) => [
      ...all,
      {
        id: "b",
        mode: "followUp",
        text: "B",
        attachments: [picture, note] as SessionQueuedMessage["attachments"],
        createdAt: "then",
        updatedAt: "then",
      },
    ]);
    await thread.queue("C", { id: "c", mode: "steer" });
    await thread.restart({ killed });
    assert.deepEqual(thread.left(), [
      ["A", "notSent"],
      ["B", "notSent"],
      ["C", "notSent"],
    ]);
    const { mode } = await stat(`${await thread.file()}.queue`);
    assert.equal(mode & 0o777, 0o600, "only for this person");
    const [, b, c] = thread.snapshot()?.queuedMessages ?? [];
    assert.deepEqual(b?.attachments, [picture, note]);
    assert.equal(c?.mode, "followUp", "there is no turn any more that it could steer");
    await thread.rest();
    assert.equal(thread.asked.length, 2);
    assert.deepEqual(thread.said(), ["First", "Answer 1", "Second"]);
    assert.deepEqual(thread.notices, []);

    // Not with the next message either, and as often as the app starts.
    assert.equal(await thread.send("Third"), "sent");
    await thread.rest();
    assert.deepEqual(thread.asked.at(-1), ["First", "Second", "Third"]);
    await thread.restart({ killed });
    assert.equal(thread.left().length, 3);
  });

await test("each is sent, changed and removed when a person says so, and then does not come back", async (t) => {
  const thread = await working(t);
  for (const text of ["A", "B", "C", "D"]) await thread.queue(text, { id: text });
  // A change that was going on is over.
  await thread.hold("B");
  await thread.restart();
  await thread.release("B");
  await until(() => thread.asked.length === 3);
  await thread.idle();
  assert.deepEqual(thread.asked.at(-1), ["First", "Second", "B"]);
  assert.equal(await thread.remove("C"), true);
  assert.equal((await thread.hold("A"))?.text, "A");
  await thread.letGo("A");
  await thread.rest();
  assert.equal(thread.asked.length, 3, "looking at one is not sending it");
  await thread.queue("A, changed", { id: "A" });
  await until(() => thread.asked.length === 4);
  await thread.idle();
  assert.deepEqual(thread.asked.at(-1), ["First", "Second", "B", "A, changed"]);
  assert.deepEqual(thread.left(), [["D", "notSent"]]);
  await thread.restart();
  assert.deepEqual(thread.left(), [["D", "notSent"]]);
  await thread.remove("D");
  assert.deepEqual(await thread.beside(), []);
  await thread.restart();
  assert.deepEqual(thread.left(), []);
});

await test("a Stop keeps those that were not sent before the app closed, and those that wait now", async (t) => {
  const thread = await working(t);
  await thread.queue("A", { id: "a" });
  await thread.restart();
  const answer = pause(t);
  thread.whenAsked(answer.here);
  const third = thread.send("Third");
  await answer.arrived;
  await thread.queue("B", { id: "b" });
  const stopped = thread.stop();
  answer.release();
  await Promise.all([stopped, third]);
  const both = [
    ["A", "notSent"],
    ["B", "notSent"],
  ];
  assert.deepEqual(thread.left(), both);
  await thread.restart();
  assert.deepEqual(thread.left(), both);
});

/** What would be there after a restart, for each moment at which the thread's files were written. */
async function everyMoment(t: TestContext, file: string, asked: readonly unknown[]) {
  const moments: { readonly asked: number; readonly thread?: string; readonly queue?: string }[] =
    [];
  const folder = mkdtempSync(join(tmpdir(), "every-moment-"));
  const look = () => {
    const copy = (of: string, name: string) => {
      if (!existsSync(of)) return undefined;
      const to = join(folder, `${moments.length}${name}`);
      copyFileSync(of, to);
      return to;
    };
    moments.push({
      asked: asked.length,
      thread: copy(file, ".jsonl"),
      queue: copy(`${file}.queue`, ".jsonl.queue"),
    });
  };
  for (const name of [
    "openSync",
    "writeFileSync",
    "appendFileSync",
    "renameSync",
    "rmSync",
  ] as const) {
    const real = fs[name] as (...args: unknown[]) => unknown;
    t.mock.method(fs, name, (...args: unknown[]) => {
      look();
      try {
        return real(...args);
      } finally {
        look();
      }
    });
  }
  syncBuiltinESMExports();
  const end = () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  };
  t.after(end);
  return {
    end: async () => {
      end();
      const found = [];
      for (const each of moments) {
        if (!each.thread) continue;
        const manager = await openSession(each.thread, () => undefined);
        found.push({
          asked: each.asked,
          sent: manager
            .getEntries()
            .flatMap((entry) =>
              entry.type === "message" && entry.message.role === "user"
                ? [(entry.message.content as readonly { readonly text: string }[])[0]!.text]
                : [],
            ),
          left: restoreQueue(each.thread, manager).waiting,
        });
      }
      return found;
    },
  };
}

await test("whenever the app is killed, a message is either in its thread or waits, and never both", async (t) => {
  const thread = await working(t);
  await thread.queue("A", { id: "a" });
  await thread.queue("B", { id: "b", mode: "steer" });
  await thread.queue("C", { id: "c" });
  const moments = await everyMoment(t, await thread.file(), thread.asked);
  thread.answer.release();
  assert.equal(await thread.second, "sent");
  await until(() => thread.asked.length === 5);
  await thread.idle();
  // One that starts a turn of its own.
  await thread.queue("D", { id: "d" });
  await until(() => thread.asked.length === 6);
  await thread.idle();
  const settled = await moments.end();
  assert.ok(settled.length > 20, `${settled.length} moments`);
  for (const { asked, sent, left } of settled) {
    const texts = left.map(({ text }) => text);
    const all = [...sent, ...texts].sort();
    assert.deepEqual(all, ["A", "B", "C", ...(all.includes("D") ? ["D"] : []), "First", "Second"]);
    assert.ok(left.every(({ leftOver }) => leftOver === "notSent"));
    // What the model was asked about is in the thread.
    const known = thread.asked[asked - 1] ?? [];
    assert.deepEqual(
      known.filter((text) => !sent.includes(text)),
      [],
    );
  }
  assert.ok(settled.some(({ left }) => left.some(({ text }) => text === "D")));
  assert.deepEqual(settled.at(-1)?.left, []);
  assert.deepEqual(await thread.beside(), []);
});

await test("of two equal messages only the one that was sent is gone", async (t) => {
  const thread = await working(t);
  await thread.queue("go on", { id: "one" });
  await thread.queue("go on", { id: "two" });
  const answer = pause(t);
  thread.whenAsked(answer.here);
  thread.answer.release();
  await answer.arrived;
  await thread.restart({ killed: true });
  assert.deepEqual(
    thread.snapshot()?.queuedMessages?.map(({ id }) => id),
    ["two"],
  );
});

await test("a message that an extension or a template changes on the way is known again", async (t) => {
  const thread = await working(t, (pi) => {
    pi.on("input", ({ text }) => ({ action: "transform", text: `${text}, as Pi says it` }));
    pi.on("message_end", ({ message }) =>
      message.role === "user"
        ? { message: { role: "user" as const, content: "Something else", timestamp: 1 } }
        : undefined,
    );
  });
  await thread.queue("A", { id: "a" });
  await thread.queue("B", { id: "b" });
  const answer = pause(t);
  thread.whenAsked(answer.here);
  thread.answer.release();
  await answer.arrived;
  assert.deepEqual(thread.said().at(-1), "Something else");
  await thread.restart({ killed: true });
  assert.deepEqual(thread.left(), [["B", "notSent"]]);
});

/** Sends as the app does from a box, which it empties once the message is kept. */
const fromBox = (thread: Awaited<ReturnType<typeof setUp>>, text: string) => {
  let forget = () => {};
  const sent = thread.driver().sendUserMessage(thread.ref, {
    text,
    attachments: [picture] as SessionQueuedMessage["attachments"],
    onKept: (then) => {
      forget = then;
    },
  });
  return { sent, forget: () => forget() };
};

await test("a message that is on its way when the app is killed waits then, with its pictures", async (t) => {
  const starting = pause(t);
  let hold = false;
  const thread = await working(t, (pi) => {
    pi.on("before_agent_start", () => (hold ? starting.here() : undefined));
  });
  thread.answer.release();
  await thread.second;
  await thread.idle();
  hold = true;
  const third = fromBox(thread, "Third");
  third.sent.catch(() => undefined);
  await starting.arrived;
  await thread.restart({ killed: true });
  assert.deepEqual(thread.left(), [["Third", "notSent"]]);
  assert.deepEqual(thread.snapshot()?.queuedMessages?.[0]?.attachments, [picture]);
  assert.deepEqual(thread.said(), ["First", "Answer 1", "Second", "Answer 2"]);
  assert.equal(thread.asked.length, 2);
  // What was certain then stays so, also when the Mac itself goes down later.
  await utimes(`${await thread.file()}.queue`, 1, 1);
  await thread.restart({ killed: true });
  assert.deepEqual(thread.left(), [["Third", "notSent"]]);
});

for (const from of ["box", "queue"])
  await test(`a message from the ${from} waits when an extension's message began a turn right before it`, async (t) => {
    let speak!: () => void;
    const thread = await setUp(t, (pi) => {
      speak = () => pi.sendUserMessage("From an extension");
    });
    assert.equal(await thread.send("First"), "sent");
    const starting = pause(t);
    thread.whenSaved(async (status) => {
      if (status === "running") await starting.here();
    });
    if (from === "box") fromBox(thread, "A").sent.catch(() => undefined);
    else await thread.queue("A", { id: "a" });
    await starting.arrived;
    const answer = pause(t);
    thread.whenAsked(answer.here);
    speak();
    await answer.arrived;
    assert.deepEqual(thread.asked.at(-1), ["First", "From an extension"]);
    if (from === "queue") {
      // Pi refuses it now, so it goes back to the queue.
      starting.release();
      await until(() => thread.returned.length > 0);
      assert.deepEqual(thread.started, []);
    }
    await thread.restart({ killed: true });
    assert.deepEqual(
      thread.snapshot()?.queuedMessages?.map(({ text }) => text),
      ["A"],
    );
  });

await test("a message from the box is kept before the box is emptied, and until its thread has it", async (t) => {
  const thread = await working(t);
  thread.answer.release();
  await thread.second;
  await thread.idle();
  const file = await thread.file();
  const moments = await everyMoment(t, file, thread.asked);
  await thread.driver().sendUserMessage(thread.ref, {
    text: "Third",
    onKept: () => {
      assert.match(readFileSync(`${file}.queue`, "utf8"), /Third/);
      moments.length = 0;
    },
  });
  await thread.idle();
  const all = await moments.end();
  for (const { sent, left } of all.filter(({ left }) => left.length > 0))
    assert.equal(sent.includes("Third"), false);
  assert.ok(all.some(({ left }) => left.length === 1));
  assert.deepEqual(await thread.beside(), []);
});

await test("a message that is in the box again, or was refused, does not wait as well", async (t) => {
  const starting = pause(t);
  let hold = false;
  const thread = await working(t, (pi) => {
    pi.on("before_agent_start", () => (hold ? starting.here() : undefined));
  });
  thread.answer.release();
  await thread.second;
  await thread.idle();
  const full = fullDisk(t);
  const third = fromBox(thread, "Third");
  await assert.rejects(third.sent, /no room left on the disk/);
  // Nobody else has it until it is in the box again.
  assert.equal((await thread.beside()).length, 1);
  third.forget();
  assert.deepEqual(await thread.beside(), []);
  full.free();
  // The box could not be emptied.
  let forget = () => {};
  await assert.rejects(
    thread.driver().sendUserMessage(thread.ref, {
      text: "Third",
      onKept: (then) => {
        forget = then;
        throw new Error("no room for the box");
      },
    }),
    /no room for the box/,
  );
  forget();
  assert.deepEqual(await thread.beside(), []);
  assert.equal(thread.asked.length, 2);
  hold = true;
  const fourth = fromBox(thread, "Fourth");
  fourth.sent.catch(() => undefined);
  await starting.arrived;
  fourth.forget();
  await thread.restart();
  assert.deepEqual(thread.left(), []);
});

await test("a message that a quit stops is still kept when its box was not saved", async (t) => {
  const starting = pause(t);
  const thread = await setUp(t, (pi) => {
    pi.on("before_agent_start", ({ prompt }) =>
      prompt === "Second" ? starting.here() : undefined,
    );
  });
  assert.equal(await thread.send("First"), "sent");
  const second = fromBox(thread, "Second");
  await starting.arrived;
  thread.driver().stopSending();
  // Pi goes on until the app has saved everything, and its box cannot be saved.
  starting.release();
  await assert.rejects(second.sent, /is quitting/);
  await thread.restart();
  assert.deepEqual(
    thread.snapshot()?.queuedMessages?.map(({ text }) => text),
    ["Second"],
  );
  assert.equal(thread.asked.length, 1);
});

for (const gone of ["file", "folder"])
  await test(`a thread whose ${gone} was deleted takes a message from the box, and is there again with what waits`, async (t) => {
    const thread = await working(t);
    thread.answer.release();
    await thread.second;
    await thread.idle();
    const file = await thread.file();
    rmSync(gone === "file" ? file : dirname(file), { recursive: true });
    const answer = pause(t);
    thread.whenAsked(answer.here);
    const { sent } = fromBox(thread, "Third");
    sent.catch(() => undefined);
    await answer.arrived;
    await thread.queue("A", { id: "a" });
    await thread.restart({ killed: true });
    assert.deepEqual(thread.left(), [["A", "notSent"]]);
    const said = thread.said();
    assert.deepEqual(said.slice(0, -1), ["First", "Answer 1", "Second", "Answer 2"]);
    // Pi adds that it cannot use this picture.
    assert.match(said.at(-1)!, /^Third/);
  });

await test("an extension's new thread gets what waits, and the one that was left has it no more", async (t) => {
  const thread = await working(t, (pi) => {
    pi.registerCommand("fresh", {
      handler: async (_args, ctx) => {
        await ctx.newSession();
      },
    });
  });
  await thread.queue("A", { id: "a" });
  await thread.restart();
  const left = await thread.file();
  assert.equal(await thread.send("/fresh"), "sent");
  const now = thread.snapshot()!.ref;
  assert.notDeepEqual(now, thread.ref);
  assert.deepEqual(thread.left(), [["A", "notSent"]]);
  assert.equal(existsSync(`${left}.queue`), false);
  const file = (await thread.driver().getSessionFilePath(now))!;
  assert.match(readFileSync(`${file}.queue`, "utf8"), /"A"/);
  // Nothing was said in the new one yet, and it is there again all the same.
  await thread.restart();
  const { queuedMessages } = await thread.driver().openSession(now);
  assert.deepEqual(
    queuedMessages?.map(({ text, leftOver }) => [text, leftOver]),
    [["A", "notSent"]],
  );
  await thread.driver().closeSession(now);
});

await test("a fork has nothing that waits, and its thread keeps it", async (t) => {
  const thread = await working(t);
  await thread.queue("A", { id: "a" });
  await thread.restart();
  const { snapshot } = await thread.driver().forkSession(thread.ref, {
    targetWorkspace: thread.snapshot()!.workspace,
    userMessageIndex: 1,
    position: "before",
  });
  assert.deepEqual(snapshot.queuedMessages ?? [], []);
  assert.deepEqual(thread.left(), [["A", "notSent"]]);
  await thread.driver().closeSession(snapshot.ref);
});

await test("an archived thread keeps what waits, and Send brings it back from the archive", async (t) => {
  const thread = await working(t);
  await thread.queue("A", { id: "a" });
  await thread.queue("B", { id: "b" });
  await thread.driver().archiveSession(thread.ref);
  await thread.restart();
  assert.equal(thread.left().length, 2);
  await assert.rejects(thread.driver().archiveSessionIfIdle(thread.ref), /queued messages/);
  await thread.remove("b");
  assert.ok(thread.snapshot()?.archivedAt);
  await thread.release("a");
  assert.equal(thread.snapshot()?.archivedAt, undefined);
  await until(() => thread.asked.length === 3);
  await thread.idle();
});

await test("what waits is there again when the thread was closed and is opened again", async (t) => {
  const thread = await working(t);
  await thread.queue("A", { id: "a" });
  const closing = thread.close();
  thread.answer.release();
  await closing;
  assert.deepEqual(
    (await thread.driver().openSession(thread.ref)).queuedMessages?.map(({ text, leftOver }) => [
      text,
      leftOver,
    ]),
    [["A", "notSent"]],
  );
});

await test("a second copy of the app does not get what waits, and changes nothing of it", async (t) => {
  const thread = await working(t);
  await thread.queue("A", { id: "a" });
  const file = await thread.file();
  const lease = JSON.parse(readFileSync(`${file}.lease`, "utf8")) as object;
  // Another one has the thread by now: this copy slept too long.
  await writeFile(`${file}.lease`, JSON.stringify({ ...lease, pid: process.ppid, token: "other" }));
  const before = readFileSync(`${file}.queue`, "utf8");
  t.mock.method(console, "warn", () => undefined);
  await thread.queue("B", { id: "b" });
  await until(() => thread.notices.length > 0);
  assert.match(thread.notices[0]!, /could not be saved/);
  await assert.rejects(fromBox(thread, "C").sent, /Another copy of the app/);
  assert.equal(readFileSync(`${file}.queue`, "utf8"), before);
  await assert.rejects(thread.restart({ killed: true, inUse: true }), /is held by/);
  assert.equal(readFileSync(`${file}.queue`, "utf8"), before);
  await writeFile(`${file}.lease`, JSON.stringify(lease));
});

/** A disk on which no waiting message finds room, or no file that starts in this way. */
function noRoomForQueue(t: TestContext, start = '{"version"') {
  const real = fs.writeFileSync;
  const full = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof real>) => {
    if (String(args[1]).startsWith(start)) {
      real(args[0], String(args[1]).slice(0, 20));
      throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    }
    return real(...args);
  });
  syncBuiltinESMExports();
  t.mock.method(console, "warn", () => undefined);
  const free = () => {
    full.mock.restore();
    syncBuiltinESMExports();
  };
  t.after(free);
  return free;
}

await test("a message that cannot be kept is not sent, and why is said in plain words", async (t) => {
  const thread = await working(t);
  thread.answer.release();
  await thread.second;
  await thread.idle();
  const file = await thread.file();
  const why = async (text: string) => {
    const { sent, forget } = fromBox(thread, text);
    const message = await sent.then(
      () => "sent",
      (error: unknown) => String((error as Error).message),
    );
    forget();
    return message;
  };
  const free = noRoomForQueue(t);
  assert.equal(
    await why("Third"),
    "There is no room left on the disk, so this chat cannot go on. Make some room and try again. Nothing in it was lost.",
  );
  free();
  if (process.platform === "win32" || process.getuid?.() === 0) return;
  const folder = dirname(file);
  t.after(() => chmod(folder, 0o700));
  await chmod(folder, 0o500);
  assert.equal(
    await why("Third"),
    "This chat cannot go on, because its file may not be changed. Nothing in it was lost.",
  );
  await chmod(folder, 0o700);
  rmSync(file);
  await chmod(folder, 0o500);
  assert.match(
    await why("Third"),
    /^The file of this chat was deleted, and no new one can be made/,
  );
  assert.equal(thread.asked.length, 2);
  await chmod(folder, 0o700);
  assert.equal(await why("Third"), "sent");
});

await test("what waits stays with the thread before when an extension's new one finds no room", async (t) => {
  const thread = await working(t, (pi) => {
    pi.registerCommand("fresh", {
      handler: async (_args, ctx) => {
        await ctx.newSession();
      },
    });
  });
  await thread.queue("A", { id: "a" });
  await thread.restart();
  const left = await thread.file();
  const free = noRoomForQueue(t, '{"type":"session"');
  assert.equal(await thread.send("/fresh"), "sent");
  await until(() => thread.notices.length > 0);
  assert.match(thread.notices[0]!, /no room left on the disk.*not saved/i);
  assert.match(readFileSync(`${left}.queue`, "utf8"), /"A"/);
  free();
  // Half a file would keep Pi from making it with the first message.
  const now = thread.snapshot()!.ref;
  const file = (await thread.driver().getSessionFilePath(now))!;
  const saved = () => (existsSync(file) ? readFileSync(file, "utf8") : "");
  const third = thread.driver().sendUserMessage(now, { text: "Third" });
  await until(() => saved().includes("Third"));
  assert.equal((JSON.parse(saved().split("\n")[0]!) as { readonly type: string }).type, "session");
  await thread.driver().closeSession(now);
  await third.catch(() => undefined);
  assert.match(readFileSync(`${file}.queue`, "utf8"), /"A"/);
});

await test("on a full disk what waits is sent as usual, and the person is told that it is not saved", async (t) => {
  const thread = await working(t);
  await thread.queue("A", { id: "a" });
  const free = noRoomForQueue(t);
  await thread.queue("B", { id: "b" });
  await thread.queue("C", { id: "c" });
  await until(() => thread.notices.length > 0);
  await thread.rest();
  assert.equal(thread.notices.length, 1, "once");
  assert.match(thread.notices[0]!, /no room left on the disk.*not saved/i);
  const { queuedMessages } = await thread.driver().openSession(thread.ref);
  assert.deepEqual(
    queuedMessages?.map(({ text }) => text),
    ["A", "B", "C"],
  );
  // What was saved before is whole.
  await thread.restart({ killed: true });
  assert.deepEqual(thread.left(), [["A", "notSent"]]);
  await thread.queue("B", { id: "b" });
  await until(() => thread.asked.length === 3);
  await thread.idle();
  free();
});

await test("what found no room is saved once there is some, also when the app quits", async (t) => {
  for (const moment of ["the turn ends", "a minute passes", "the app quits"]) {
    const thread = await working(t);
    const free = noRoomForQueue(t);
    await thread.queue("A", { id: "a" });
    await thread.hold("a");
    assert.deepEqual(await thread.beside(), []);
    free();
    if (moment === "the turn ends") {
      thread.answer.release();
      await thread.second;
      await thread.idle();
    } else if (moment === "a minute passes") {
      const { supervisor } = thread.driver() as unknown as {
        readonly supervisor: { refreshHeldLeases(): Promise<void> };
      };
      await supervisor.refreshHeldLeases();
    } else thread.driver().stopSending();
    assert.deepEqual(await thread.beside(), [`${basename(await thread.file())}.queue`]);
    await thread.restart({ killed: true });
    assert.deepEqual(thread.left(), [["A", "notSent"]]);
  }
});

await test("a sent message does not come back, also when that could not be noted", async (t) => {
  const thread = await working(t);
  await thread.queue("A", { id: "a" });
  await thread.queue("B", { id: "b" });
  noRoomForQueue(t);
  const answer = pause(t);
  thread.whenAsked(answer.here);
  thread.answer.release();
  await answer.arrived;
  await thread.restart({ killed: true });
  assert.deepEqual(thread.left(), [["B", "notSent"]]);
});

await test("a message that found no room in its thread waits also after what is saved later", async (t) => {
  const thread = await working(t);
  await thread.queue("A", { id: "a" });
  let isFull = true;
  // Its thread gets all of it in the end, in a place where nobody was asked about it.
  fullDisk(t, (text) => (isFull && text.includes('"text":"A"') ? 30 : undefined));
  thread.answer.release();
  await thread.second;
  await until(() => thread.returned.length > 0);
  isFull = false;
  await thread.hold("a");
  assert.equal(await thread.send("Third"), "sent");
  assert.match(readFileSync(await thread.file(), "utf8"), /"text":"A"/);
  await thread.restart({ killed: true });
  assert.deepEqual(thread.left(), [["A", "notSent"]]);
});

for (const end of ["killed", "closed"])
  await test(`a message that Pi has but could not save waits when the thread is ${end}`, async (t) => {
    const thread = await setUp(t, (pi) => {
      pi.registerCommand("go", { handler: async () => pi.sendUserMessage("From an extension") });
    });
    assert.equal(await thread.send("First"), "sent");
    const answer = pause(t);
    thread.whenAsked(answer.here);
    // Nobody here started this turn, so nobody takes the message back out of Pi.
    await thread.send("/go");
    await answer.arrived;
    await thread.queue("A", { id: "a" });
    const full = fullDisk(t, (text) => (text.includes('"text":"A"') ? 0 : undefined));
    answer.release();
    await until(() => thread.snapshot()?.status !== "running" && thread.started.includes("A"));
    assert.equal(thread.asked.length, 2);
    if (end === "closed") await thread.close();
    full.free();
    if (end === "closed") await thread.driver().openSession(thread.ref);
    else await thread.restart({ killed: true });
    const { queuedMessages } = await thread.driver().openSession(thread.ref);
    assert.deepEqual(
      queuedMessages?.map(({ text, leftOver }) => [text, leftOver]),
      [["A", "notSent"]],
    );
  });

for (const [why, happens] of [
  [
    "the thread's file is damaged",
    (file: string) => writeFile(file, `${readFileSync(file, "utf8")}{"type":"message","id":"x`),
  ],
  // What was written last can be missing from the thread then.
  ["the Mac itself went down", (file: string) => utimes(`${file}.queue`, 1, 1)],
] as const)
  await test(`it is not claimed that a message on its way was not sent when ${why}`, async (t) => {
    const starting = pause(t);
    let hold = false;
    const thread = await working(t, (pi) => {
      pi.on("before_agent_start", () => (hold ? starting.here() : undefined));
    });
    thread.answer.release();
    await thread.second;
    await thread.idle();
    hold = true;
    fromBox(thread, "Third").sent.catch(() => undefined);
    await starting.arrived;
    await happens(await thread.file());
    await thread.restart({ killed: true });
    assert.deepEqual(thread.left(), [["Third", "unsure"]]);
    // That stays so.
    await thread.restart({ killed: true });
    assert.deepEqual(thread.left(), [["Third", "unsure"]]);
    assert.equal(thread.asked.length, 2);
  });

await test("waiting messages that cannot be read are kept in a file, and the person is told", async (t) => {
  const thread = await working(t);
  await thread.queue("A", { id: "a" });
  const file = await thread.file();
  for (const [index, text] of ["", "[{", '{"version":2,"leaving":[],"waiting":[]}'].entries()) {
    await writeFile(`${file}.queue`, text);
    await thread.restart({ killed: true });
    assert.deepEqual(thread.left(), []);
    await until(() => thread.notices.length === index + 1);
    const [name] = /[^"“”]+\.queue\.unreadable[^"“”]*/.exec(thread.notices.at(-1)!) ?? [];
    assert.equal(readFileSync(join(dirname(file), name!), "utf8"), text);
  }
  assert.equal((await thread.beside()).length, 3, "each has a name of its own");
});
