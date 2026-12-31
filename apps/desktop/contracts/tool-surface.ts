import { SCREEN_MCP_SERVER_NAME, type Surface } from "./mahoraga";
import { builtInScreenTool } from "./screen-driver-tools";
import { isOwnScreenTool } from "./screen-tools";

const SHELL_TOOLS = {
  read: "read",
  grep: "read",
  find: "read",
  ls: "read",
  edit: "edit",
  write: "edit",
  bash: "run",
  powershell: "run",
} as const;
const SCREEN_TOOL_PREFIX = `mcp__${SCREEN_MCP_SERVER_NAME}__`;

export function surfaceOf(toolName: string): Surface {
  if (
    toolName.startsWith(SCREEN_TOOL_PREFIX) ||
    builtInScreenTool(toolName) !== undefined ||
    isOwnScreenTool(toolName)
  ) {
    return "screen";
  }
  return shellStepKind(toolName) === undefined ? "chat" : "shell";
}

/** What a shell tool does by its name alone; a command that `run`s may still only read. */
export function shellStepKind(toolName: string): "read" | "edit" | "run" | undefined {
  return Object.hasOwn(SHELL_TOOLS, toolName)
    ? SHELL_TOOLS[toolName as keyof typeof SHELL_TOOLS]
    : undefined;
}
