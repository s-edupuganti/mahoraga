import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { buildSync } from "esbuild";
import { NOTHING_KNOWN } from "../../contracts/built-in-permissions";
import {
  driversStarted,
  endAll,
  standInDriver,
  stepsDone,
  stillRunning,
} from "../helpers/stand-in-screen-driver";

/**
 * The real helper beside a stand-in for the driver, started by a stand-in for Mahoraga: Electron's
 * main program as `Mahoraga.app`, running as plain Node and signed ad hoc, as `package:dir` signs.
 * Nothing here may send the words `control` or `screen`: taken, they make macOS ask the person.
 */
test.skip(process.platform !== "darwin", "the screen helper is a macOS program");
test.describe.configure({ mode: "serial" });

const ELECTRON = resolve(__dirname, "../../../../node_modules/electron");
const ELECTRON_APP = join(ELECTRON, "dist", "Electron.app");
const HELPER = "Mahoraga Screen.app/Contents/MacOS/mahoraga-screen";
const TAKEN = { status: 0, stdout: '{"jsonrpc":"2.0","id":1,"result":{}}\n', stderr: "" };
const refused = (reason: string) => ({
  status: 77,
  stdout: "",
  stderr: `mahoraga-screen: refused, because ${reason}\n`,
});
const OTHER_PROGRAM = "the program at the other end of its connection is not Mahoraga.app";
const NO_CONNECTION = "its commands do not come over a connection from Mahoraga";

/** Only answers. Where a test needs one that works for long, it becomes that one. */
const DRIVER = `#!/bin/sh
[ -n "$STAND_IN_DRIVER" ] && exec "$STAND_IN_DRIVER"
while read -r line; do
  case "$line" in
    *'"id":2'*) echo '{"jsonrpc":"2.0","id":2,"result":{"structuredContent":{"accessibility_scope":"all_apps","screen_recording":true}}}' ;;
    *) echo '{"jsonrpc":"2.0","id":1,"result":{}}' ;;
  esac
done
`;

/** Starts a program as Mahoraga starts one, says a line, and goes when it has an answer. */
const START = `
const { spawn } = require("node:child_process");
const { command, args, connection } = JSON.parse(process.argv[2]);
const child = spawn(command, args, { stdio: [connection === "none" ? "ignore" : "pipe", "pipe", "pipe"] });
const said = { stdout: "", stderr: "" };
const limit = setTimeout(() => child.kill("SIGKILL"), 20_000);
child.stdin?.on("error", () => {});
if (connection === "gone") child.stdin.destroy();
else child.stdin?.write("hello\\n");
child.stdout.on("data", (chunk) => { said.stdout += chunk; child.stdin?.end(); });
child.stderr.on("data", (chunk) => { said.stderr += chunk; });
child.on("close", (status) => { clearTimeout(limit); console.log(JSON.stringify({ status, ...said })); });
`;

/**
 * Starts the helper and stays. It passes on what a test says, and tells what comes back. With `held`,
 * another program keeps the connection open when this one is gone.
 */
const PASS_ON = `
const { spawn } = require("node:child_process");
const { command, detached, held } = JSON.parse(process.argv[2]);
const child = spawn(command, ["mcp"], { stdio: ["pipe", "pipe", "inherit"], detached });
child.stdin.on("error", () => {});
child.stdout.pipe(process.stdout);
process.stdin.pipe(child.stdin);
setTimeout(() => process.exit(), 60_000);
if (held) spawn("/bin/sleep", ["60"], { stdio: ["ignore", "ignore", "ignore", child.stdin] });
`;

let folder: string;
let app: string;
let helper: string;

const program = (bundle: string, name: string) => join(bundle, "Contents", "MacOS", name);

function runAsNode(executable: string, args: readonly string[], env = {}): string {
  const { stdout, stderr, error } = spawnSync(executable, args, {
    encoding: "utf8",
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", ...env },
    timeout: 30_000,
    killSignal: "SIGKILL",
  });
  if (error) throw error;
  expect(stderr).toBe("");
  return stdout;
}

/** What comes of it when `starter` starts `command` with a connection to itself. */
function start(
  starter: string,
  command: string,
  args: readonly string[] = ["mcp"],
  connection: "open" | "gone" | "none" = "open",
): unknown {
  const asked = JSON.stringify({ command, args, connection });
  return JSON.parse(runAsNode(starter, [join(folder, "start.cjs"), asked]));
}

function bundle(name: string, contents: string): string {
  const outfile = join(folder, "checkout", name);
  buildSync({
    stdin: { contents, resolveDir: resolve(__dirname, "../.."), loader: "ts" },
    bundle: true,
    platform: "node",
    external: ["@earendil-works/*"],
    outfile,
  });
  return outfile;
}

interface Work {
  readonly at: string;
  readonly mahoraga: ChildProcess;
  readonly say: (message: Readonly<Record<string, unknown>>) => void;
  readonly heard: () => string;
}

/** Runs `use` while Mahoraga has a helper with a driver that reads nothing while it works. */
async function whileItWorks(
  options: { readonly detached: boolean; readonly held?: boolean },
  use: (work: Work) => Promise<void>,
): Promise<void> {
  const at = realpathSync(mkdtempSync(join(folder, "work-")));
  const asked = JSON.stringify({ command: helper, ...options });
  const mahoraga = spawn(program(app, "Mahoraga"), [join(folder, "pass-on.cjs"), asked], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", STAND_IN_DRIVER: standInDriver(at) },
    stdio: ["pipe", "pipe", "inherit"],
    detached: true,
  });
  let heard = "";
  mahoraga.stdout.on("data", (chunk) => (heard += String(chunk)));
  mahoraga.stdin.on("error", () => undefined);
  const say: Work["say"] = (message) =>
    mahoraga.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  try {
    await use({ at, mahoraga, say, heard: () => heard });
  } finally {
    try {
      // The group is this test's own: Mahoraga, and with it what holds the connection.
      if (mahoraga.pid) process.kill(-mahoraga.pid, "SIGKILL");
    } catch {
      // All of it is gone.
    }
    endAll(at);
  }
}

const call = (id: number, name: string, text = "") => ({
  id,
  method: "tools/call",
  params: { name, arguments: { text } },
});
const inAStep = (at: string) =>
  expect.poll(() => stepsDone(at), { timeout: 20_000 }).toBeGreaterThan(0);
const bothEnd = (at: string) =>
  expect.poll(() => stillRunning(at), { timeout: 20_000 }).toEqual([]);

test.beforeAll(async () => {
  test.setTimeout(300_000);
  const compiler = spawnSync("xcrun", ["--find", "swiftc"], { timeout: 20_000 });
  test.skip(compiler.status !== 0, "swiftc is not available");
  folder = realpathSync(mkdtempSync(join(tmpdir(), "screen-helper-")));
  writeFileSync(join(folder, "start.cjs"), START);
  writeFileSync(join(folder, "pass-on.cjs"), PASS_ON);
  const { buildScreenHelper, driverNotices, driverPrograms } =
    await import("../../scripts/build-screen-helper.mjs");
  for (const { archived } of [...driverPrograms, ...driverNotices]) {
    const file = join(folder, "driver", archived);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, archived.endsWith("cua-driver") ? DRIVER : "#!/bin/sh\n", { mode: 0o755 });
  }
  const archive = join(folder, "driver.tar.gz");
  execFileSync("tar", ["-czf", archive, "-C", folder, "driver"]);

  app = join(folder, "Mahoraga.app");
  helper = join(app, "Contents", "Helpers", HELPER);
  mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
  mkdirSync(join(app, "Contents", "Resources"));
  copyFileSync(program(ELECTRON_APP, "Electron"), program(app, "Mahoraga"));
  // Signing hundreds of megabytes again would only take time.
  symlinkSync(join(ELECTRON_APP, "Contents", "Frameworks"), join(app, "Contents", "Frameworks"));
  const plist = join(app, "Contents", "Info.plist");
  copyFileSync(join(ELECTRON_APP, "Contents", "Info.plist"), plist);
  execFileSync("plutil", ["-replace", "CFBundleExecutable", "-string", "Mahoraga", plist]);
  const identifier = "dev.mahoraga.desktop";
  execFileSync("plutil", ["-replace", "CFBundleIdentifier", "-string", identifier, plist]);
  mkdirSync(join(folder, "checkout", "node_modules"), { recursive: true });
  for (const used of ["electron", "@earendil-works"]) {
    symlinkSync(resolve(ELECTRON, "..", used), join(folder, "checkout", "node_modules", used));
  }

  const findDriver = () => Promise.resolve(archive);
  const inside = join(app, "Contents", "Helpers", "Mahoraga Screen.app");
  const fromSource = join(folder, "checkout", "built", "Mahoraga Screen.app");
  await Promise.all([
    buildScreenHelper({ app: inside, findDriver }),
    buildScreenHelper({ app: fromSource, findDriver, fromSource: true }),
  ]);
  execFileSync("codesign", ["--force", "--deep", "--sign", "-", app], { stdio: "pipe" });
});

test.afterAll(() => {
  if (folder) rmSync(folder, { recursive: true, force: true });
});

test("Mahoraga's own connection is taken, and only for words the helper knows", () => {
  const mahoraga = program(app, "Mahoraga");
  expect(start(mahoraga, helper)).toEqual(TAKEN);
  const usage = {
    status: 64,
    stdout: "",
    stderr:
      "mahoraga-screen: usage: mahoraga-screen mcp | request, and then control or screen on its connection\n",
  };
  for (const args of [[], ["other"], ["request"], ["request", "other"], ["mcp", "--socket"]]) {
    expect(start(mahoraga, helper, args), args.join(" ")).toEqual(usage);
  }
});

test("another program at the other end is refused, also as a copy or with Mahoraga behind it", () => {
  expect(start(process.execPath, helper)).toEqual(refused(OTHER_PROGRAM));
  expect(start(program(ELECTRON_APP, "Electron"), helper)).toEqual(refused(OTHER_PROGRAM));
  for (const word of ["request", "other"]) {
    expect(start(process.execPath, helper, [word]), word).toEqual(refused(OTHER_PROGRAM));
  }
  const copy = join(folder, "elsewhere", "Mahoraga.app");
  mkdirSync(join(folder, "elsewhere"));
  execFileSync("cp", ["-R", app, copy]);
  expect(start(program(copy, "Mahoraga"), helper)).toEqual(refused(OTHER_PROGRAM));
  // A shell that stays between them started the helper, and Mahoraga is at the other end.
  expect(start(program(app, "Mahoraga"), "/bin/sh", ["-c", `"${helper}" mcp; exit $?`])).toEqual(
    refused("the program at the other end of its connection is not the one that started it"),
  );
});

test("a standard input that is no connection to Mahoraga is refused", () => {
  const mahoraga = program(app, "Mahoraga");
  // As the agent's shell is started. With one plain command it becomes that command.
  expect(start(mahoraga, "/bin/bash", ["-c", `"${helper}" mcp`], "none")).toEqual(
    refused(NO_CONNECTION),
  );
  for (const command of [`echo hello | "${helper}" mcp`, `"${helper}" mcp < "$0"`]) {
    expect(start(mahoraga, "/bin/sh", ["-c", command, join(folder, "start.cjs")]), command).toEqual(
      refused(NO_CONNECTION),
    );
  }
});

test("without an answer from macOS the helper refuses", () => {
  const mahoraga = program(app, "Mahoraga");
  // The shell reads until the other end is gone, and only then becomes the helper.
  const later = `while read -r line; do :; done; exec "${helper}" mcp`;
  expect(start(mahoraga, "/bin/sh", ["-c", later], "gone")).toEqual(
    refused("macOS cannot say which program is at the other end of its connection"),
  );
  // Nobody can read the helper's file, so its signature and certificate stay unknown.
  const unreadable = `(version 1)(allow default)(deny file-read-data (literal "${helper}"))`;
  expect(start(mahoraga, "/usr/bin/sandbox-exec", ["-p", unreadable, helper, "mcp"])).toEqual(
    refused("macOS cannot read the helper's own signature"),
  );
});

test("an app that was changed since it was signed is refused, and so is a helper outside of it", () => {
  const mahoraga = program(app, "Mahoraga");
  const added = join(app, "Contents", "Resources", "added.txt");
  writeFileSync(added, "");
  try {
    expect(start(mahoraga, helper)).toEqual(
      refused("Mahoraga.app has been changed since it was signed"),
    );
  } finally {
    rmSync(added);
  }
  const outside = join(folder, "Mahoraga Screen.app");
  execFileSync("cp", ["-R", join(app, "Contents", "Helpers", "Mahoraga Screen.app"), outside]);
  expect(start(mahoraga, program(outside, "mahoraga-screen"))).toEqual(
    refused("it is not inside Mahoraga"),
  );
  expect(start(mahoraga, helper)).toEqual(TAKEN);
});

test("a helper built for a run from source takes commands from that checkout's Electron only", () => {
  const fromSource = join(folder, "checkout", "built", HELPER);
  const electron = program(ELECTRON_APP, "Electron");
  expect(start(electron, fromSource)).toEqual(TAKEN);
  for (const other of [process.execPath, program(app, "Mahoraga")]) {
    expect(start(other, fromSource), other).toEqual(
      refused("the program at the other end of its connection is not Electron.app"),
    );
  }
  const packed = join(folder, "Packed", "Mahoraga Screen.app");
  mkdirSync(join(folder, "Packed"));
  execFileSync("cp", ["-R", join(folder, "checkout", "built", "Mahoraga Screen.app"), packed]);
  expect(start(electron, program(packed, "mahoraga-screen"))).toEqual(
    refused("there is no Electron in the checkout around it"),
  );
});

test("setup reads the permissions through the same check, and learns why it is refused", () => {
  const reader = bundle(
    "read.cjs",
    `
      import { createHelperPermissions } from "./electron/screen-driver/permissions";
      const problems = [];
      createHelperPermissions({
        helperPath: ${JSON.stringify(helper)},
        openExternal: () => Promise.reject(new Error("not in a test")),
        onProblem: (problem) => problems.push(problem),
        timeoutMs: 20_000,
      }).readScreenPermissions().then((read) => console.log(JSON.stringify({ read, problems })));
    `,
  );
  const read = (starter: string): unknown => JSON.parse(runAsNode(starter, [reader]));
  expect(read(program(app, "Mahoraga"))).toEqual({
    read: { appControl: "all_apps", screenRecording: "on" },
    problems: [],
  });
  expect(read(process.execPath)).toEqual({
    read: { ...NOTHING_KNOWN, refused: OTHER_PROGRAM },
    problems: [`Mahoraga’s screen helper refused, because ${OTHER_PROGRAM}.`],
  });
});

test("a cancelled step ends driver and helper in the middle of it, however much waits for them", async () => {
  await whileItWorks({ detached: true }, async ({ at, mahoraga, say, heard }) => {
    // The same word in what is typed is no cancel.
    say(call(1, "type_text", '{"method":"notifications/cancelled"}'));
    await expect.poll(heard, { timeout: 20_000 }).toContain("type_text is done");
    say(call(2, "run_steps"));
    await inAStep(at);
    say(call(3, "type_text", "more than fits into the way to the driver".repeat(10_000)));
    expect(stillRunning(at)).toHaveLength(2);
    say({ method: "notifications/cancelled", params: { requestId: 2 } });
    await bothEnd(at);
    expect(mahoraga.exitCode).toBeNull();
    expect(heard()).not.toContain("run_steps is done");
  });
});

test("when Mahoraga is ended by force, driver and helper end, also while its connection stays open", async () => {
  for (const held of [false, true]) {
    await whileItWorks({ detached: true, held }, async ({ at, mahoraga, say }) => {
      say(call(1, "run_steps"));
      await inAStep(at);
      expect(stillRunning(at)).toHaveLength(2);
      mahoraga.kill("SIGKILL");
      await bothEnd(at);
    });
  }
});

test("a helper that is asked to end takes its driver along, and never Mahoraga", async () => {
  await whileItWorks({ detached: false }, async ({ at, mahoraga, say }) => {
    say(call(1, "run_steps"));
    await inAStep(at);
    const [, helperPid = 0] = driversStarted(at)[0] ?? [];
    expect(helperPid).toBeGreaterThan(1);
    process.kill(helperPid, "SIGTERM");
    await bothEnd(at);
    expect(mahoraga.exitCode ?? mahoraga.signalCode).toBeNull();
  });
});

test("Stop in a thread ends the helper and a driver that reads nothing, and the next step works", () => {
  const at = realpathSync(mkdtempSync(join(folder, "thread-")));
  const thread = bundle(
    "thread.cjs",
    `
      import { openScreenThread } from "./tests/helpers/screen-thread";
      import * as driver from "./tests/helpers/stand-in-screen-driver";
      const [at, helper] = process.argv.slice(2);
      const until = async (reached) => {
        while (!reached()) await new Promise((resolve) => setTimeout(resolve, 10));
      };
      const run = async () => {
        const thread = await openScreenThread(at, helper);
        await thread.use("start_session");
        const batch = thread.use("run_steps");
        await until(() => driver.stepsDone(at) > 0);
        await thread.session.abort();
        await batch;
        await until(() => driver.stillRunning(at).length === 0);
        await thread.use("list_windows");
        const running = driver.stillRunning(at).length;
        await thread.close();
        await until(() => driver.stillRunning(at).length === 0);
        console.log(JSON.stringify({ results: thread.results().slice(1), running }));
      };
      run().then(() => process.exit(0));
    `,
  );
  const env = { STAND_IN_DRIVER: standInDriver(at) };
  try {
    expect(JSON.parse(runAsNode(program(app, "Mahoraga"), [thread, at, helper], env))).toEqual({
      results: [
        expect.stringMatching(/^MCP request aborted\n.*it may have acted/),
        "list_windows is done",
      ],
      running: 2,
    });
    expect(driversStarted(at)).toHaveLength(2);
  } finally {
    endAll(at);
  }
});

test("without a driver beside it the helper ends with a reason", () => {
  const driver = join(app, "Contents", "Helpers", "Mahoraga Screen.app/Contents/MacOS/cua-driver");
  rmSync(driver);
  expect(start(program(app, "Mahoraga"), helper)).toEqual({
    status: 71,
    stdout: "",
    stderr: "mahoraga-screen: could not start the driver: No such file or directory\n",
  });
});
