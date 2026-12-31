import type { Surface } from "../../contracts/mahoraga";
import { builtInScreenStepKind, builtInScreenTool } from "../../contracts/screen-driver-tools";
import {
  asScreenMode,
  isOwnScreenTool,
  onlyPoints,
  SCREEN_ACT_TOOLS,
  SCREEN_LOOK_TOOLS,
  type ScreenMode,
  screenToolName,
} from "../../contracts/screen-tools";
import { plainShellCommands } from "../../contracts/shell-commands";
import { shellStepKind, surfaceOf } from "../../contracts/tool-surface";
import { shellScreenKind } from "../../contracts/undo-mark";
import type { ActionKind } from "./levels";

export { SCREEN_MODES, type ScreenMode, screenModeFromResult } from "../../contracts/screen-tools";

export interface ToolCallClass {
  readonly surface: Surface;
  readonly kind: ActionKind;
}

const CHAT_READ_TOOLS = new Set(["codemode", "tool_search"]);

export const MODE_KIND: Readonly<Record<ScreenMode, ActionKind>> = {
  "dry-run": "point",
  guide: "point",
  background: "act",
  drive: "drive",
};

function modeKind(mode: ScreenMode | undefined): ActionKind {
  return mode ? MODE_KIND[mode] : "drive";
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
  if (tool === "act" && onlyPoints(input)) {
    return "point";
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
  "cd",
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

/**
 * What every argument must look like for the command to only read. A command that is not here has
 * no option that writes or starts another program. `find`, `rg` and `git` have far more harmless
 * options than harmful ones, so those three name the harmful ones.
 */
const READ_ARGUMENT: Readonly<Record<string, RegExp>> = {
  find: /^(?!-(?:delete|exec|ok|fprint|fls))/,
  // `z` after `e`, `g`, `t` or `T` belongs to that option's value.
  rg: /^(?!--(?:pre|hostname-bin|search-zip)\b|-[^-egtT]*z)/,
  // Git takes shortened option names; %G in a format starts the signature checker.
  git: /^(?!--(?:out|ext(?!ended)|textc|show-sig|remerge|diff-merges=r|help))(?![^]*%[-+ ]?G)/,
  date: /^(?:\+|-[jnRu]+$|-I|-v)/,
  file: /^(?:[^-]|-[bhiIkLNr]+$|--(?:brief|mime|mime-type|mime-encoding|dereference)?$)/,
};

function commandOnlyReads([command = "", ...args]: readonly string[]): boolean {
  if (!READ_COMMANDS.has(command)) {
    return false;
  }
  if (command === "git" && !READ_GIT_SUBCOMMANDS.has(args[0] ?? "")) {
    return false;
  }
  const readArgument = READ_ARGUMENT[command];
  return !readArgument || args.every((arg) => readArgument.test(arg));
}

function onlyReads(command: string): boolean {
  const commands = plainShellCommands(command);
  if (!commands || commands.length === 0) {
    return false;
  }
  const names = new Set(commands.map(([name]) => name));
  // Git obeys the settings of the folder it runs in, and those can start programs.
  if (names.has("cd") && names.has("git")) {
    return false;
  }
  return commands.every(commandOnlyReads);
}

/**
 * A read only when that can be proved. Any other command is a write, or more when it is known to
 * click, type or capture the screen by itself.
 */
export function classifyBash(command: string): "read" | "write" | "capture" | "drive" {
  return onlyReads(command) ? "read" : (shellScreenKind(command) ?? "write");
}

export function classifyToolCall(
  toolName: string,
  input: Readonly<Record<string, unknown>>,
  screenMode?: ScreenMode,
): ToolCallClass {
  const surface = surfaceOf(toolName);
  if (isOwnScreenTool(toolName)) {
    return { surface, kind: "observe" };
  }
  const builtInTool = builtInScreenTool(toolName);
  if (builtInTool !== undefined) {
    return { surface, kind: builtInScreenStepKind(builtInTool, input) };
  }
  if (surface === "screen") {
    return { surface, kind: classifyScreenTool(screenToolName(toolName), input, screenMode) };
  }
  if (surface === "chat") {
    return { surface, kind: CHAT_READ_TOOLS.has(toolName) ? "read" : "write" };
  }
  if (shellStepKind(toolName) === "read") {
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
