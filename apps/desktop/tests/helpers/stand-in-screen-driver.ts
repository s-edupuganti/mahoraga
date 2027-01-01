import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BUILT_IN_SCREEN_TOOLS } from "../../contracts/screen-driver-tools";

/**
 * Like the real driver, it takes one command at a time and reads nothing while it works. A batch and
 * a look at a window go on until there is a file `finish` in its folder, and for a minute at most. It
 * writes down its process in `drivers` and every step in `steps`. While there is a file `slow` it
 * does not begin. It writes down its environment too, and as `browser_prepare` it starts the
 * programs it is given, in the way the real one starts a browser. While there is a file `error`,
 * every step fails with the words in it. While there is a file `replies`, each step gets the next
 * list of texts in it.
 */
const DRIVER = `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, readSync, writeSync } = require("node:fs");
const { join } = require("node:path");
const { spawn } = require("node:child_process");
const folder = FOLDER;
const note = (file, line) => appendFileSync(join(folder, file), line + "\\n");
const wait = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
const latest = Date.now() + 60_000;
let replied = 0;
const goOn = () => { if (Date.now() > latest) process.exit(3); wait(); };
note("drivers", process.pid + " " + process.ppid);
note("environment", JSON.stringify(process.env));
while (existsSync(join(folder, "slow"))) goOn();
const tools = ${JSON.stringify(BUILT_IN_SCREEN_TOOLS)};
const answers = {
  initialize: () => ({
    protocolVersion: "2025-06-18",
    capabilities: { tools: {} },
    serverInfo: { name: "stand-in", version: "1" },
  }),
  "tools/list": () => ({
    tools: tools.map((name) => ({ name, inputSchema: { type: "object", properties: {} } })),
  }),
  "tools/call": ({ name, arguments: given }) => {
    for (const { args, detached } of given?.programs ?? []) {
      spawn("/bin/sh", args, { stdio: "ignore", detached }).unref();
    }
    if (existsSync(join(folder, "error"))) {
      const text = readFileSync(join(folder, "error"), "utf8");
      return { content: [{ type: "text", text }], isError: true };
    }
    if (existsSync(join(folder, "replies"))) {
      const texts = JSON.parse(readFileSync(join(folder, "replies"), "utf8"))[replied++];
      return { content: texts.map((text) => ({ type: "text", text })) };
    }
    if (name === "run_steps" || name === "get_window_state") {
      for (let step = 1; !existsSync(join(folder, "finish")); step++) {
        note("steps", String(step));
        goOn();
      }
    }
    return { content: [{ type: "text", text: name + " is done" }] };
  },
};
const part = Buffer.alloc(65_536);
let rest = "";
for (;;) {
  const end = rest.indexOf("\\n");
  if (end < 0) {
    const length = readSync(0, part);
    if (length === 0) process.exit(0);
    rest += part.toString("latin1", 0, length);
    continue;
  }
  const { id, method, params } = JSON.parse(rest.slice(0, end));
  rest = rest.slice(end + 1);
  if (id === undefined) continue;
  writeSync(1, JSON.stringify({ jsonrpc: "2.0", id, result: answers[method](params) }) + "\\n");
}
`;

export const REFUSED_BECAUSE = "a stand-in for the helper's own reason";

/** Does what the real helper does for the driver: it goes on reading, and ends both on a cancel. */
const HELPER = `#!${process.execPath}
const { spawn } = require("node:child_process");
const { existsSync } = require("node:fs");
if (existsSync(FOLDER + "/refuse") || process.argv[2] !== "mcp") {
  console.error("mahoraga-screen: refused, because ${REFUSED_BECAUSE}");
  process.exit(77);
}
const driver = spawn(FOLDER + "/driver", [], { stdio: ["pipe", "inherit", "inherit"] });
driver.on("exit", (code) => process.exit(code ?? 1));
require("node:readline")
  .createInterface({ input: process.stdin })
  .on("line", (line) => {
    if (JSON.parse(line).method === "notifications/cancelled") process.kill(0, "SIGKILL");
    driver.stdin.write(line + "\\n");
  })
  .on("close", () => driver.stdin.end());
`;

function program(folder: string, name: string, source: string): string {
  const path = join(folder, name);
  writeFileSync(path, source.replaceAll("FOLDER", JSON.stringify(folder)));
  chmodSync(path, 0o755);
  return path;
}

export const standInDriver = (folder: string) => program(folder, "driver", DRIVER);

export function standInHelper(folder: string): string {
  standInDriver(folder);
  return program(folder, "helper", HELPER);
}

const lines = (folder: string, file: string): readonly string[] =>
  existsSync(join(folder, file))
    ? readFileSync(join(folder, file), "utf8").split("\n").filter(Boolean)
    : [];

/** The driver and the helper of every start so far. */
export const driversStarted = (folder: string): readonly (readonly number[])[] =>
  lines(folder, "drivers").map((line) => line.split(" ").map(Number));

/** What the driver of the latest start got to know of the environment. */
export const driverEnvironment = (folder: string): Readonly<Record<string, string>> =>
  JSON.parse(lines(folder, "environment").at(-1) ?? "{}") as Record<string, string>;

export const stepsDone = (folder: string): number => lines(folder, "steps").length;

export function runs(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export const stillRunning = (folder: string): readonly number[] =>
  driversStarted(folder).flat().filter(runs);

/** For the end of a test. A process that ended by itself meanwhile is no error. */
export function end(pids: readonly number[]): void {
  for (const pid of pids.filter(runs)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
}

/** For the end of a test, whatever became of it. */
export const endAll = (folder: string): void => end(driversStarted(folder).flat());
