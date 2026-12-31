export const BUILT_IN_SCREEN_SERVER_NAME = "screen";

const TOOL_PREFIX = `mcp__${BUILT_IN_SCREEN_SERVER_NAME}__`;

export type BuiltInScreenStepKind = "observe" | "point" | "capture" | "act" | "drive";

const KIND_ORDER: readonly BuiltInScreenStepKind[] = [
  "observe",
  "point",
  "capture",
  "act",
  "drive",
];

export const BUILT_IN_SCREEN_LOOK_TOOLS: ReadonlySet<string> = new Set([
  "active_context",
  "browser_window_tabs",
  "check_permissions",
  "clipboard_read",
  "end_session",
  "get_agent_cursor_state",
  "get_browser_state",
  "get_config",
  "get_desktop_state",
  "get_recording_state",
  "get_session",
  "get_window_state",
  "health_report",
  "list_apps",
  "list_sessions",
  "list_windows",
  "parse_visual_regions",
  "screen_lock",
  "start_session",
]);

export const BUILT_IN_SCREEN_POINT_TOOLS: ReadonlySet<string> = new Set([
  "hover",
  "set_agent_cursor",
]);

export const BUILT_IN_SCREEN_ACT_TOOLS: ReadonlySet<string> = new Set([
  "click",
  "drag",
  "scroll",
  "type_text",
  "press_key",
  "set_value",
  "invoke_menu",
  "launch_app",
  "select_browser_tab",
  "set_window_frame",
  "clipboard_write",
  "browser_prepare",
  "browser_cdp",
]);

export const BUILT_IN_SCREEN_DRIVE_TOOLS: ReadonlySet<string> = new Set([
  "bring_to_front",
  "kill_app",
  "set_config",
  "agent_display",
  "start_recording",
  "stop_recording",
  "check_for_update",
]);

export const BUILT_IN_SCREEN_BATCH_TOOL = "run_steps";

export function builtInScreenToolName(tool: string): string {
  return `${TOOL_PREFIX}${tool}`;
}

export function builtInScreenTool(toolName: string): string | undefined {
  return toolName.startsWith(TOOL_PREFIX) ? toolName.slice(TOOL_PREFIX.length) : undefined;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function takesTheForeground(...inputs: readonly Readonly<Record<string, unknown>>[]): boolean {
  return inputs.some(
    (input) => input.delivery_mode === "foreground" || input.foreground_fallback === true,
  );
}

function highest(kinds: readonly BuiltInScreenStepKind[]): BuiltInScreenStepKind {
  return kinds.reduce((most, kind) =>
    KIND_ORDER.indexOf(kind) > KIND_ORDER.indexOf(most) ? kind : most,
  );
}

function oneStepKind(
  tool: string,
  input: Readonly<Record<string, unknown>>,
  batch: Readonly<Record<string, unknown>> = {},
): BuiltInScreenStepKind {
  if (takesTheForeground(input, batch)) return "drive";
  if (BUILT_IN_SCREEN_LOOK_TOOLS.has(tool)) {
    return input.screenshot_out_file === undefined ? "observe" : "capture";
  }
  if (BUILT_IN_SCREEN_POINT_TOOLS.has(tool)) return "point";
  return BUILT_IN_SCREEN_ACT_TOOLS.has(tool) ? "act" : "drive";
}

function batchStep(
  step: unknown,
): readonly [tool: string, input: Readonly<Record<string, unknown>>] | undefined {
  if (!isRecord(step)) return undefined;
  if ("tool" in step) {
    if (typeof step.tool !== "string") return undefined;
    if (!("args" in step)) return [step.tool, step];
    return isRecord(step.args) ? [step.tool, step.args] : undefined;
  }
  const entries = Object.entries(step);
  const [only] = entries;
  return entries.length === 1 && only && isRecord(only[1]) ? [only[0], only[1]] : undefined;
}

export function builtInScreenStepKind(tool: string, input: unknown): BuiltInScreenStepKind {
  if (!isRecord(input)) return "drive";
  if (tool !== BUILT_IN_SCREEN_BATCH_TOOL) return oneStepKind(tool, input);
  const { steps } = input;
  if (!Array.isArray(steps) || steps.length === 0) return "drive";
  return highest(
    steps.map((step: unknown) => {
      const read = batchStep(step);
      return read ? oneStepKind(read[0], read[1], input) : "drive";
    }),
  );
}
