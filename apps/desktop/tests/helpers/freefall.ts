import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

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
  let accessibility = false;
  let mode = "background";
  let answering = true;
  const record = () =>
    writeFile(
      join(support, "readiness.json"),
      JSON.stringify({ version: 1, screen_recording: true, accessibility }),
    );
  await record();
  const newToken = () => (needsToken ? randomBytes(32).toString("hex") : undefined);
  let token = newToken();
  const probes: number[] = [];
  let held: { op: string; asked: (answer: () => Promise<void>) => void } | undefined;
  let refusedLooks = 0;
  const answerRequests = (socket: Socket) => {
    socket.once("data", (chunk: Buffer) => {
      const { op, token: sent } = JSON.parse(chunk.toString()) as { op: string; token?: string };
      if (op === "tasks") probes.push(Date.now());
      if (!answering) return void socket.destroy();
      if (sent !== token) {
        socket.end(`${JSON.stringify({ error: "unauthorized" })}\n`);
        return;
      }
      const blind = op === "observe" && !accessibility;
      const value = op === "observe" ? { mode } : [];
      const reply = `${JSON.stringify(blind ? { error: "held" } : { value })}\n`;
      if (blind) refusedLooks += 1;
      if (held?.op !== op) return void socket.end(reply);
      const { asked } = held;
      held = undefined;
      let gone = false;
      socket.once("close", () => (gone = true));
      asked(
        () =>
          new Promise((sent, failed) => {
            if (gone) return failed(new Error("Mahoraga gave up on the held answer"));
            socket.end(reply, sent);
          }),
      );
    });
  };
  let brain: Server = createServer(answerRequests);
  const control = (at: number, kind: "sock" | "token") =>
    join(home, ".freefall", `control-${at}.${kind}`);
  const listen = async (at: number) => {
    // Freefall also replaces a socket file that was left there.
    await rm(control(at, "sock"), { force: true });
    if (token) await writeFile(control(at, "token"), `${token}\n`, { mode: 0o600 });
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
      accessibility = true;
      await record();
    },
    setMode: (next: string) => {
      mode = next;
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
     * Holds back the next answer to one question. Resolves once it is asked, with what sends the
     * answer from that moment, even when another Freefall has replaced this one by then. Sending
     * fails when Mahoraga no longer waits for it.
     */
    hold: (op: "tasks" | "observe") =>
      new Promise<() => Promise<void>>((asked) => (held = { op, asked })),
    /** How often it was asked for a picture and had none to give. */
    refusedLooks: () => refusedLooks,
    /**
     * Another Freefall takes over the same port, with its own token and mode and without the
     * Accessibility permission. Answers the old one still holds stay open.
     */
    replace: async (next: { readonly mode: string }) => {
      brain.close();
      accessibility = false;
      mode = next.mode;
      token = newToken();
      await record();
      brain = createServer(answerRequests);
      await listen(port);
    },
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
      const { stdout } = await promisify(execFile)("/usr/bin/plutil", args);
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
  await promisify(execFile)("/usr/bin/hdiutil", [
    ...["create", "-quiet", "-volname", "Freefall", "-srcfolder", folder, image],
  ]);
  const bytes = await readFile(image);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { bytes, release: { bytes: bytes.byteLength, sha256 } };
}
