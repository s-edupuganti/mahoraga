import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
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
  driverEnvironment,
  driversStarted,
  endAll,
  runs,
  standInDriver,
  stepsDone,
  stillRunning,
} from "../helpers/stand-in-screen-driver";

/**
 * The real helper beside a stand-in for the driver, started by a stand-in for Mahoraga: Electron's
 * main program as `Mahoraga.app`, running as plain Node and signed ad hoc, as `package:dir` signs.
 * Nothing here may send the word `control`: taken, it makes macOS ask the person. The helper is built
 * with a stand-in for the mouse, the keyboard and the question for screen recording: it reads `held`
 * and `listed` in the home folder and writes `let-go` and `asked` there. Every home folder is the test's own, and nothing runs in a folder of the
 * person's: the helper answers for itself, so macOS would ask whether it may look into Documents.
 */
test.skip(process.platform !== "darwin", "the screen helper is a macOS program");
test.describe.configure({ mode: "serial" });

const ELECTRON = resolve(__dirname, "../../../../node_modules/electron");
const ELECTRON_APP = join(ELECTRON, "dist", "Electron.app");
const HELPER = "Mahoraga Screen.app/Contents/MacOS/mahoraga-screen";
const LAUNCHER = "Helpers/cua-launch-helper";
const TAKEN = { status: 0, stdout: '{"jsonrpc":"2.0","id":1,"result":{}}\n', stderr: "" };
const refused = (reason: string) => ({
  status: 77,
  stdout: "",
  stderr: `mahoraga-screen: refused, because ${reason}\n`,
});
const OTHER_PROGRAM = "the program at the other end of its connection is not Mahoraga.app";
const NO_CONNECTION = "its commands do not come over a connection from Mahoraga";

/** Only answers. Where a test's home folder has a driver that works for long, it becomes that one. */
const DRIVER = `#!/bin/sh
[ -x "$HOME/driver" ] && exec "$HOME/driver"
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
let home: string;
let app: string;
let helper: string;

const program = (bundle: string, name: string) => join(bundle, "Contents", "MacOS", name);

function runAsNode(executable: string, args: readonly string[], env = {}): string {
  const { stdout, stderr, error } = spawnSync(executable, args, {
    encoding: "utf8",
    cwd: home,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", HOME: home, ...env },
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
  options: {
    readonly detached: boolean;
    readonly held?: boolean;
    readonly env?: Readonly<Record<string, string>>;
  },
  use: (work: Work) => Promise<void>,
): Promise<void> {
  const at = realpathSync(mkdtempSync(join(folder, "work-")));
  standInDriver(at);
  const { env, ...started } = options;
  const asked = JSON.stringify({ command: helper, ...started });
  const mahoraga = spawn(program(app, "Mahoraga"), [join(folder, "pass-on.cjs"), asked], {
    cwd: at,
    env: { ...process.env, ...env, ELECTRON_RUN_AS_NODE: "1", HOME: at },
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

const call = (id: number, name: string, text = "", programs: readonly Program[] = []) => ({
  id,
  method: "tools/call",
  params: { name, arguments: { text, programs } },
});
interface Program {
  readonly args: readonly string[];
  readonly detached: boolean;
}
const inAStep = (at: string) =>
  expect.poll(() => stepsDone(at), { timeout: 20_000 }).toBeGreaterThan(0);
const letGo = (at: string) =>
  existsSync(join(at, "let-go")) ? readFileSync(join(at, "let-go"), "utf8").split("\n") : [];
const bothEnd = (at: string) =>
  expect.poll(() => stillRunning(at), { timeout: 20_000 }).toEqual([]);

test.beforeAll(async () => {
  test.setTimeout(300_000);
  const compiler = spawnSync("xcrun", ["--find", "swiftc"], { timeout: 20_000 });
  test.skip(compiler.status !== 0, "swiftc is not available");
  folder = realpathSync(mkdtempSync(join(tmpdir(), "screen-helper-")));
  home = join(folder, "home");
  mkdirSync(home);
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
    buildScreenHelper({ app: inside, findDriver, standInInput: true }),
    buildScreenHelper({ app: fromSource, findDriver, fromSource: true, standInInput: true }),
  ]);
  // A program like the real one. Nothing here starts it.
  copyFileSync(program(inside, "mahoraga-screen"), join(inside, "Contents", LAUNCHER));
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

test("the page with the list opens once macOS has listed Mahoraga, or after a limit", () => {
  const asker = bundle(
    "ask.cjs",
    `
      import { existsSync, rmSync, writeFileSync } from "node:fs";
      import { createHelperPermissions } from "./electron/screen-driver/permissions";
      const at = (name) => process.env.HOME + "/" + name;
      const until = async (reached) => {
        while (!reached()) await new Promise((resolve) => setTimeout(resolve, 10));
      };
      const ask = async (name) => {
        const order = [];
        const asking = createHelperPermissions({
          helperPath: ${JSON.stringify(helper)},
          openExternal: async () => void order.push("opened"),
          onProblem: (problem) => order.push(problem),
          timeoutMs: 90_000,
        }).askFor("screenRecording");
        await until(() => existsSync(at("asked")));
        order.push("asked");
        if (name === "listed") {
          await new Promise((resolve) => setTimeout(resolve, 300));
          order.push("listed");
          writeFileSync(at("listed"), "");
        }
        await asking;
        for (const file of ["asked", "listed"]) rmSync(at(file), { force: true });
        return order;
      };
      const run = async () => {
        const listed = await ask("listed");
        writeFileSync(at("never-listed"), "");
        console.log(JSON.stringify({ listed, never: await ask("never") }));
      };
      run().then(() => process.exit(0));
    `,
  );
  const at = realpathSync(mkdtempSync(join(folder, "ask-")));
  expect(JSON.parse(runAsNode(program(app, "Mahoraga"), [asker], { HOME: at }))).toEqual({
    listed: ["asked", "listed", "opened"],
    never: ["asked", "opened"],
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
  standInDriver(at);
  const env = { HOME: at };
  try {
    expect(JSON.parse(runAsNode(program(app, "Mahoraga"), [thread, at, helper], env))).toEqual({
      results: [
        expect.stringMatching(/it may have acted.*\nMCP request aborted$/),
        "list_windows is done",
      ],
      running: 2,
    });
    expect(driversStarted(at)).toHaveLength(2);
  } finally {
    endAll(at);
  }
});

/** What a browser is here: it writes down its process and the one it started. */
function browser(at: string, name: string, detached = true): Program {
  const script = `/bin/sleep 60 & echo "$$ $!" >> "${at}/browsers"; wait`;
  const profile = join(profiles(at), name);
  mkdirSync(join(profile, "Default"), { recursive: true });
  writeFileSync(join(profile, "Default", "Cookies"), "");
  return { args: ["-c", script, "Browser", `--user-data-dir=${profile}`], detached };
}
const profiles = (at: string) => join(at, "Library/Application Support/CuaDriver/BrowserProfiles");
const browsers = (at: string) =>
  existsSync(join(at, "browsers"))
    ? readFileSync(join(at, "browsers"), "utf8").trim().split("\n")
    : [];
const THROWAWAY = "isolated-0b0f6b0e-7a44-4f0e-9a51-0f6f9f1f0a11";
const OTHER_THROWAWAY = "isolated-5d8c2a90-1c1e-4b43-8f5e-2f1b7c9d3e22";

test("what the driver pressed is let go of once it was ended in the middle of a step, and nothing is pressed", async () => {
  const held = ["button 0", "button 2", "key 7", "key 55", "key 56", "key 57"].join("\n");
  // Left and middle button up, the key up, and then the modifier keys. Caps Lock stays as it is.
  const ups = [
    "button 0: event 2, flags 0",
    "button 2: event 26, flags 0",
    "key 7: event 11, flags 0",
    "key 55: event 12, flags 0",
    "key 56: event 12, flags 0",
    "",
  ];
  const ways: Record<string, (work: Work) => unknown> = {
    "a cancel": ({ say }) =>
      say({ method: "notifications/cancelled", params: { requestId: 1, reason: "Aborted" } }),
    "the end of Mahoraga": ({ mahoraga }) => mahoraga.kill("SIGKILL"),
    "a helper that is asked to end": ({ at }) =>
      process.kill(driversStarted(at)[0]![1]!, "SIGTERM"),
    "the end of the driver itself": ({ at }) => process.kill(driversStarted(at)[0]![0]!, "SIGKILL"),
  };
  for (const [way, end] of Object.entries(ways)) {
    await whileItWorks({ detached: true }, async (work) => {
      writeFileSync(join(work.at, "held"), held);
      work.say(call(1, "run_steps"));
      await inAStep(work.at);
      expect(letGo(work.at), way).toEqual([]);
      end(work);
      await bothEnd(work.at);
      expect(letGo(work.at), way).toEqual(ups);
    });
    // The person may hold something themselves, and a driver that waits holds nothing.
    await whileItWorks({ detached: true }, async (work) => {
      writeFileSync(join(work.at, "held"), held);
      work.say(call(1, "click"));
      await expect.poll(work.heard, { timeout: 20_000 }).toContain("click is done");
      end(work);
      await bothEnd(work.at);
      expect(letGo(work.at), `${way}, between steps`).toEqual([]);
    });
  }
});

for (const way of ["is ended", "crashes"]) {
  test(`when the driver ${way}, a browser that it opened for itself ends too, and the person's own does not`, async () => {
    await whileItWorks({ detached: true }, async ({ at, say, heard }) => {
      const pids = () => browsers(at).map((line) => line.split(" ").map(Number));
      // Not the driver's, in everything else the same on purpose. An app that the driver has macOS
      // open is not its child either.
      const own = browser(at, OTHER_THROWAWAY);
      spawn("/bin/sh", own.args, { cwd: at, stdio: "ignore", detached: true });
      await expect.poll(pids).toHaveLength(1);
      const [persons = []] = pids();
      try {
        const opened = [
          browser(at, THROWAWAY),
          browser(at, "for-later"),
          browser(at, "isolated-by-name"),
          browser(at, "no-group-of-its-own", false),
        ];
        say(call(1, "browser_prepare", "", opened));
        await expect.poll(pids, { timeout: 20_000 }).toHaveLength(5);
        await expect.poll(heard, { timeout: 20_000 }).toContain("browser_prepare is done");
        const drivers = pids().slice(1).flat();
        expect(drivers.every(runs)).toBe(true);

        const [driver = 0, helperPid = 0] = driversStarted(at)[0] ?? [];
        expect(Math.min(driver, helperPid)).toBeGreaterThan(1);
        if (way === "crashes") process.kill(driver, "SIGKILL");
        // As Pi ends a helper that takes its time: everything in its group.
        else process.kill(-helperPid, "SIGTERM");
        await bothEnd(at);
        await expect.poll(() => drivers.filter(runs), { timeout: 20_000 }).toEqual([]);
        expect(persons.map(runs)).toEqual([true, true]);
        expect(readdirSync(profiles(at)).sort()).toEqual(
          ["for-later", "isolated-by-name", "no-group-of-its-own", OTHER_THROWAWAY].sort(),
        );
      } finally {
        for (const pid of pids().flat().filter(runs)) process.kill(pid, "SIGKILL");
      }
    });
  });
}

test("a driver that ends in order has seen to its browser itself, and the helper leaves that alone", async () => {
  await whileItWorks({ detached: true }, async ({ at, mahoraga, say, heard }) => {
    say(call(1, "browser_prepare", "", [browser(at, THROWAWAY)]));
    await expect.poll(() => browsers(at), { timeout: 20_000 }).toHaveLength(1);
    await expect.poll(heard, { timeout: 20_000 }).toContain("browser_prepare is done");
    const left = browsers(at).join(" ").split(" ").map(Number);
    try {
      mahoraga.stdin?.end();
      await bothEnd(at);
      expect(left.every(runs)).toBe(true);
      expect(readdirSync(profiles(at))).toEqual([THROWAWAY]);
    } finally {
      for (const pid of left.filter(runs)) process.kill(pid, "SIGKILL");
    }
  });
});

test("the driver gets a short list of variables, and no key, token or proxy of Mahoraga's", async () => {
  const env = {
    USER: "someone",
    LOGNAME: "someone",
    SHELL: "/bin/zsh",
    TMPDIR: realpathSync(tmpdir()),
    LANG: "de_DE.UTF-8",
    LC_ALL: "de_DE.UTF-8",
    LC_CTYPE: "UTF-8",
    TZ: "Europe/Berlin",
  };
  const secret = {
    ANTHROPIC_API_KEY: "a key",
    GITHUB_TOKEN: "a token",
    HTTPS_PROXY: "http://someone:password@127.0.0.1:9",
    PATH: `${process.env.PATH}:/opt/of/the/person`,
    CUA_DRIVER_PERMISSION_MODE: "unrestricted",
    CUA_DRIVER_BROWSER_PROFILE_ROOT: "/elsewhere",
    LC_SOMETHING: "else",
  };
  await whileItWorks({ detached: true, env: { ...env, ...secret } }, async ({ at, say }) => {
    say(call(1, "run_steps"));
    await inAStep(at);
    const got = Object.entries(driverEnvironment(at)).filter(
      // The shell that stands in for the driver adds these, and macOS adds the last one.
      ([name]) => !["PWD", "OLDPWD", "SHLVL", "_", "__CF_USER_TEXT_ENCODING"].includes(name),
    );
    expect(Object.fromEntries(got)).toEqual({
      ...env,
      HOME: at,
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      CUA_DRIVER_EMBEDDED: "1",
      CUA_DRIVER_HOST_BUNDLE_ID: "dev.mahoraga.desktop.screen",
      CUA_DRIVER_ALLOW_CAPTURE_CONSENT_ALERT: "1",
      DO_NOT_TRACK: "1",
      CUA_TELEMETRY: "0",
    });
  });
});

test("a helper whose own programs were changed since it was signed does not start the driver", () => {
  const mahoraga = program(app, "Mahoraga");
  const inside = join(app, "Contents", "Helpers", "Mahoraga Screen.app", "Contents");
  const sign = (file: string) =>
    execFileSync("codesign", ["--force", "--sign", "-", file], { stdio: "pipe" });
  const changes: Record<string, (file: string) => void> = {
    "is gone": (file) => rmSync(file),
    "is another one, in order by itself": (file) => {
      appendFileSync(file, "\n");
      sign(file);
    },
    // Its signature stays as it is, and only a look at every part of it finds this.
    "has one other byte": (file) => {
      const bytes = readFileSync(file);
      bytes[20_000] = bytes[20_000]! ^ 1;
      writeFileSync(file, bytes);
    },
  };
  for (const [name, change] of [
    ["MacOS/cua-driver", "is gone"],
    ["MacOS/cua-driver", "is another one, in order by itself"],
    [LAUNCHER, "has one other byte"],
  ] as const) {
    const file = join(inside, name);
    const aside = join(folder, "aside");
    renameSync(file, aside);
    try {
      copyFileSync(aside, file);
      changes[change]!(file);
      expect(start(mahoraga, helper), `${name} ${change}`).toEqual(
        refused("the screen helper or its driver has been changed since it was signed"),
      );
    } finally {
      renameSync(aside, file);
    }
  }
  expect(start(mahoraga, helper)).toEqual(TAKEN);
});

test("without a driver beside it a helper from source ends with a reason", () => {
  const built = join(folder, "checkout", "built", HELPER);
  rmSync(join(dirname(built), "cua-driver"));
  expect(start(program(ELECTRON_APP, "Electron"), built)).toEqual({
    status: 71,
    stdout: "",
    stderr: "mahoraga-screen: could not start the driver: No such file or directory\n",
  });
});
