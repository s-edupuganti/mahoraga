import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  NOTHING_KNOWN,
  type BuiltInPermission,
  type BuiltInPermissions,
  type BuiltInPermissionsSource,
} from "../../contracts/built-in-permissions";

export const SETTINGS_PAGE: Record<BuiltInPermission, string> = {
  appControl: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  screenRecording: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
};

const REQUEST_WORD: Record<BuiltInPermission, string> = {
  appControl: "control",
  screenRecording: "screen",
};

/** The helper takes up to 3 seconds of these to wait until macOS has listed Mahoraga. */
const ASK_TIMEOUT_MS = 8_000;

const NOT_ASKED =
  "Mahoraga could not ask macOS for this. Press the button again to open System Settings, and allow it there.";

const NOT_INSTALLED = "Mahoraga’s screen helper is not part of this build.";

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function permissionsFromDriver(answer: unknown): BuiltInPermissions {
  if (!isRecord(answer)) return NOTHING_KNOWN;
  const scope = answer.accessibility_scope;
  const appControl =
    scope === "none" || scope === "per_app" || scope === "all_apps"
      ? scope
      : scope === undefined && typeof answer.accessibility === "boolean"
        ? answer.accessibility
          ? "all_apps"
          : "none"
        : "unknown";
  const recording = answer.screen_recording;
  return {
    appControl,
    screenRecording: recording === true ? "on" : recording === false ? "off" : "unknown",
  };
}

class HelperRefused extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`Mahoraga’s screen helper refused, because ${reason}.`);
    this.reason = reason;
  }
}

/** What the helper said at its end, or that it said nothing. */
function endedWith(said: string, code: number | null): Error {
  const refused = /^mahoraga-screen: refused, because (.+)$/m.exec(said)?.[1];
  if (refused) return new HelperRefused(refused);
  return new Error(said.trim() || `Mahoraga’s screen helper ended with code ${code}.`);
}

/**
 * The word goes over the helper's standard input, like the driver's commands: the helper looks at
 * who is at the other end of it. It stays open until the helper has ended, or nobody is there.
 */
function request(helperPath: string, word: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(helperPath, ["request"], { stdio: ["pipe", "ignore", "pipe"] });
    let said = "";
    child.stdin.on("error", () => undefined);
    child.stdin.write(`${word}\n`);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      said = `${said}${chunk}`.slice(-400);
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("Mahoraga’s screen helper did not answer in time."));
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(endedWith(said, code));
    });
  });
}

function askDriver(helperPath: string, tool: string, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn(helperPath, ["mcp"], { stdio: ["pipe", "pipe", "pipe"] });
    let buffer = "";
    let said = "";
    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      settle();
    };
    const timer = setTimeout(
      () => finish(() => reject(new Error("Mahoraga’s screen helper did not answer in time."))),
      timeoutMs,
    );
    const send = (message: Readonly<Record<string, unknown>>) => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    };
    child.stdin.on("error", () => undefined);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      said = `${said}${chunk}`.slice(-400);
    });
    child.on("error", (error) => finish(() => reject(error)));
    // Not "exit": what the helper said last may still be on its way then.
    child.on("close", (code) => finish(() => reject(endedWith(said, code))));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      for (;;) {
        const end = buffer.indexOf("\n");
        if (end < 0) return;
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (!isRecord(message)) continue;
        if (message.id === 1) {
          send({ method: "notifications/initialized" });
          send({ id: 2, method: "tools/call", params: { name: tool, arguments: {} } });
        } else if (message.id === 2) {
          const { result } = message;
          finish(() => resolve(isRecord(result) ? result.structuredContent : undefined));
        }
      }
    });
    send({
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "mahoraga-setup", version: "1" },
      },
    });
  });
}

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function createHelperPermissions(options: {
  readonly helperPath: string | undefined;
  readonly openExternal: (url: string) => Promise<void>;
  readonly onProblem?: (message: string) => void;
  readonly timeoutMs?: number;
}): BuiltInPermissionsSource {
  const { helperPath, openExternal, onProblem } = options;
  const timeoutMs = options.timeoutMs ?? 4_000;
  const installed = (): string => {
    if (!helperPath || !existsSync(helperPath)) throw new Error(NOT_INSTALLED);
    return helperPath;
  };
  const openSettingsFor = (which: BuiltInPermission) => openExternal(SETTINGS_PAGE[which]);

  return {
    async readScreenPermissions() {
      try {
        return permissionsFromDriver(await askDriver(installed(), "check_permissions", timeoutMs));
      } catch (error) {
        onProblem?.(describe(error));
        return error instanceof HelperRefused
          ? { ...NOTHING_KNOWN, refused: error.reason }
          : NOTHING_KNOWN;
      }
    },
    async askFor(which) {
      try {
        await request(installed(), REQUEST_WORD[which], options.timeoutMs ?? ASK_TIMEOUT_MS);
      } catch (error) {
        onProblem?.(describe(error));
        throw new Error(NOT_ASKED);
      }
      await openSettingsFor(which);
    },
    openSettingsFor,
  };
}
