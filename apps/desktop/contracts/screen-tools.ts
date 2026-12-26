import { SCREEN_MCP_SERVER_NAME } from "./mahoraga";

const SCREEN_TOOL_PREFIX = `mcp__${SCREEN_MCP_SERVER_NAME}__freefall_`;

export const SCREEN_LOOK_TOOLS: ReadonlySet<string> = new Set([
  "observe",
  "decide",
  "task_status",
  "tasks",
  "stop",
]);

export function screenToolName(toolName: string): string | undefined {
  return toolName.startsWith(SCREEN_TOOL_PREFIX)
    ? toolName.slice(SCREEN_TOOL_PREFIX.length)
    : undefined;
}
