import { SCREEN_MCP_SERVER_NAME, type Surface } from "./mahoraga";
import { isFastScreenTool } from "./screen-tools";

const SHELL_TOOLS = new Set(["read", "grep", "find", "ls", "bash", "powershell", "edit", "write"]);
const SCREEN_TOOL_PREFIX = `mcp__${SCREEN_MCP_SERVER_NAME}__`;

export function surfaceOf(toolName: string): Surface {
  if (toolName.startsWith(SCREEN_TOOL_PREFIX) || isFastScreenTool(toolName)) {
    return "screen";
  }
  return SHELL_TOOLS.has(toolName) ? "shell" : "chat";
}
