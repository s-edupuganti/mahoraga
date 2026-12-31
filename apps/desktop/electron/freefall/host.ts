/** What the companion can see and do outside this app: Freefall's bundle, file, process and socket. */
import type { ExecFileException } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createFreefallChoices, NoAnswer, runHelper, type FreefallChoices } from "./choices";

const ASK_TIMEOUT_MS = 5_000;
// The lab's control client allows a picture of this size too.
const MAX_REPLY_BYTES = 32 * 1024 * 1024;
// The reply object owns the endpoint check, including for malformed answers.
const unreadable = (): BrainReply => ({
  kind: "error",
  message: "Freefall sent an unreadable answer",
});
const QUIT_TIMEOUT_MS = 10_000;
/** It looks through all programs in about 30 ms, or longer on a Mac short of memory. */
const PGREP_LIMIT_MS = 10_000;
/** It loads AppKit and passes the request on in about 0.1 seconds, without waiting for the app. */
const OSASCRIPT_LIMIT_MS = 30_000;
/** The first time, macOS may check the whole app or ask the person before it answers. */
const OPEN_LIMIT_MS = 60_000;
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
  | { readonly kind: "replaced" }
  | { readonly kind: "offline" }
  | { readonly kind: "value"; readonly port: number; readonly mode?: string }
  | { readonly kind: "error"; readonly message: string };

export interface FreefallHost {
  findApp(): string | undefined;
  /** The version in the bundle, or `undefined` when it cannot be read. */
  version(appPath: string): string | undefined;
  readReadiness(): FreefallReadiness | undefined;
  /** Rejects when macOS does not say: that is not a no. */
  isRunning(appPath: string): Promise<boolean>;
  /**
   * Asks macOS to open Freefall. It may open late or never, so only later checks can tell. Rejects
   * when macOS refuses.
   */
  launch(appPath: string): Promise<void>;
  /** Resolves once Freefall is closed, and rejects when that is not certain. */
  quit(appPath: string): Promise<void>;
  readonly choices: FreefallChoices;
  /**
   * `tasks` reads no screen, and looks for Freefall on its other ports when the last one does not
   * work. `observe` asks the one `tasks` found, and succeeds only when Freefall can see the screen.
   */
  ask(request: "tasks" | "observe"): Promise<BrainReply>;
  /** Negative evidence for an overlapping reply already delivered to the companion. */
  replacedSince?(reply: BrainReply): boolean;
  now(): number;
}

export function freefallPython(appPath: string): string {
  return path.join(appPath, "Contents", "Resources", "brain", "python", "bin", "python3");
}

export function createFreefallHost(
  options: {
    readonly home?: string;
    readonly appPath?: string;
    readonly run?: typeof runHelper;
  } = {},
): FreefallHost {
  const run = options.run ?? runHelper;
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
  const turnover = new WeakMap<BrainReply, () => boolean>();
  const askAt = (port: number, request: string, signal: AbortSignal) => {
    const socket = control(port, "sock");
    const token = control(port, "token");
    const listener = stamp(socket);
    const credential = listener && stamp(token);
    let changed = false;
    const replaced = () => {
      if (listener && !changed) changed = stamp(socket) !== listener || stamp(token) !== credential;
      return changed;
    };
    const reply = listener
      ? askBrain(port, socket, token, request, signal, replaced)
      : Promise.resolve<BrainReply>({ kind: "no-brain" });
    return { reply, replaced, listener };
  };
  // Kept while it works, so a second Freefall that answers too changes nothing.
  let lastPort = FIRST_PORT;
  let discoveriesStarted = 0;
  let lastDiscovery = 0;
  const findBrain = async (signal: AbortSignal) => {
    const preferred = lastPort;
    const first = askAt(preferred, "tasks", signal);
    // Recheck after the caller resumes too. Either endpoint may turn over
    // between selecting a reply here and publishing the port in ask().
    const selection = (reply: BrainReply, alternate?: typeof first) => (): BrainReply => {
      if (first.replaced() || alternate?.replaced()) return { kind: "replaced" };
      // Only the selected endpoint backs this answer after discovery ends.
      const selected = alternate ?? first;
      if (selected.listener) turnover.set(reply, selected.replaced);
      return reply;
    };
    const others: (typeof first)[] = [];
    const probeOthers = () => {
      if (first.replaced()) return;
      for (let port = FIRST_PORT; port <= LAST_PORT; port += 1) {
        if (port !== preferred && existsSync(control(port, "sock"))) {
          others.push(askAt(port, "tasks", signal));
        }
      }
    };
    // A silent preferred listener still gets the full deadline. Give alternatives time to
    // answer within the same budget, without contacting them on a healthy fast path.
    const fallback = setTimeout(probeOthers, ASK_TIMEOUT_MS / 2);
    const last = await first.reply;
    clearTimeout(fallback);
    if (first.replaced() || last.kind === "value" || last.kind === "replaced")
      return selection(last);
    if (!others.length && !signal.aborted) probeOthers();
    // Start in parallel but inspect in port order. Never wait for a lower priority listener.
    let failure: BrainReply = last;
    let failedAlternate: typeof first | undefined;
    for (const pending of others) {
      const reply = await pending.reply;
      // An alternate may have answered before the preferred probe finished.
      if (reply.kind === "replaced" || first.replaced() || pending.replaced())
        return selection({ kind: "replaced" });
      if (reply.kind === "value") return selection(reply, pending);
      if (failure.kind === "no-brain") {
        failure = reply;
        failedAlternate = pending;
      }
    }
    // The selected failure may have aged while a later alternate was answering.
    if (failedAlternate?.replaced()) return selection({ kind: "replaced" });
    return selection(failure, failedAlternate);
  };
  const isRunning = async (appPath: string) => {
    const executable = path.join(appPath, "Contents", "MacOS", "Freefall");
    try {
      await run("/usr/bin/pgrep", ["-f", `^${escapeRegExp(executable)}`], PGREP_LIMIT_MS);
      return true;
    } catch (error) {
      // Only 1 means that no program matched.
      if ((error as ExecFileException).code === 1) return false;
      throw new Error("Your Mac did not say whether Freefall is open", { cause: error });
    }
  };
  return {
    findApp: () => appPaths.find((appPath) => existsSync(freefallPython(appPath))),
    version: readVersion,
    readReadiness: () => readReadiness(readinessPath),
    isRunning,
    // -g keeps this app in front.
    launch: async (appPath) => {
      try {
        await run("/usr/bin/open", ["-g", appPath], OPEN_LIMIT_MS);
      } catch (error) {
        // It may be opening all the same, which is not a failure.
        if (!(error instanceof NoAnswer)) throw error;
      }
    },
    quit: async (appPath) => {
      const deadline = Date.now() + QUIT_TIMEOUT_MS;
      const script = ["-l", "JavaScript", "-e", QUIT_SCRIPT, appPath];
      await run("/usr/bin/osascript", script, OSASCRIPT_LIMIT_MS);
      while (await isRunning(appPath)) {
        if (Date.now() > deadline) throw new Error("Freefall did not close");
        await delay(200);
      }
    },
    choices: createFreefallChoices(home, run),
    replacedSince: (reply) => turnover.get(reply)?.() === true,
    ask: async (request) => {
      const probes = new AbortController();
      const deadline = setTimeout(() => probes.abort(), ASK_TIMEOUT_MS);
      try {
        if (request === "observe") {
          const look = askAt(lastPort, request, probes.signal);
          const answer = await look.reply;
          if (look.replaced()) return { kind: "replaced" };
          if (look.listener) turnover.set(answer, look.replaced);
          return answer;
        }
        const discovery = ++discoveriesStarted;
        const selected = await findBrain(probes.signal);
        const reply = selected();
        // Each caller gets its own answer. Only a newer completed search can redirect
        // later looks, even when it kept the same port or found no working controller.
        if (discovery > lastDiscovery) {
          lastDiscovery = discovery;
          if (reply.kind === "value") lastPort = reply.port;
        }
        return reply;
      } finally {
        clearTimeout(deadline);
        probes.abort(); // Close any probes left behind by an earlier winner.
      }
    },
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

// Turnover can disqualify a reply. Unchanged files cannot prove that the
// same app is connected. Older releases have no token file at all.
function stamp(file: string): string | undefined {
  try {
    const info = statSync(file, { bigint: true, throwIfNoEntry: false });
    return info && `${info.dev}:${info.ino}:${info.ctimeNs}:${info.size}`;
  } catch {
    return undefined;
  }
}

function askBrain(
  port: number,
  socketPath: string,
  tokenPath: string,
  request: string,
  signal: AbortSignal,
  replaced: () => boolean,
): Promise<BrainReply> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let connected = false;
    const socket = createConnection(socketPath);
    const finish = (reply: BrainReply) => {
      signal.removeEventListener("abort", cancel);
      socket.destroy();
      resolve(replaced() ? { kind: "replaced" } : reply);
    };
    const cancel = () => finish({ kind: "error", message: "Freefall did not answer in time" });
    signal.addEventListener("abort", cancel);
    socket.once("connect", () => {
      connected = true;
      // Freefall writes a new token at each start, before it opens the socket.
      const token = readToken(tokenPath);
      if (replaced()) return finish({ kind: "replaced" });
      socket.write(`${JSON.stringify({ op: request, token })}\n`);
    });
    // One JSON line per connection. Older helpers can send just the JSON and close.
    const answer = () => finish(parseReply(port, Buffer.concat(chunks, bytes)));
    socket.on("data", (chunk: Buffer) => {
      const newline = chunk.indexOf(10);
      const part = newline < 0 ? chunk : chunk.subarray(0, newline);
      bytes += part.length;
      if (bytes > MAX_REPLY_BYTES) return finish(unreadable());
      chunks.push(part);
      if (newline >= 0) answer();
    });
    socket.once("end", answer);
    socket.on("error", (error) =>
      finish(connected ? { kind: "error", message: error.message } : { kind: "no-brain" }),
    );
  });
}

function parseReply(port: number, bytes: Buffer): BrainReply {
  let reply: unknown;
  try {
    reply = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return unreadable();
  }
  if (isRecord(reply)) {
    if (typeof reply.error === "string") return { kind: "error", message: reply.error };
    if (reply.offline === true) return { kind: "offline" };
    if (isRecord(reply.value) || Array.isArray(reply.value)) {
      const { value } = reply;
      return isRecord(value) && typeof value.mode === "string"
        ? { kind: "value", port, mode: value.mode }
        : { kind: "value", port };
    }
  }
  return unreadable();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
