import { execFile, spawn } from "node:child_process";
import { existsSync, renameSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Server } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { notOurs } from "../../../../scripts/temporary-folder.mjs";

const execFileAsync = promisify(execFile);

const MCP_FIXTURE = resolve(
  __dirname,
  "../../../../packages/pi-sdk-driver/test/fixtures/mcp-stdio-server.mjs",
);

/**
 * A stand-in for an installed, open Freefall: its bundle, readiness file and control socket.
 * `needsToken` makes it refuse a request without its token, as releases after 0.3.2 do. `mcp` are
 * options of its stand-in MCP server. Its local model's address is `localModels`, by default one
 * where nothing listens, so a test never asks this Mac's own model server. `port` is the one its
 * brain starts on.
 */
export async function makeFreefall(
  home: string,
  {
    needsToken = false,
    version = "0.3.2",
    mcp = [] as readonly string[],
    localModels = "http://127.0.0.1:9/v1",
    port = 8765,
  } = {},
) {
  const appPath = join(home, "Freefall.app");
  const markerDir = join(home, "markers");
  const bin = join(appPath, "Contents", "Resources", "brain", "python", "bin");
  await mkdir(bin, { recursive: true });
  const python = join(bin, "python3");
  const toolPorts = join(home, "tool-ports");
  await writeFile(
    python,
    `#!/bin/sh\necho "$FREEFALL_PORT" >> "${toolPorts}"\nexec "${process.execPath}" "${MCP_FIXTURE}" "${markerDir}" ${mcp.join(" ")}\n`,
  );
  await chmod(python, 0o755);
  const config = join(home, ".config", "freefall");
  await mkdir(config, { recursive: true });
  await writeFile(join(config, "config.toml"), `[base_urls]\nollama = "${localModels}"\n`);

  // Opening it leaves a mark and nothing else; it has no window and no Dock icon.
  const opened = join(home, "opened");
  await mkdir(join(appPath, "Contents", "MacOS"), { recursive: true });
  const executable = join(appPath, "Contents", "MacOS", "Freefall");
  const stopped = join(markerDir, "stopped-by-person");
  await writeFile(executable, `#!/bin/sh\nrm -f "${stopped}"\necho opened >> "${opened}"\n`);
  await chmod(executable, 0o755);
  await writeFile(
    join(appPath, "Contents", "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>test.mahoraga.freefall</string>
<key>CFBundleExecutable</key><string>Freefall</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSBackgroundOnly</key><true/></dict></plist>`,
  );
  const preferences = join(home, "Library", "Preferences");
  await mkdir(preferences, { recursive: true });

  const support = join(home, "Library", "Application Support", "Freefall");
  await mkdir(support, { recursive: true });
  await mkdir(join(home, ".freefall"), { mode: 0o700 });
  const newBrain = (mode: string | undefined) => ({
    token: needsToken ? randomBytes(32).toString("hex") : undefined,
    accessibility: false,
    refusing: false,
    mode,
  });
  let current = newBrain("background");
  let answering = true;
  const readiness = join(support, "readiness.json");
  const record = (file = readiness, { accessibility } = current) =>
    writeFile(file, JSON.stringify({ version: 1, screen_recording: true, accessibility }));
  await record();
  const probes: number[] = [];
  let swap: { op: string; now: () => void; answered: () => void } | undefined;
  const brain: Server = createServer((socket) => {
    // A connection belongs to the Freefall that accepted it, also when one replaces another.
    const asked = current;
    socket.once("data", (chunk: Buffer) => {
      const { op, token: sent } = JSON.parse(chunk.toString()) as { op: string; token?: string };
      if (op === "tasks") probes.push(Date.now());
      if (!answering) return void socket.destroy();
      if (sent !== asked.token) {
        socket.end(`${JSON.stringify({ error: "unauthorized" })}\n`);
        return;
      }
      const blind = op === "observe" && (!asked.accessibility || asked.refusing);
      const value = op === "observe" ? { mode: asked.mode } : [];
      const reply = `${JSON.stringify(blind ? { error: "held" } : { value })}\n`;
      if (swap?.op !== op) return void socket.end(reply);
      const { now, answered } = swap;
      swap = undefined;
      now();
      socket.end(reply, answered);
    });
  });
  const control = (at: number, kind: "sock" | "token") =>
    join(home, ".freefall", `control-${at}.${kind}`);
  const listen = async (at: number) => {
    // Freefall also replaces a socket file that was left there.
    await rm(control(at, "sock"), { force: true });
    if (current.token) {
      await writeFile(control(at, "token"), `${current.token}\n`, { mode: 0o600 });
    }
    await new Promise<void>((done) => brain.listen(control(at, "sock"), done));
  };
  const quit = () => new Promise<void>((done) => brain.close(() => done()));
  await listen(port);
  return {
    appPath,
    markerDir,
    probes,
    /** As Esc twice does: it answers, but refuses every step until it is opened again. */
    stop: async () => {
      await mkdir(markerDir, { recursive: true });
      await writeFile(stopped, "");
    },
    allow: async () => {
      current.accessibility = true;
      await record();
    },
    /** Without one it still answers a look, but does not say which mode it is in. */
    setMode: (next: string | undefined) => {
      current.mode = next;
    },
    /** Whether it refuses every look, though it is connected and has its permissions. */
    refuseLooks: (next: boolean) => {
      current.refusing = next;
    },
    /** Whether its brain answers, as only an open and set up Freefall's does. */
    answer: (next: boolean) => {
      answering = next;
    },
    /** Its brain starts again on another port, as when another program has the usual one. */
    moveTo: async (next: number) => {
      await quit();
      await listen(next);
    },
    /**
     * Another Freefall takes over the same port during the next request of one kind, with its own
     * token and mode and without the Accessibility permission. The old one's answer to that request
     * is sent right after the change. Resolves once it was sent.
     */
    replaceDuring: async (op: "tasks" | "observe", next: { readonly mode: string }) => {
      const brainAfter = newBrain(next.mode);
      await record(`${readiness}~`, brainAfter);
      const token = control(port, "token");
      if (brainAfter.token) await writeFile(`${token}~`, `${brainAfter.token}\n`, { mode: 0o600 });
      await new Promise<void>((answered) => {
        const now = () => {
          renameSync(`${readiness}~`, readiness);
          if (brainAfter.token) renameSync(`${token}~`, token);
          current = brainAfter;
        };
        swap = { op, now, answered };
      });
    },
    /** The token its requests need now. */
    token: () => current.token,
    /** Its answer to one request, as any program on this Mac would get it. */
    ask: (op: "tasks" | "observe", token: string | undefined) =>
      new Promise<unknown>((answered, failed) => {
        const socket = createConnection(control(port, "sock"), () =>
          socket.write(`${JSON.stringify({ op, token })}\n`),
        );
        socket.once("data", (line: Buffer) => answered(JSON.parse(line.toString())));
        socket.once("error", failed);
      }),
    /** Its brain answers again after `quit`. */
    start: () => listen(port),
    /** Leaves a socket file nobody listens on, as a brain that was killed does. */
    leaveStale: async (at: number) => {
      const server = createServer();
      await new Promise<void>((done) => server.listen(control(at, "sock") + "~", done));
      await rename(control(at, "sock") + "~", control(at, "sock"));
      await new Promise<void>((done) => server.close(() => done()));
    },
    /** The port each start of its tools was given. */
    toolPorts: async (): Promise<string[]> =>
      existsSync(toolPorts) ? (await readFile(toolPorts, "utf8")).trim().split("\n") : [],
    /** Shows its app as running, though it has no window; `end` closes it. */
    keepRunning: () => {
      const app = spawn("/bin/sleep", ["600"], { argv0: executable, stdio: "ignore" });
      return { end: () => app.kill() };
    },
    opened,
    /** The settings Mahoraga saved for it; none before it saved any. */
    settings: async (): Promise<Record<string, unknown>> => {
      const file = join(preferences, "ai.freefall.app.plist");
      if (!existsSync(file)) return {};
      const args = ["-convert", "json", "-o", "-", file];
      const { stdout } = await execFileAsync("/usr/bin/plutil", args);
      return JSON.parse(stdout) as Record<string, unknown>;
    },
    quit,
  };
}

/**
 * Moves the stand-in into a disk image, as a release holds it, so nothing is installed. Returns the
 * image and what a release says about it.
 */
export async function packFreefall(home: string, appPath: string) {
  const folder = join(home, "release");
  await mkdir(folder);
  await rename(appPath, join(folder, "Freefall.app"));
  const image = join(home, "Freefall-macOS.dmg");
  // Unlike `create`, this mounts nothing while it works, so a test that is killed leaves nothing
  // mounted.
  await execFileAsync("/usr/bin/hdiutil", [
    ...["makehybrid", "-quiet", "-hfs", "-hfs-volume-name", "Freefall", "-o", image, folder],
  ]);
  const bytes = await readFile(image);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { bytes, release: { bytes: bytes.byteLength, sha256 } };
}

/** The path without links. For a file that is gone, that of the nearest folder still there counts. */
async function withoutLinks(path: string): Promise<string> {
  const parent = dirname(path);
  return realpath(path).catch(async () =>
    parent === path ? path : join(await withoutLinks(parent), basename(path)),
  );
}

/**
 * Detaches what a test left mounted in the folder that it made with `temporaryFolder`. Only when
 * both the image and every place it is mounted at lie in that folder. Anything else is left alone.
 */
export async function detachImages(
  folder: string,
  run: (file: string, args: string[]) => Promise<{ stdout: string }> = execFileAsync,
): Promise<void> {
  if (notOurs(folder)) return;
  const inside = `${await realpath(folder)}/`;
  const { stdout } = await run("/usr/bin/hdiutil", ["info"]);
  for (const image of stdout.split(/^=+$/m)) {
    const file = /^image-path\s*: (\/.*)$/m.exec(image)?.[1];
    const mounts = [...image.matchAll(/^\/dev\/disk\d.*\t(\/.*)$/gm)].map(([, at]) => at!);
    if (!file || !mounts.length) continue;
    const paths = await Promise.all([file, ...mounts].map(withoutLinks));
    if (!paths.every((path) => path.startsWith(inside))) continue;
    // By its place in the test's folder. The number of a disk can go to another one by now.
    await run("/usr/bin/hdiutil", ["detach", "-quiet", "-force", paths[1]!]);
  }
}
