import type { Surface } from "../../contracts/mahoraga";
import {
  isFastScreenTool,
  SCREEN_ACT_TOOLS,
  SCREEN_LOOK_TOOLS,
  screenToolName,
} from "../../contracts/screen-tools";
import { surfaceOf } from "../../contracts/tool-surface";
import type { ActionKind } from "./levels";

export interface ToolCallClass {
  readonly surface: Surface;
  readonly kind: ActionKind;
}

const READ_TOOLS = new Set(["read", "grep", "find", "ls"]);
const CHAT_READ_TOOLS = new Set(["codemode", "tool_search"]);

export const SCREEN_MODES = ["dry-run", "guide", "background", "drive"] as const;
export type ScreenMode = (typeof SCREEN_MODES)[number];

export const MODE_KIND: Readonly<Record<ScreenMode, ActionKind>> = {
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

/** Whether a call puts Freefall in a mode of its own; a task's `mode` stays set after the task. */
export function changesScreenMode(
  tool: string | undefined,
  input: Readonly<Record<string, unknown>>,
): boolean {
  return (
    tool === "set_mode" || (tool === "run_task" && input.mode !== undefined && input.mode !== null)
  );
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
  const surface = surfaceOf(toolName);
  if (isFastScreenTool(toolName)) {
    return { surface, kind: "observe" };
  }
  if (surface === "screen") {
    return { surface, kind: classifyScreenTool(screenToolName(toolName), input, screenMode) };
  }
  if (surface === "chat") {
    return { surface, kind: CHAT_READ_TOOLS.has(toolName) ? "read" : "write" };
  }
  if (READ_TOOLS.has(toolName)) {
    return { surface, kind: "read" };
  }
  return {
    surface,
    kind:
      toolName === "bash" && typeof input.command === "string"
        ? classifyBash(input.command)
        : "write",
  };
}
