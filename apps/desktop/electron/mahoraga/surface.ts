import type { Surface } from "../../contracts/mahoraga";
import type { ActionKind } from "./levels";

export interface ToolCallClass {
  readonly surface: Surface;
  readonly kind: ActionKind;
}

const READ_TOOLS = new Set(["read", "grep", "find", "ls"]);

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
): ToolCallClass {
  if (READ_TOOLS.has(toolName)) {
    return { surface: "shell", kind: "read" };
  }
  if (toolName === "bash" && typeof input.command === "string") {
    return { surface: "shell", kind: classifyBash(input.command) };
  }
  return { surface: "shell", kind: "write" };
}
