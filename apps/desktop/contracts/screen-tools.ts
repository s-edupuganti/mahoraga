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

/**
 * Freefall's lines that never touch an app, with its other names for them. `point` shows a place
 * only with coordinates or an element number: with words, another model takes the step and can click.
 */
const DRAWS =
  /^[ \t]*(?:point[ \t]+(?:#\d+|-?\d+(?:\.\d+)?[ \t,]+-?\d+(?:\.\d+)?)|(?:ink[ \t]+)?(?:circle|arrow|highlight|box|rect|rectangle|clear|ellipse|oval|line|stroke|polyline|step|badge|label|card|callout|text|pen|marker|highlighter|erase|eraser|answer))(?![^ \t]).*$/i;
const WAITS = /^[ \t]*(?:wait|sleep)(?![^ \t]).*$/i;
const TELLS = /^[ \t]*(?:inspect|say|note|done|finish)(?![^ \t]).*$/i;

export function drawsOnScreen(line: string): boolean {
  return DRAWS.test(line);
}

export function waitsOnScreen(line: string): boolean {
  return WAITS.test(line);
}

export function waitsOrTells(line: string): boolean {
  return waitsOnScreen(line) || TELLS.test(line);
}

/** Whether an `act` step can only show something; false for any line that is not certain. */
export function onlyPoints(input: unknown): boolean {
  if (typeof input !== "object" || input === null || !("lines" in input)) return false;
  const { lines } = input;
  return (
    Array.isArray(lines) &&
    lines.length > 0 &&
    lines.every(
      (line: unknown) => typeof line === "string" && (drawsOnScreen(line) || waitsOrTells(line)),
    )
  );
}

export const SCREEN_DO = "screen_do";
export const SCREEN_TASK = "screen_task";
/** Hands screen work to the model the person chose for the screen, when it is not the chat's. */
export const SCREEN_WORK = "screen_work";

export function isFastScreenTool(toolName: string): boolean {
  return toolName === SCREEN_DO || toolName === SCREEN_TASK;
}

/** Mahoraga's own screen tools: each only makes steps of Freefall's, and those carry the level. */
export function isOwnScreenTool(toolName: string): boolean {
  return isFastScreenTool(toolName) || toolName === SCREEN_WORK;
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
