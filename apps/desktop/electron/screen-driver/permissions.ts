import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

export interface HelperPermissions {
  readonly appControl: "none" | "per_app" | "all_apps" | "unknown";
  readonly screenRecording: "on" | "off" | "unknown";
}
export type HelperPermission = keyof HelperPermissions;

export interface HelperPermissionsSource {
  readScreenPermissions(): Promise<HelperPermissions>;
  askFor(which: HelperPermission): Promise<void>;
  openSettingsFor(which: HelperPermission): Promise<void>;
}

const NOTHING_KNOWN: HelperPermissions = { appControl: "unknown", screenRecording: "unknown" };

export const SETTINGS_PAGE: Record<HelperPermission, string> = {
  appControl: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  screenRecording: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
};

const REQUEST_WORD: Record<HelperPermission, string> = {
  appControl: "control",
  screenRecording: "screen",
};

const NOT_INSTALLED = "Mahoraga’s screen helper is not part of this build.";

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function permissionsFromDriver(answer: unknown): HelperPermissions {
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

function run(helperPath: string, args: readonly string[], timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(helperPath, [...args], { stdio: ["ignore", "ignore", "pipe"] });
    let said = "";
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
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(said.trim() || `Mahoraga’s screen helper ended with code ${code}.`));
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
    child.on("exit", (code) =>
      finish(() =>
        reject(new Error(said.trim() || `Mahoraga’s screen helper ended with code ${code}.`)),
      ),
    );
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

export function createHelperPermissions(options: {
  readonly helperPath: string | undefined;
  readonly openExternal: (url: string) => Promise<void>;
  readonly onProblem?: (message: string) => void;
  readonly timeoutMs?: number;
}): HelperPermissionsSource {
  const { helperPath, openExternal, onProblem } = options;
  const timeoutMs = options.timeoutMs ?? 4_000;
  const installed = (): string => {
    if (!helperPath || !existsSync(helperPath)) throw new Error(NOT_INSTALLED);
    return helperPath;
  };
  const openSettingsFor = (which: HelperPermission) => openExternal(SETTINGS_PAGE[which]);

  return {
    async readScreenPermissions() {
      try {
        return permissionsFromDriver(await askDriver(installed(), "check_permissions", timeoutMs));
      } catch (error) {
        onProblem?.(error instanceof Error ? error.message : String(error));
        return NOTHING_KNOWN;
      }
    },
    async askFor(which) {
      await run(installed(), ["request", REQUEST_WORD[which]], timeoutMs);
      if (which === "appControl") await openSettingsFor(which);
    },
    openSettingsFor,
  };
}
