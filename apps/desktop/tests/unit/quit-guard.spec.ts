import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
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
  /** What the guard would have ended, where `NO_SIGNALS` is in front of it. */
  readonly signals: () => Promise<string>;
}

/**
 * In front of the guard's own code: it only writes down what it would end. Process 1 answers as one
 * of the same person would, for on Linux such a one can take over what an app leaves behind.
 */
const NO_SIGNALS = `
kill() {
  if [ "$1" != -0 ]; then echo "$*" >>"$SIGNALS"; elif [ "$2" != 1 ]; then builtin kill "$@"; fi
}
`;
/** Changes the guard on its way to its start. */
const withoutSignals = (more = "") =>
  `args[1][1] = ${JSON.stringify(NO_SIGNALS + more)}.replace("$SIGNALS", SIGNALS) + args[1][1]`;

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
  const signalsFile = join(folder, "signals");
  buildSync({
    entryPoints: [resolve(__dirname, "../../electron/platform/quit-guard.ts")],
    outfile: join(folder, "quit-guard.cjs"),
    bundle: true,
    platform: "node",
    format: "cjs",
  });
  const code = `
    const SIGNALS = ${JSON.stringify(signalsFile)};
    const processes = require("node:child_process");
    const { spawn } = processes;
    processes.spawn = (...args) => {
      const guard = ${start};
      require("node:fs").writeFileSync(${JSON.stringify(guardFile)}, String(guard.pid));
      return guard;
    };
    const mayEnd = require(${JSON.stringify(join(folder, "quit-guard.cjs"))}).startQuitGuard({
      savingSeconds: ${saving}, endingSeconds: ${ending},
      logFile: ${JSON.stringify(log)}, stackFile: ${JSON.stringify(stack)},
      onError: (error) => require("node:fs").appendFileSync(${JSON.stringify(log)}, error.message),
    });
    ${then}`;
  const app = spawn(process.execPath, ["-e", code], { stdio: "ignore" });
  const guard = async () => Number(await readFile(guardFile, "utf8").catch(() => ""));
  const signals = () => readFile(signalsFile, "utf8").catch(() => "");
  return { app, log, stack, guard, signals };
}

const end = async ({ app }: Stand) => {
  if (app.exitCode === null && app.signalCode === null) await once(app, "exit");
  return app.signalCode ?? app.exitCode;
};

/** The guard writes only after it has ended the app. */
const written = (file: string) => readFile(file, "utf8").catch(() => "");

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("an app that does not end although everything is saved is ended, and its log says so", async () => {
  const stand = await standIn(LONG, 1, `mayEnd(true); setTimeout(() => { ${STAND_STILL} }, 50);`);
  expect(await end(stand)).toBe("SIGKILL");
  await expect
    .poll(() => written(stand.log))
    .toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ app\.did-not-end saved=true\n$/);
  // What it waits for then is known, so nobody has to wait for the stacks.
  expect(existsSync(stand.stack)).toBe(false);
});

test("an app that stands still while it saves is ended too", async () => {
  const stand = await standIn(1, LONG, STAND_STILL);
  expect(await end(stand)).toBe("SIGKILL");
  await expect.poll(() => written(stand.log)).toContain("app.did-not-end saved=false");
});

test("an app that is done but could not save everything is ended as soon, and does not pass as saved", async () => {
  // What it says later changes nothing.
  const stand = await standIn(LONG, 1, `mayEnd(false); mayEnd(true); ${STAND_STILL}`);
  expect(await end(stand)).toBe("SIGKILL");
  await expect.poll(() => written(stand.log)).toContain("app.did-not-end saved=false");
  expect(existsSync(stand.stack)).toBe(false);
});

test("an app that still saves, or still ends, is left alone", async () => {
  const saves = await standIn(LONG, 1, `setTimeout(() => process.exit(7), 3_000);`);
  const ends = await standIn(3, LONG, `mayEnd(true); setTimeout(() => process.exit(8), 5_000);`);
  expect(await end(saves)).toBe(7);
  expect(await end(ends)).toBe(8);
  expect(existsSync(saves.log) || existsSync(ends.log)).toBe(false);
});

test("the guard goes when the app is gone, and ends nothing else", async () => {
  for (const then of ["process.exit(0);", "mayEnd(true); setTimeout(() => process.exit(0), 50);"]) {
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
  const stand = await standIn(
    1,
    1,
    "mayEnd(true); setTimeout(() => process.exit(9), 50);",
    noPipes,
  );
  expect(await end(stand)).toBe(9);
  expect(await readFile(stand.log, "utf8")).not.toBe("");
});

test("a guard that starts after its app is gone ends nothing, whoever took it over", async () => {
  // It becomes the guard only once the app is gone, so its first parent is already another one.
  const late = `(${withoutSignals()}, spawn("/bin/sh", ["-c",
    'while kill -0 "$PPID" 2>/dev/null; do sleep 0.1; done; exec "$@"', "late", args[0], ...args[1]],
    args[2]))`;
  const stand = await standIn(1, 1, "process.exit(0);", late);
  expect(await end(stand)).toBe(0);
  const guard = await stand.guard();
  await expect.poll(() => isRunning(guard), { timeout: 30_000 }).toBe(false);
  expect(await stand.signals()).toBe("");
});

test("an app that goes while its stacks are taken takes nothing else with it", async () => {
  test.skip(process.platform !== "darwin", "Only macOS comes with what takes them");
  const sample = `sample() { while builtin kill -0 "$1" 2>/dev/null; do sleep 0.1; done; }\n`;
  const start = `(${withoutSignals(sample)}, spawn(...args))`;
  const stand = await standIn(1, LONG, "setTimeout(() => process.exit(0), 3_000);", start);
  expect(await end(stand)).toBe(0);
  const guard = await stand.guard();
  await expect.poll(() => isRunning(guard), { timeout: 30_000 }).toBe(false);
  expect(await stand.signals()).toBe("");
});

test("an app is ended although neither its log nor its stacks can be written", async () => {
  // Whoever opens such a file waits until someone reads it, as on a disk that does not answer.
  const pipes = `(require("node:child_process").execFileSync("mkfifo", args[1].slice(-2)), spawn(...args))`;
  const stand = await standIn(1, LONG, STAND_STILL, pipes);
  try {
    expect(await end(stand)).toBe("SIGKILL");
  } finally {
    stand.app.kill("SIGKILL");
    // Lets go of what still waits to write.
    for (const file of [stand.log, stand.stack])
      execFileSync("/bin/sh", ["-c", 'exec 3<>"$1"; sleep 1', "read", file]);
  }
  const guard = await stand.guard();
  await expect.poll(() => isRunning(guard), { timeout: 30_000 }).toBe(false);
});

test("nothing that a person set for their own shells reaches the guard", async () => {
  const folder = await mkdtemp(join(tmpdir(), "quit-guard-"));
  const ownSettings = join(folder, "settings");
  await writeFile(ownSettings, "exit 0\n");
  const code = `process.env.BASH_ENV = ${JSON.stringify(ownSettings)}`;
  const stand = await standIn(LONG, 1, `mayEnd(true); ${STAND_STILL}`, `(${code}, spawn(...args))`);
  const late = setTimeout(() => stand.app.kill("SIGTERM"), 15_000);
  expect(await end(stand)).toBe("SIGKILL");
  clearTimeout(late);
});

test("a guard that is not given the number of the app that started it ends nothing", async () => {
  for (const number of ["", "0", "1", "-1", "app", String(process.pid)]) {
    const wrong = `args[1] = args[1].map((each) => (each === String(process.pid) ? "${number}" : each))`;
    const start = `(${withoutSignals()}, ${wrong}, spawn(...args))`;
    const stand = await standIn(1, 1, "mayEnd(true); setTimeout(() => {}, 60_000);", start);
    try {
      await expect.poll(stand.guard).toBeGreaterThan(0);
      const guard = await stand.guard();
      await expect.poll(() => isRunning(guard), { timeout: 30_000 }).toBe(false);
      expect(isRunning(stand.app.pid!)).toBe(true);
      expect(await stand.signals()).toBe("");
    } finally {
      stand.app.kill("SIGKILL");
    }
  }
});
