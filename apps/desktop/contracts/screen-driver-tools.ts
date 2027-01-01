export const BUILT_IN_SCREEN_SERVER_NAME = "mahoraga_screen";

const TOOL_PREFIX = `mcp__${BUILT_IN_SCREEN_SERVER_NAME}__`;

export type BuiltInScreenStepKind = "observe" | "point" | "capture" | "act" | "drive";

const KIND_ORDER: readonly BuiltInScreenStepKind[] = [
  "observe",
  "point",
  "capture",
  "act",
  "drive",
];

export const BUILT_IN_SCREEN_BATCH_TOOL = "run_steps";

const TOOL_KINDS: Readonly<Record<string, "observe" | "point" | "act" | "drive">> = {
  active_context: "observe",
  browser_window_tabs: "observe",
  check_permissions: "observe",
  clipboard_read: "observe",
  end_session: "observe",
  get_agent_cursor_state: "observe",
  get_browser_state: "observe",
  get_config: "observe",
  get_desktop_state: "observe",
  get_recording_state: "observe",
  get_session: "observe",
  get_window_state: "observe",
  health_report: "observe",
  list_apps: "observe",
  list_sessions: "observe",
  list_windows: "observe",
  parse_visual_regions: "observe",
  screen_lock: "observe",
  start_session: "observe",
  hover: "point",
  set_agent_cursor: "point",
  click: "act",
  drag: "act",
  scroll: "act",
  type_text: "act",
  press_key: "act",
  set_value: "act",
  invoke_menu: "act",
  launch_app: "act",
  select_browser_tab: "act",
  set_window_frame: "act",
  clipboard_write: "act",
  browser_prepare: "act",
  browser_cdp: "act",
  bring_to_front: "drive",
  kill_app: "drive",
  set_config: "drive",
  agent_display: "drive",
  start_recording: "drive",
  stop_recording: "drive",
  check_for_update: "drive",
};

export const BUILT_IN_SCREEN_TOOLS: readonly string[] = [
  ...Object.keys(TOOL_KINDS),
  BUILT_IN_SCREEN_BATCH_TOOL,
];

export function builtInScreenToolName(tool: string): string {
  return `${TOOL_PREFIX}${tool}`;
}

export function builtInScreenTool(toolName: string): string | undefined {
  return toolName.startsWith(TOOL_PREFIX) ? toolName.slice(TOOL_PREFIX.length) : undefined;
}

export type Input = Readonly<Record<string, unknown>>;

export function isRecord(value: unknown): value is Input {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function given(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function takesForeground({ delivery_mode: mode, foreground_fallback: fallback }: Input): boolean {
  return (given(mode) && mode !== "background") || (given(fallback) && fallback !== false);
}

export function takesDesktop({ scope, target }: Input): boolean {
  return (
    (given(scope) && scope !== "window") ||
    (given(target) && !(isRecord(target) && target.kind === "window"))
  );
}

function takesOver(input: Input): boolean {
  return takesForeground(input) || takesDesktop(input);
}

function highest(kinds: readonly BuiltInScreenStepKind[]): BuiltInScreenStepKind {
  return kinds.reduce((most, kind) =>
    KIND_ORDER.indexOf(kind) > KIND_ORDER.indexOf(most) ? kind : most,
  );
}

function oneStepKind(tool: string, input: Input, batch: Input = {}): BuiltInScreenStepKind {
  if (takesOver(input) || takesOver(batch)) return "drive";
  const kind = Object.hasOwn(TOOL_KINDS, tool) ? TOOL_KINDS[tool] : undefined;
  if (kind === "observe" && given(input.screenshot_out_file)) return "capture";
  return kind ?? "drive";
}

export function batchStep(step: unknown): readonly [tool: string, input: Input] | undefined {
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

function batchReadKind(observe: unknown, batch: Input): BuiltInScreenStepKind {
  if (!given(observe) || typeof observe === "boolean") return "observe";
  return isRecord(observe) ? oneStepKind("get_window_state", observe, batch) : "drive";
}

export function builtInScreenStepKind(tool: string, input: unknown): BuiltInScreenStepKind {
  if (!isRecord(input)) return "drive";
  if (tool !== BUILT_IN_SCREEN_BATCH_TOOL) return oneStepKind(tool, input);
  const { steps, observe } = input;
  if (!Array.isArray(steps) || steps.length === 0) return "drive";
  return highest([
    batchReadKind(observe, input),
    ...steps.map((step: unknown) => {
      const read = batchStep(step);
      return read ? oneStepKind(read[0], read[1], input) : "drive";
    }),
  ]);
}

/** Whether a tool of the driver only looks, whatever it is given. */
export function builtInScreenLooks(tool: string): boolean {
  return builtInScreenStepKind(tool, {}) === "observe";
}

export function builtInScreenTakeover(
  tool: string,
  input: unknown,
): { readonly foreground: boolean; readonly desktop: boolean } {
  if (!isRecord(input)) return { foreground: false, desktop: false };
  const batch = tool === BUILT_IN_SCREEN_BATCH_TOOL;
  const steps: readonly unknown[] = batch && Array.isArray(input.steps) ? input.steps : [];
  const inputs: readonly Input[] = [
    input,
    ...(batch && isRecord(input.observe) ? [input.observe] : []),
    ...steps.map((step) => batchStep(step)?.[1] ?? {}),
  ];
  return {
    foreground: tool === "bring_to_front" || inputs.some(takesForeground),
    desktop: inputs.some(takesDesktop),
  };
}

const PICTURE_FIELDS: ReadonlySet<string> = new Set(["screenshot_out_file", "debug_image_out"]);

export function builtInScreenPictures(input: unknown): readonly string[] {
  if (Array.isArray(input)) return input.flatMap(builtInScreenPictures);
  if (!isRecord(input)) return [];
  return Object.entries(input).flatMap(([key, value]) =>
    PICTURE_FIELDS.has(key) && typeof value === "string" ? [value] : builtInScreenPictures(value),
  );
}
