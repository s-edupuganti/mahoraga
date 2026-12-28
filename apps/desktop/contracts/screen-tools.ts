import { SCREEN_MCP_SERVER_NAME } from "./mahoraga";

const SCREEN_TOOL_PREFIX = `mcp__${SCREEN_MCP_SERVER_NAME}__freefall_`;

export const SCREEN_LOOK_TOOLS: ReadonlySet<string> = new Set([
  "observe",
  "decide",
  "task_status",
  "tasks",
  "stop",
]);

/** Tools that act, or only point, depending on the mode Freefall is in. */
export const SCREEN_ACT_TOOLS: ReadonlySet<string> = new Set(["act", "point", "run_task"]);

export const SCREEN_DO = "screen_do";
export const SCREEN_TASK = "screen_task";

export function isFastScreenTool(toolName: string): boolean {
  return toolName === SCREEN_DO || toolName === SCREEN_TASK;
}

export function freefallToolName(tool: string): string {
  return `${SCREEN_TOOL_PREFIX}${tool}`;
}

export function screenToolName(toolName: string): string | undefined {
  return toolName.startsWith(SCREEN_TOOL_PREFIX)
    ? toolName.slice(SCREEN_TOOL_PREFIX.length)
    : undefined;
}

/** A screen step's result details with the mode the step ran in; read back by `screenModeOf`. */
export function withScreenMode(details: unknown, screenMode: string): Record<string, unknown> {
  return { ...(typeof details === "object" ? details : undefined), screenMode };
}

/** The mode a saved or live tool row says its screen step ran in. */
export function screenModeOf(output: unknown): unknown {
  if (typeof output !== "object" || output === null || !("details" in output)) {
    return undefined;
  }
  const { details } = output;
  return typeof details === "object" && details !== null && "screenMode" in details
    ? details.screenMode
    : undefined;
}

/** Whether a mode only shows where to act or really acts; undefined when the mode is not known. */
export function screenModeEffect(mode: unknown): "points" | "acts" | undefined {
  if (mode === "dry-run" || mode === "guide") return "points";
  return mode === "background" || mode === "drive" ? "acts" : undefined;
}

export const SCREEN_MODES = ["dry-run", "guide", "background", "drive"] as const;
export type ScreenMode = (typeof SCREEN_MODES)[number];

export function asScreenMode(value: unknown): ScreenMode | undefined {
  return SCREEN_MODES.find((mode) => mode === value);
}

/** The mode Freefall names in its own reply, as to a look. */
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
