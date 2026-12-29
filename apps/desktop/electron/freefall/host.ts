/** What the companion can see and do outside this app: Freefall's bundle, file, process and socket. */
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createFreefallChoices, type FreefallChoices } from "./choices";

const execFileAsync = promisify(execFile);
const ASK_TIMEOUT_MS = 5_000;
const QUIT_TIMEOUT_MS = 10_000;
/** The port Freefall's brain uses, and the ones after it that it moves to while another program has it. */
const FIRST_PORT = 8765;
const LAST_PORT = 8775;
/** Asks the app to quit as its own menu does. Killing it would leave its brain running. */
export const QUIT_SCRIPT = `function run([appPath]) {
  ObjC.import("AppKit");
  const apps = $.NSWorkspace.sharedWorkspace.runningApplications;
  for (let index = 0; index < apps.count; index += 1) {
    const app = apps.objectAtIndex(index);
    const bundle = app.bundleURL;
    if (!bundle.isNil() && bundle.path.js === appPath) app.terminate;
  }
}`;

export interface FreefallReadiness {
  readonly screenRecording: boolean;
  readonly accessibility: boolean;
  readonly microphone: boolean;
}

/**
 * How Freefall's brain answered. `offline` is a brain with no Freefall app connected to it. Of a
 * `value` only the mode is kept, so the picture `observe` sends goes no further. Its `port` is the
 * one `freefall mcp` needs to reach the same brain.
 */
export type BrainReply =
  | { readonly kind: "no-brain" }
  | { readonly kind: "offline" }
  | { readonly kind: "value"; readonly port: number; readonly mode?: string }
  | { readonly kind: "error"; readonly message: string };

export interface FreefallHost {
  findApp(): string | undefined;
  /** The version in the bundle, or `undefined` when it cannot be read. */
  version(appPath: string): string | undefined;
  readReadiness(): FreefallReadiness | undefined;
  isRunning(appPath: string): Promise<boolean>;
  launch(appPath: string): Promise<void>;
  /** Resolves once Freefall is closed. */
  quit(appPath: string): Promise<void>;
  readonly choices: FreefallChoices;
  /**
   * `tasks` reads no screen, and looks for Freefall on its other ports when the last one does not
   * work. `observe` asks the one `tasks` found, and succeeds only when Freefall can see the screen.
   */
  ask(request: "tasks" | "observe"): Promise<BrainReply>;
  now(): number;
}

export function freefallPython(appPath: string): string {
  return path.join(appPath, "Contents", "Resources", "brain", "python", "bin", "python3");
}

export function createFreefallHost(
  options: { readonly home?: string; readonly appPath?: string } = {},
): FreefallHost {
  const home = options.home ?? homedir();
  const appPaths = options.appPath
    ? [options.appPath]
    : process.platform === "darwin"
      ? ["/Applications/Freefall.app", path.join(home, "Applications", "Freefall.app")]
      : [];
  const readinessPath = path.join(
    home,
    "Library",
    "Application Support",
    "Freefall",
    "readiness.json",
  );
  // `freefall mcp` reaches the app through these same sockets.
  const control = (port: number, kind: "sock" | "token") =>
    path.join(home, ".freefall", `control-${port}.${kind}`);
  const askAt = (port: number, request: string) =>
    askBrain(port, control(port, "sock"), control(port, "token"), request);
  // Kept while it works, so a second Freefall that answers too changes nothing.
  let lastPort = FIRST_PORT;
  const findBrain = async (): Promise<BrainReply> => {
    const last = await askAt(lastPort, "tasks");
    if (last.kind === "value") return last;
    const others: Promise<BrainReply>[] = [];
    for (let port = FIRST_PORT; port <= LAST_PORT; port += 1) {
      if (port !== lastPort && existsSync(control(port, "sock"))) others.push(askAt(port, "tasks"));
    }
    const replies = [last, ...(await Promise.all(others))];
    const found = replies.find((reply) => reply.kind === "value");
    if (found) lastPort = found.port;
    return found ?? replies.find((reply) => reply.kind !== "no-brain") ?? last;
  };
  const isRunning = async (appPath: string) => {
    const executable = path.join(appPath, "Contents", "MacOS", "Freefall");
    try {
      await execFileAsync("/usr/bin/pgrep", ["-f", `^${escapeRegExp(executable)}`]);
      return true;
    } catch {
      return false;
    }
  };
  return {
    findApp: () => appPaths.find((appPath) => existsSync(freefallPython(appPath))),
    version: readVersion,
    readReadiness: () => readReadiness(readinessPath),
    isRunning,
    // -g keeps this app in front.
    launch: async (appPath) => {
      await execFileAsync("/usr/bin/open", ["-g", appPath]);
    },
    quit: async (appPath) => {
      const deadline = Date.now() + QUIT_TIMEOUT_MS;
      await execFileAsync("/usr/bin/osascript", ["-l", "JavaScript", "-e", QUIT_SCRIPT, appPath]);
      while (await isRunning(appPath)) {
        if (Date.now() > deadline) throw new Error("Freefall did not close");
        await delay(200);
      }
    },
    choices: createFreefallChoices(home),
    ask: (request) => (request === "tasks" ? findBrain() : askAt(lastPort, request)),
    now: () => Date.now(),
  };
}

function readVersion(appPath: string): string | undefined {
  try {
    const info = readFileSync(path.join(appPath, "Contents", "Info.plist"), "utf8");
    return /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(info)?.[1];
  } catch {
    return undefined;
  }
}

function readReadiness(readinessPath: string): FreefallReadiness | undefined {
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(readinessPath, "utf8"));
  } catch {
    return undefined;
  }
  if (!isRecord(data) || data.version !== 1) return undefined;
  return {
    // Freefall's own rule: a frame that arrived outweighs what macOS says about the permission.
    screenRecording: data.screen_recording === true || data.screen_frames_seen === true,
    accessibility: data.accessibility === true,
    microphone: data.microphone === "allowed",
  };
}

/**
 * What releases after 0.3.2 want in each request, or `undefined` for an older one. The rule for a
 * valid token is Freefall's own.
 */
function readToken(tokenPath: string): string | undefined {
  try {
    const token = readFileSync(tokenPath, "utf8").trim();
    return /^[a-z0-9]{32,}$/i.test(token) ? token : undefined;
  } catch {
    return undefined;
  }
}

function askBrain(
  port: number,
  socketPath: string,
  tokenPath: string,
  request: string,
): Promise<BrainReply> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let connected = false;
    const socket = createConnection(socketPath);
    const finish = (reply: BrainReply) => {
      socket.destroy();
      resolve(reply);
    };
    socket.setTimeout(ASK_TIMEOUT_MS, () =>
      finish({ kind: "error", message: "Freefall did not answer in time" }),
    );
    socket.on("connect", () => {
      connected = true;
      // Freefall writes a new token at each start, before it opens the socket.
      const token = readToken(tokenPath);
      socket.write(`${JSON.stringify({ op: request, token })}\n`);
    });
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("end", () => finish(parseReply(port, Buffer.concat(chunks).toString("utf8"))));
    socket.on("error", (error) =>
      finish(connected ? { kind: "error", message: error.message } : { kind: "no-brain" }),
    );
  });
}

function parseReply(port: number, text: string): BrainReply {
  let reply: unknown;
  try {
    reply = JSON.parse(text);
  } catch {
    reply = undefined;
  }
  if (isRecord(reply)) {
    if (typeof reply.error === "string") return { kind: "error", message: reply.error };
    if (reply.offline === true) return { kind: "offline" };
    if ("value" in reply) {
      const { value } = reply;
      return isRecord(value) && typeof value.mode === "string"
        ? { kind: "value", port, mode: value.mode }
        : { kind: "value", port };
    }
  }
  return { kind: "error", message: "Freefall sent an unreadable answer" };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
