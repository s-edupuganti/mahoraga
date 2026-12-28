/** What the companion can see and do outside this app: Freefall's bundle, file, process and socket. */
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const ASK_TIMEOUT_MS = 5_000;

export interface FreefallReadiness {
  readonly screenRecording: boolean;
  readonly accessibility: boolean;
  readonly microphone: boolean;
}

/**
 * How Freefall's brain answered. `offline` is a brain with no Freefall app connected to it. Of a
 * `value` only the mode is kept, so the picture `observe` sends goes no further.
 */
export type BrainReply =
  | { readonly kind: "no-brain" }
  | { readonly kind: "offline" }
  | { readonly kind: "value"; readonly mode?: string }
  | { readonly kind: "error"; readonly message: string };

export interface FreefallHost {
  findApp(): string | undefined;
  readReadiness(): FreefallReadiness | undefined;
  isRunning(appPath: string): Promise<boolean>;
  launch(appPath: string): Promise<void>;
  /** `tasks` reads no screen; `observe` succeeds only when Freefall can see it. */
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
  // `freefall mcp` reaches the app through this same socket.
  const socketPath = path.join(home, ".freefall", "control-8765.sock");
  const tokenPath = path.join(home, ".freefall", "control-8765.token");
  return {
    findApp: () => appPaths.find((appPath) => existsSync(freefallPython(appPath))),
    readReadiness: () => readReadiness(readinessPath),
    isRunning: async (appPath) => {
      const executable = path.join(appPath, "Contents", "MacOS", "Freefall");
      try {
        await execFileAsync("/usr/bin/pgrep", ["-f", `^${escapeRegExp(executable)}`]);
        return true;
      } catch {
        return false;
      }
    },
    // -g keeps this app in front.
    launch: async (appPath) => {
      await execFileAsync("/usr/bin/open", ["-g", appPath]);
    },
    ask: (request) => askBrain(socketPath, tokenPath, request),
    now: () => Date.now(),
  };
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

function askBrain(socketPath: string, tokenPath: string, request: string): Promise<BrainReply> {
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
    socket.on("end", () => finish(parseReply(Buffer.concat(chunks).toString("utf8"))));
    socket.on("error", (error) =>
      finish(connected ? { kind: "error", message: error.message } : { kind: "no-brain" }),
    );
  });
}

function parseReply(text: string): BrainReply {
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
        ? { kind: "value", mode: value.mode }
        : { kind: "value" };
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
