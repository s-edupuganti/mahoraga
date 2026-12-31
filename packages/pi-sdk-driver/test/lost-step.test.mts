import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs, {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { SessionRef } from "@pi-gui/session-driver";
import { OpenRuns, openRunPath } from "../dist/open-runs.js";
import { buildOwnLease, sessionLeasePath } from "../dist/session-lease.js";
import { openDriver, threadNames } from "./fixtures/unfinished-threads.mts";

const LOST =
  "Mahoraga closed before this step reported back. It may have run in full, in part or not at all, or still be running. Check before doing it again.";
const LOST_EDIT = LOST.replace(", or still be running", "");
const CUT = "Mahoraga closed before this answer was finished. Nothing was sent again.";
const ENDED =
  "This step had ended, but Mahoraga closed before its result was saved. Check what it did before doing it again.";
const NOT_RUN = "This requested step was not run, because it had not begun when Mahoraga closed.";
const UNKNOWN = "No result was saved for this step, so it is not known whether it ran.";
const LAUNCH = { timeout: 60_000 };

type App = ReturnType<typeof openDriver>;

const textOf = (output: unknown) =>
  ((output as { content?: { text?: string }[] } | undefined)?.content ?? [])
    .map(({ text }) => text)
    .join("");

/** What the person sees after their message, one line for each row. */
async function rows({ driver }: App, ref: SessionRef) {
  const items = await driver.getTranscript(ref);
  return items.slice(1).map((item) => {
    if (item.kind === "tool") {
      const details = (item.output as { details?: { unreported?: boolean } } | undefined)?.details;
      return `${item.callId} ${details?.unreported ? "unclear" : item.status}: ${textOf(item.output).trim()}`;
    }
    return "text" in item ? `${item.kind}: ${item.text}` : item.kind;
  });
}

const EXPECTED: Readonly<Record<string, readonly string[]>> = {
  command: [`command unclear: ${LOST}`],
  "a file edit": [`edit unclear: ${LOST_EDIT}`],
  script: [`script unclear: ${LOST}`],
  // Pi saves the results of one reply together, so the quick one waited for the slow one.
  several: [`quick unclear: ${ENDED}`, `wrong unclear: ${ENDED}`, `slow unclear: ${LOST}`],
  question: [`question error: ${NOT_RUN}`],
  failed: ["failed error: no\n\n\nCommand exited with code 3", `custom: ${CUT}`],
  answer: [`custom: ${CUT}`],
  finished: ["message: All done."],
};

/** The app in a process of its own. It says so when its threads are in the middle of their work. */
const launch = (root: string, ...only: string[]) =>
  spawn(
    process.execPath,
    [join(import.meta.dirname, "fixtures/unfinished-threads.mts"), root, ...only],
    { stdio: ["ignore", "pipe", "inherit"] },
  );

await test("threads that were running when the app was killed", LAUNCH, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-lost-step-"));
  const killed = launch(root);
  t.after(() => killed.kill("SIGKILL"));
  await once(killed.stdout, "data");
  // A step that waits this long waits for a person, and only then is that written down.
  await delay(600);
  const refs = JSON.parse(readFileSync(join(root, "refs.json"), "utf8")) as Record<
    string,
    SessionRef
  >;
  const app = openDriver(root);
  const fileOf = async (name: string) => (await app.driver.getSessionFilePath(refs[name]!))!;
  const saved = new Map<string, string>();
  for (const name of threadNames) saved.set(name, readFileSync(await fileOf(name), "utf8"));
  const unchanged = async (name: string) =>
    assert.ok(readFileSync(await fileOf(name), "utf8") === saved.get(name), `${name} is as it was`);

  await t.test("nothing is added while that app is still open", async () => {
    assert.deepEqual(await rows(app, refs.command!), [`command unclear: ${UNKNOWN}`]);
    await assert.rejects(app.driver.openSession(refs.command!), { code: "SESSION_LEASED" });
    // After a long sleep its lock looks abandoned, and another copy may take the thread over.
    const lease = `${await fileOf("answer")}.lease`;
    utimesSync(lease, new Date(0), new Date(0));
    await app.driver.openSession(refs.answer!);
    assert.deepEqual(await rows(app, refs.answer!), []);
    await app.driver.closeSession(refs.answer!);
    for (const name of threadNames) await unchanged(name);
  });

  killed.kill("SIGKILL");
  await once(killed, "exit");
  // The command itself lives on, and finishes with nobody to report to.
  writeFileSync(app.file("go.txt"), "");

  for (const name of threadNames) {
    await t.test(name, async () => {
      const ref = refs[name]!;
      assert.deepEqual(await rows(app, ref), EXPECTED[name], "before it is opened");
      await unchanged(name);

      await app.driver.openSession(ref);
      assert.deepEqual(await rows(app, ref), EXPECTED[name], "once it is open");
      const now = readFileSync(await fileOf(name), "utf8");
      assert.ok(now.startsWith(saved.get(name)!), "the file only grows");
      assert.equal(app.histories.has(name), false, "nothing is sent by itself");

      await app.driver.sendUserMessage(ref, { text: "Go on" });
      const history = app.histories.get(name)!;
      assert.equal(history.at(-1)?.role, "user");
      const told = history.flatMap((message) =>
        message.role === "toolResult" ? [`${message.toolCallId}: ${textOf(message)}`] : [],
      );
      const steps = EXPECTED[name]!.filter((row) => !/^(?:custom|message):/.test(row));
      assert.equal(told.length, steps.length, "each step has one result");
      for (const [index, line] of told.entries()) {
        assert.ok(steps[index]!.endsWith(line.slice(line.indexOf(": ") + 2).trim()), line);
      }
      assert.equal(
        JSON.stringify(history).split(CUT).length - 1,
        EXPECTED[name]!.includes(`custom: ${CUT}`) ? 1 : 0,
        "the model reads the same line as the person",
      );
      await app.driver.closeSession(ref);

      const later = openDriver(root);
      const size = readFileSync(await fileOf(name), "utf8").length;
      await later.driver.openSession(ref);
      assert.equal(readFileSync(await fileOf(name), "utf8").length, size, "nothing is added again");
      await later.driver.closeSession(ref);
    });
  }

  await t.test("the step that was asked about never ran", () => {
    assert.throws(() => readFileSync(app.file("never.txt")), { code: "ENOENT" });
  });
});

await test("a step that runs in this app is never called lost", LAUNCH, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-lost-step-same-"));
  const app = openDriver(root);
  const ref = await app.start("command");
  t.after(() => app.driver.closeSession(ref));
  while (!existsSync(app.file("command.txt"))) await delay(20);
  const file = (await app.driver.getSessionFilePath(ref))!;
  const running = readFileSync(file, "utf8");
  assert.ok(existsSync(openRunPath(file)), "the run is marked");

  await app.driver.openSession(ref);
  // As when a person first looks at a thread that a schedule started.
  assert.deepEqual(await rows(app, ref), ["command running: "], "it is simply running");
  // A second reader in the same process, even one that takes the thread over.
  const other = openDriver(root);
  assert.deepEqual(await rows(other, ref), [`command unclear: ${UNKNOWN}`]);
  utimesSync(`${file}.lease`, new Date(0), new Date(0));
  await other.driver.openSession(ref);
  await other.driver.closeSession(ref);
  assert.ok(readFileSync(file, "utf8") === running, "nothing is added while it runs");

  await app.driver.closeSession(ref);
  await app.driver.openSession(ref);
  // The shell may still say that its sleep was killed.
  assert.match((await rows(app, ref))[0]!, /^command error: (.*\n)?Command aborted$/s);
  assert.ok(!readFileSync(file, "utf8").includes(LOST));
  assert.equal(existsSync(openRunPath(file)), false, "the mark goes with the run");
});

await test(
  "a thread that is opened while one of its steps runs shows how the others ended",
  LAUNCH,
  async (t) => {
    const app = openDriver(mkdtempSync(join(tmpdir(), "pi-side-by-side-")));
    const ref = await app.start("several");
    t.after(() => app.driver.closeSession(ref));
    const mark = openRunPath((await app.driver.getSessionFilePath(ref))!);
    const marked = () => (existsSync(mark) ? readFileSync(mark, "utf8") : "");
    while (!/"ended":\[("quick","wrong"|"wrong","quick")\]/.test(marked())) await delay(20);
    const [quick, wrong, slow] = await rows(app, ref);
    assert.match(quick!, /^quick success: /);
    assert.match(wrong!, /^wrong error: .*code 3/s);
    assert.equal(slow, "slow running: ");

    writeFileSync(app.file("go.txt"), "");
    while (existsSync(mark)) await delay(20);
    const after = await rows(app, ref);
    assert.deepEqual(after.slice(0, 2), [quick, wrong], "as it is saved");
    assert.match(after[2]!, /^slow success: /);
  },
);

await test(
  "a copy that wakes up leaves the mark of the one that took its thread over",
  LAUNCH,
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "pi-taken-over-"));
    const asleep = launch(root, "command");
    t.after(() => asleep.kill("SIGKILL"));
    await once(asleep.stdout, "data");
    const refs = JSON.parse(readFileSync(join(root, "refs.json"), "utf8")) as {
      command: SessionRef;
    };
    const ref = refs.command;
    const app = openDriver(root);
    const file = (await app.driver.getSessionFilePath(ref))!;
    const mark = () => readFileSync(openRunPath(file), "utf8");
    const old = mark();

    utimesSync(`${file}.lease`, new Date(0), new Date(0));
    await app.driver.openSession(ref);
    app.driver.sendUserMessage(ref, { text: "Take your time" }).catch(() => undefined);
    while (!existsSync(app.file("long.txt"))) await delay(20);
    await delay(100);
    const ours = mark();
    assert.notEqual(ours, old, "the new owner marks its run");

    // The old owner's command ends, it saves the result, gets an answer, and is closed.
    writeFileSync(app.file("go.txt"), "");
    while (!readFileSync(file, "utf8").includes("Done.")) await delay(20);
    await delay(100);
    assert.equal(mark(), ours, "after its run");
    asleep.kill("SIGTERM");
    await once(asleep, "exit");
    assert.equal(mark(), ours, "after it was closed");

    await app.driver.closeSession(ref);
    assert.equal(existsSync(openRunPath(file)), false, "the new owner removes its own");
  },
);

await test("a thread that is lost while it is reopened never starts", LAUNCH, async (t) => {
  const { open } = fsPromises;
  const taken = { pid: process.pid, hostname: "h", machineId: "this-mac", token: "other-app" };
  for (const [name, marked, change, refusal] of [
    ["taken over", false, "lease", { code: "SESSION_LEASED" }],
    ["taken over, with a lost step", true, "lease", { code: "SESSION_LEASED" }],
    ["another thread's file", false, "file", /belongs to another chat now/],
    ["another thread's file, with a lost step", true, "file", /belongs to another chat now/],
  ] as const) {
    await t.test(name, async (t) => {
      const app = openDriver(mkdtempSync(join(tmpdir(), "pi-reopen-")));
      const ref = await app.create("finished");
      await app.driver.sendUserMessage(ref, { text: "finished" });
      const file = (await app.driver.getSessionFilePath(ref))!;
      await app.driver.closeSession(ref);
      if (marked) {
        const leaf = SessionManager.open(file).getLeafId();
        const mark = { pid: 999_999, machineId: "this-mac", owner: "gone", leaf };
        writeFileSync(openRunPath(file), JSON.stringify({ ...mark, session: ref.sessionId }));
      }
      const started = app.runtimes();
      let now = "";
      const lease = JSON.stringify(buildOwnLease(taken, Date.now()));
      t.mock.method(fsPromises, "open", (async (...args: Parameters<typeof open>) => {
        const handle = await open(...args);
        if (args[0] === file && !now) {
          if (change === "lease") writeFileSync(sessionLeasePath(file), lease);
          else writeFileSync(file, readFileSync(file, "utf8").replace(ref.sessionId, "another"));
          now = readFileSync(file, "utf8");
        }
        return handle;
      }) as typeof open);
      syncBuiltinESMExports();
      t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      });
      await assert.rejects(app.driver.openSession(ref), refusal);
      assert.ok(now, "it happened");
      assert.equal(app.runtimes(), started, "no runtime was started");
      assert.equal(readFileSync(file, "utf8"), now, "nothing was written to it");
      assert.equal(existsSync(openRunPath(file)), marked);
      if (change === "lease") {
        assert.equal(readFileSync(sessionLeasePath(file), "utf8"), lease, "it stays the other's");
      }
    });
  }
});

await test("the app killed after every single write of a run", LAUNCH, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-every-write-"));
  const app = openDriver(root);
  const moments: { readonly file: string; readonly begun: string }[] = [];
  const real = { appendFileSync, copyFileSync, rmSync, writeFileSync };
  let watched: string | undefined;
  const begun = () =>
    existsSync(app.file("begun.txt")) ? readFileSync(app.file("begun.txt"), "utf8") : "";
  const watch = <T extends unknown[]>(write: (path: never, ...rest: T) => void) =>
    ((path: never, ...rest: T) => {
      write(path, ...rest);
      if (!watched || !String(path).startsWith(watched) || !existsSync(watched)) return;
      const file = join(root, `${moments.length}.jsonl`);
      real.copyFileSync(watched, file);
      if (existsSync(openRunPath(watched))) {
        real.copyFileSync(openRunPath(watched), openRunPath(file));
      }
      moments.push({ file, begun: begun() });
    }) as typeof write;
  Object.assign(fs, {
    appendFileSync: watch(real.appendFileSync as never),
    rmSync: watch(real.rmSync as never),
    writeFileSync: watch(real.writeFileSync as never),
  });
  syncBuiltinESMExports();
  const restore = () => {
    Object.assign(fs, real);
    syncBuiltinESMExports();
  };
  t.after(restore);
  const ref = await app.create("whole run");
  watched = (await app.driver.getSessionFilePath(ref))!;
  await app.driver.sendUserMessage(ref, { text: "whole run" });
  restore();
  await app.driver.closeSession(ref);
  assert.ok(moments.length > 15, `${moments.length} writes`);
  assert.equal(existsSync(openRunPath(watched)), false);

  const self = { pid: 1, hostname: "", machineId: "this-mac", token: "later" };
  const later = new OpenRuns({
    identity: async () => self,
    isPidAlive: () => false,
  });
  const messages = (thread: SessionManager) => thread.buildSessionContext().messages;
  const seen = new Set<string>();
  for (const { file, begun } of moments) {
    const saved = readFileSync(file, "utf8");
    const mark = existsSync(openRunPath(file)) ? readFileSync(openRunPath(file), "utf8") : "";
    const reading = messages(await later.read(file)).map((message) => ({
      ...message,
      timestamp: 0,
    }));
    assert.equal(readFileSync(file, "utf8"), saved, "reading saves nothing");
    writeFileSync(sessionLeasePath(file), JSON.stringify(buildOwnLease(self, 0)));
    const opened = messages(await later.settle(file, ref.sessionId));
    assert.deepEqual(
      opened.map((message) => ({ ...message, timestamp: 0 })),
      reading,
    );
    const now = readFileSync(file, "utf8");
    assert.ok(now.startsWith(saved), "the file only grows");
    await later.settle(file, ref.sessionId);
    assert.equal(readFileSync(file, "utf8"), now, "opening it again adds nothing");

    // Right after an entry its mark is one behind for a moment. Then nothing may be said.
    const last = saved.trim().split("\n").at(-1)!;
    const upToDate =
      mark !== "" && last.includes(`"id":"${(JSON.parse(mark) as { leaf: string }).leaf}"`);
    const words = opened.flatMap((message) =>
      "content" in message ? [JSON.stringify(message.content)] : [],
    );
    const complete = saved.includes("Done.");
    if (!upToDate || complete) assert.equal(now, saved);
    else assert.notEqual(now, saved);
    if (upToDate) assert.deepEqual(unanswered(opened), []);
    for (const message of opened) {
      if (message.role !== "toolResult") continue;
      const said = textOf(message);
      if (said === NOT_RUN) assert.ok(!begun.includes(message.toolCallId), message.toolCallId);
      if (said === ENDED) assert.ok(begun.includes(message.toolCallId), message.toolCallId);
      for (const word of [NOT_RUN, ENDED, LOST]) if (said === word) seen.add(word);
    }
    if (words.some((text) => text.includes(CUT))) seen.add(CUT);
  }
  assert.deepEqual([...seen].sort(), [CUT, ENDED, LOST, NOT_RUN].sort(), "all of it was said");
});

/** The steps without exactly one result right after their reply. */
function unanswered(messages: ReturnType<SessionManager["buildSessionContext"]>["messages"]) {
  let open: string[] = [];
  const wrong: string[] = [];
  for (const message of messages) {
    if (message.role === "toolResult") {
      if (!open.includes(message.toolCallId)) wrong.push(`${message.toolCallId} twice`);
      open = open.filter((id) => id !== message.toolCallId);
      continue;
    }
    wrong.push(...open);
    open =
      message.role === "assistant"
        ? message.content.flatMap((part) => (part.type === "toolCall" ? [part.id] : []))
        : [];
  }
  return [...wrong, ...open];
}
