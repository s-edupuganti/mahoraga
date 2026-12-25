import { SCREEN_MCP_SERVER_NAME, type Surface } from "../../contracts/mahoraga";
import type { ActionKind } from "./levels";

export interface ToolCallClass {
  readonly surface: Surface;
  readonly kind: ActionKind;
}

const READ_TOOLS = new Set(["read", "grep", "find", "ls"]);
const SHELL_WRITE_TOOLS = new Set(["bash", "powershell", "edit", "write"]);
const CHAT_READ_TOOLS = new Set(["codemode", "tool_search"]);

export const SCREEN_MODES = ["dry-run", "guide", "background", "drive"] as const;
export type ScreenMode = (typeof SCREEN_MODES)[number];

const SCREEN_TOOL_PREFIX = `mcp__${SCREEN_MCP_SERVER_NAME}__freefall_`;
const SCREEN_SERVER_PREFIX = `mcp__${SCREEN_MCP_SERVER_NAME}__`;
const SCREEN_LOOK_TOOLS = new Set(["observe", "decide", "task_status", "tasks", "stop"]);
const SCREEN_ACT_TOOLS = new Set(["act", "point"]);
const MODE_KIND: Readonly<Record<ScreenMode, ActionKind>> = {
  "dry-run": "point",
  guide: "point",
  background: "act",
  drive: "drive",
};

function asScreenMode(value: unknown): ScreenMode | undefined {
  return SCREEN_MODES.find((mode) => mode === value);
}

function modeKind(mode: ScreenMode | undefined): ActionKind {
  return mode ? MODE_KIND[mode] : "drive";
}

export function screenToolName(toolName: string): string | undefined {
  return toolName.startsWith(SCREEN_TOOL_PREFIX)
    ? toolName.slice(SCREEN_TOOL_PREFIX.length)
    : undefined;
}

export function screenModeFromResult(
  content: readonly { readonly type: string; readonly text?: string }[],
): ScreenMode | undefined {
  for (const part of content) {
    if (part.type !== "text" || part.text === undefined) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(part.text);
      if (typeof parsed === "object" && parsed !== null && "mode" in parsed) {
        return asScreenMode(parsed.mode);
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

function classifyScreenTool(
  tool: string | undefined,
  input: Readonly<Record<string, unknown>>,
  screenMode: ScreenMode | undefined,
): ActionKind {
  if (tool === undefined) {
    return "drive";
  }
  if (SCREEN_LOOK_TOOLS.has(tool)) {
    return "observe";
  }
  if (tool === "set_mode") {
    return modeKind(asScreenMode(input.mode));
  }
  if (tool === "run_task") {
    return modeKind(input.mode === undefined ? screenMode : asScreenMode(input.mode));
  }
  return SCREEN_ACT_TOOLS.has(tool) ? modeKind(screenMode) : "drive";
}

const READ_COMMANDS = new Set([
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "pwd",
  "echo",
  "grep",
  "rg",
  "find",
  "which",
  "file",
  "stat",
  "du",
  "df",
  "date",
  "whoami",
  "uname",
  "cut",
  "git",
]);

const READ_GIT_SUBCOMMANDS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "rev-parse",
  "ls-files",
  "blame",
]);

const WRITING_FIND_FLAGS = new Set([
  "-delete",
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
]);

function segmentOnlyReads(segment: string): boolean {
  const words = segment.trim().split(/\s+/);
  const command = words[0];
  if (!command || !READ_COMMANDS.has(command)) {
    return false;
  }
  if (command === "git") {
    const subcommand = words[1];
    return (
      subcommand !== undefined &&
      READ_GIT_SUBCOMMANDS.has(subcommand) &&
      !words.some((word) => word.startsWith("--output"))
    );
  }
  if (command === "find") {
    return !words.some((word) => WRITING_FIND_FLAGS.has(word));
  }
  return true;
}

export function classifyBash(command: string): "read" | "write" {
  if (/[<>`]|\$\(|(^|[^&])&($|[^&])/.test(command)) {
    return "write";
  }
  const segments = command.split(/&&|\|\||[;|\n]/);
  return segments.every(segmentOnlyReads) ? "read" : "write";
}

export function classifyToolCall(
  toolName: string,
  input: Readonly<Record<string, unknown>>,
  screenMode?: ScreenMode,
): ToolCallClass {
  if (toolName.startsWith(SCREEN_SERVER_PREFIX)) {
    return {
      surface: "screen",
      kind: classifyScreenTool(screenToolName(toolName), input, screenMode),
    };
  }
  if (READ_TOOLS.has(toolName)) {
    return { surface: "shell", kind: "read" };
  }
  if (toolName === "bash" && typeof input.command === "string") {
    return { surface: "shell", kind: classifyBash(input.command) };
  }
  if (SHELL_WRITE_TOOLS.has(toolName)) {
    return { surface: "shell", kind: "write" };
  }
  return { surface: "chat", kind: CHAT_READ_TOOLS.has(toolName) ? "read" : "write" };
}
