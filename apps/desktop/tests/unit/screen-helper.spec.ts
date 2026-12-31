import { execFileSync, spawnSync } from "node:child_process";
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

const DRIVER = `#!/bin/sh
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

let folder: string;
let app: string;
let helper: string;

const program = (bundle: string, name: string) => join(bundle, "Contents", "MacOS", name);

function runAsNode(executable: string, args: readonly string[]): string {
  const { stdout, stderr, error } = spawnSync(executable, args, {
    encoding: "utf8",
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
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

test.beforeAll(async () => {
  test.setTimeout(300_000);
  const compiler = spawnSync("xcrun", ["--find", "swiftc"], { timeout: 20_000 });
  test.skip(compiler.status !== 0, "swiftc is not available");
  folder = realpathSync(mkdtempSync(join(tmpdir(), "screen-helper-")));
  writeFileSync(join(folder, "start.cjs"), START);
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
  symlinkSync(ELECTRON, join(folder, "checkout", "node_modules", "electron"));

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
  const reader = join(folder, "read.cjs");
  buildSync({
    stdin: {
      contents: `
        import { createHelperPermissions } from "./electron/screen-driver/permissions";
        const problems = [];
        createHelperPermissions({
          helperPath: ${JSON.stringify(helper)},
          openExternal: () => Promise.reject(new Error("not in a test")),
          onProblem: (problem) => problems.push(problem),
          timeoutMs: 20_000,
        }).readScreenPermissions().then((read) => console.log(JSON.stringify({ read, problems })));
      `,
      resolveDir: resolve(__dirname, "../.."),
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    outfile: reader,
  });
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

test("without a driver beside it the helper ends with a reason", () => {
  const driver = join(app, "Contents", "Helpers", "Mahoraga Screen.app/Contents/MacOS/cua-driver");
  rmSync(driver);
  expect(start(program(app, "Mahoraga"), helper)).toEqual({
    status: 71,
    stdout: "",
    stderr: "mahoraga-screen: could not start the driver: No such file or directory\n",
  });
});
