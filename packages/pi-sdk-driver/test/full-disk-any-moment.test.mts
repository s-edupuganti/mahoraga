import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { UNREPORTED_OUTPUT } from "../dist/unreported-steps.js";
import { asSent, fullDisk, resultsOf } from "./fixtures/full-disk.mts";
import { openDriver } from "./fixtures/unfinished-threads.mts";

const UNKNOWN = UNREPORTED_OUTPUT.content[0].text;

/**
 * The disk is full from one entry of a run on, or only for that one. The app is killed right after
 * that or at the end, and the thread goes on with and without room.
 */
await test(
  "the app killed in a run that found no room, at every place that matters",
  { timeout: 120_000 },
  async (t) => {
    const seen = new Set<string>();
    const entries: Readonly<Record<string, (text: string) => boolean>> = {
      "the reply": (text) => text.includes('"stopReason":"toolUse"') && text.includes("first"),
      "the first result": (text) => text.includes('"toolCallId":"first"'),
      "the second result": (text) => text.includes('"toolCallId":"wrong"'),
      "the next reply": (text) =>
        text.includes('"stopReason":"toolUse"') && text.includes('"next"'),
      "the last answer": (text) => text.includes('"stopReason":"stop"'),
    };
    for (const [name, isIt] of Object.entries(entries)) {
      for (const only of [true, false]) {
        await t.test(`no room for ${name}${only ? "" : " and all after it"}`, async (t) => {
          const root = mkdtempSync(join(tmpdir(), "pi-any-moment-"));
          const app = openDriver(root);
          const ref = await app.create("a whole run");
          const file = (await app.driver.getSessionFilePath(ref))!;
          const ran = () =>
            existsSync(app.file("ran.txt")) ? readFileSync(app.file("ran.txt"), "utf8") : "";
          const now = () => ({ saved: readFileSync(file), began: ran() });
          let happened = false;
          let rightAfter: ReturnType<typeof now> | undefined;
          const disk = fullDisk(t, (text) => {
            if (happened) {
              rightAfter ??= now();
              return only ? undefined : 60;
            }
            happened = isIt(text);
            return happened ? 60 : undefined;
          });
          await app.driver.sendUserMessage(ref, { text: "a whole run" }).catch(() => undefined);
          const atTheEnd = now();
          disk.free();
          await app.driver.closeSession(ref);
          assert.ok(happened);

          for (const { saved, began } of [rightAfter ?? atTheEnd, atTheEnd]) {
            for (const stillFull of [false, true]) {
              writeFileSync(file, saved);
              rmSync(`${file}.lease`, { force: true });
              const later = openDriver(root);
              if (stillFull) {
                const full = fullDisk(t);
                await later.driver.sendUserMessage(ref, { text: "Go on" }).catch(() => undefined);
                full.free();
              }
              await later.driver.sendUserMessage(ref, { text: "And now?" });
              const told = later.histories.get("a whole run")!;
              const sent = asSent(told);
              assert.ok(!sent.includes("No result provided"));
              assert.ok(
                sent.lastIndexOf('"role":"user"') > sent.lastIndexOf('"role":"toolResult"'),
              );
              for (const { id, text } of resultsOf(told)) {
                seen.add(text === UNKNOWN ? "unknown" : "known");
                if (text !== UNKNOWN)
                  assert.ok(began.includes(id), `${id} is only told to have run if it did`);
              }
              const after = readFileSync(file);
              assert.ok(after.subarray(0, saved.length).equals(saved), "the file only grows");
              await later.driver.closeSession(ref);
              const shown = JSON.stringify(await openDriver(root).driver.getTranscript(ref));
              assert.ok(shown.includes("And now?") && !shown.includes('"status":"running"'));
            }
          }
        });
      }
    }
    assert.deepEqual([...seen].sort(), ["known", "unknown"], "both happened");
  },
);

await test(
  "what an earlier copy of a thread could not save never hides what was said since",
  { timeout: 60_000 },
  async (t) => {
    /** The app in a process of its own, to its very end. */
    const runApp = (root: string, body: string) => {
      const at = (path: string) => JSON.stringify(join(import.meta.dirname, path));
      const script = `
      import { readFileSync } from "node:fs";
      import { mock } from "node:test";
      import { fullDisk } from ${at("fixtures/full-disk.mts")};
      import { openDriver } from ${at("fixtures/unfinished-threads.mts")};
      const app = openDriver(${JSON.stringify(root)});
      const fill = (wanted) =>
        fullDisk({ mock, after: () => undefined }, (text) => (wanted(text) ? 0 : undefined)).free;
      const say = (text) => app.driver.sendUserMessage(ref, { text });
      const fails = (sending) => sending.then(() => { throw new Error("It had to fail"); }, () => undefined);
      ${body}
      process.exit(0);
    `;
      execFileSync(process.execPath, ["--input-type=module", "-e", script], {
        cwd: join(import.meta.dirname, ".."),
        stdio: ["ignore", "ignore", "pipe"],
      });
    };
    for (const [name, goesOn, answer] of [
      [
        "there was room again by then",
        `free();
      await app.driver.sendUserMessage(ref, { text: "/fresh", extensionCommandOnly: true });
      if (!readFileSync(file, "utf8").includes("Going on.")) throw new Error("It was not saved then");`,
        ["Going on."],
      ],
      // A command is not taken then, but an extension can do it by itself.
      [
        "there was still no room",
        `const { supervisor } = app.driver;
      const [record] = supervisor.records.values();
      await supervisor.createCommandContextActions(record).newSession({});
      free();`,
        [],
      ],
    ] as const) {
      await t.test(`an extension went on in another thread, and ${name}`, async () => {
        const root = mkdtempSync(join(tmpdir(), "pi-went-on-"));
        const first = openDriver(root);
        const ref = await first.create("finished");
        await first.driver.sendUserMessage(ref, { text: "finished" });
        await first.driver.closeSession(ref);
        runApp(
          root,
          `const ref = ${JSON.stringify(ref)};
        await app.driver.openSession(ref);
        const file = await app.driver.getSessionFilePath(ref);
        const free = fill((text) => text.includes("Going on."));
        await fails(say("Again"));
        ${goesOn}
        await say("The new question");`,
        );
        const shown = await openDriver(root).driver.getTranscript(ref);
        assert.deepEqual(
          shown.map((item) => ("text" in item ? item.text : item.kind)),
          ["finished", "All done.", "Again", ...answer, "The new question", "Going on."],
        );
      });
    }
  },
);
