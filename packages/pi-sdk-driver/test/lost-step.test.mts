import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { SessionRef } from "@pi-gui/session-driver";
import { openRunPath } from "../dist/open-runs.js";
import { openDriver, threadNames } from "./fixtures/unfinished-threads.mts";

const LOST =
  "Mahoraga closed before this step reported back. It may have run in full, in part or not at all, or still be running. Check before doing it again.";
const LOST_EDIT = LOST.replace(", or still be running", "");
const CUT = "Mahoraga closed before this answer was finished. Nothing was sent again.";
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
  // Pi saves the results of one reply together, so the quick one had not reported back either.
  several: [`quick unclear: ${LOST}`, `slow unclear: ${LOST}`],
  question: [`question unclear: ${LOST}`],
  failed: ["failed error: no\n\n\nCommand exited with code 3", `custom: ${CUT}`],
  answer: [`custom: ${CUT}`],
  finished: ["message: All done."],
};

await test("threads that were running when the app was killed", LAUNCH, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-lost-step-"));
  const killed = spawn(
    process.execPath,
    [join(import.meta.dirname, "fixtures/unfinished-threads.mts"), root],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  t.after(() => killed.kill("SIGKILL"));
  await once(killed.stdout, "data");
  const refs = JSON.parse(readFileSync(join(root, "refs.json"), "utf8")) as Record<
    string,
    SessionRef
  >;
  const app = openDriver(root);
  const fileOf = async (name: string) => (await app.driver.getSessionFilePath(refs[name]!))!;
  const saved = new Map<string, string>();
  for (const name of threadNames) saved.set(name, readFileSync(await fileOf(name), "utf8"));
  const unchanged = async (name: string) =>
    assert.equal(readFileSync(await fileOf(name), "utf8"), saved.get(name), name);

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
  // A second reader in the same process, even one that takes the thread over.
  const other = openDriver(root);
  assert.deepEqual(await rows(other, ref), [`command unclear: ${UNKNOWN}`]);
  utimesSync(`${file}.lease`, new Date(0), new Date(0));
  await other.driver.openSession(ref);
  await other.driver.closeSession(ref);
  assert.equal(readFileSync(file, "utf8"), running, "nothing is added while it runs");

  await app.driver.closeSession(ref);
  await app.driver.openSession(ref);
  assert.deepEqual((await rows(app, ref))[0], "command error: Command aborted");
  assert.ok(!readFileSync(file, "utf8").includes(LOST));
  assert.equal(existsSync(openRunPath(file)), false, "the mark goes with the run");
});
