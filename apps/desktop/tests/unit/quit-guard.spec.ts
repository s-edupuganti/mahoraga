import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { buildSync } from "esbuild";

test.skip(process.platform === "win32", "The guard is a shell of macOS and Linux");

const LONG = 600;
const STAND_STILL = "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);";

interface Stand {
  readonly app: ChildProcess;
  readonly log: string;
  readonly stack: string;
  readonly guard: () => Promise<number>;
}

/** A process that stands for the app: it starts the guard, writes down its number, and goes on. */
async function standIn(
  saving: number,
  ending: number,
  then: string,
  start = "spawn(...args)",
): Promise<Stand> {
  const folder = await mkdtemp(join(tmpdir(), "quit-guard-"));
  const log = join(folder, "log");
  const stack = join(folder, "stack");
  const guardFile = join(folder, "guard");
  buildSync({
    entryPoints: [resolve(__dirname, "../../electron/platform/quit-guard.ts")],
    outfile: join(folder, "quit-guard.cjs"),
    bundle: true,
    platform: "node",
    format: "cjs",
  });
  const code = `
    const processes = require("node:child_process");
    const { spawn } = processes;
    processes.spawn = (...args) => {
      const guard = ${start};
      require("node:fs").writeFileSync(${JSON.stringify(guardFile)}, String(guard.pid));
      return guard;
    };
    const saved = require(${JSON.stringify(join(folder, "quit-guard.cjs"))}).startQuitGuard({
      savingSeconds: ${saving}, endingSeconds: ${ending},
      logFile: ${JSON.stringify(log)}, stackFile: ${JSON.stringify(stack)},
      onError: (error) => require("node:fs").appendFileSync(${JSON.stringify(log)}, error.message),
    });
    ${then}`;
  const app = spawn(process.execPath, ["-e", code], { stdio: "ignore" });
  const guard = async () => Number(await readFile(guardFile, "utf8").catch(() => ""));
  return { app, log, stack, guard };
}

const end = async ({ app }: Stand) => {
  if (app.exitCode === null && app.signalCode === null) await once(app, "exit");
  return app.signalCode ?? app.exitCode;
};

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("an app that does not end although everything is saved is ended, and its log says so", async () => {
  const stand = await standIn(LONG, 1, `saved(); setTimeout(() => { ${STAND_STILL} }, 50);`);
  expect(await end(stand)).toBe("SIGKILL");
  expect(await readFile(stand.log, "utf8")).toMatch(
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ app\.did-not-end saved=true\n$/,
  );
  // What it waits for then is known, so nobody has to wait for the stacks.
  expect(existsSync(stand.stack)).toBe(false);
});

test("an app that stands still while it saves is ended too", async () => {
  const stand = await standIn(1, LONG, STAND_STILL);
  expect(await end(stand)).toBe("SIGKILL");
  expect(await readFile(stand.log, "utf8")).toContain("app.did-not-end saved=false");
});

test("an app that still saves, or still ends, is left alone", async () => {
  const saves = await standIn(LONG, 1, `setTimeout(() => process.exit(7), 3_000);`);
  const ends = await standIn(3, LONG, `saved(); setTimeout(() => process.exit(8), 5_000);`);
  expect(await end(saves)).toBe(7);
  expect(await end(ends)).toBe(8);
  expect(existsSync(saves.log) || existsSync(ends.log)).toBe(false);
});

test("the guard goes when the app is gone, and ends nothing else", async () => {
  for (const then of ["process.exit(0);", "saved(); setTimeout(() => process.exit(0), 50);"]) {
    const stand = await standIn(LONG, LONG, then);
    expect(await end(stand)).toBe(0);
    const guard = await stand.guard();
    expect(guard).toBeGreaterThan(0);
    await expect.poll(() => isRunning(guard), { timeout: 30_000 }).toBe(false);
    expect(existsSync(stand.log)).toBe(false);
  }
});

test("an app whose guard cannot be started goes on to save and to quit", async () => {
  // In this way Node answers when the app has no more files to open: no error, and no pipes.
  const noPipes = `Object.assign(new (require("node:events"))(), { pid: 0 })`;
  const stand = await standIn(1, 1, "saved(); setTimeout(() => process.exit(9), 50);", noPipes);
  expect(await end(stand)).toBe(9);
  expect(await readFile(stand.log, "utf8")).not.toBe("");
});
