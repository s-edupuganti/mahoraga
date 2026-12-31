import { expect, test } from "@playwright/test";
import { PERMISSION_LEVELS } from "../../contracts/mahoraga";
import {
  BUILT_IN_SCREEN_ACT_TOOLS,
  BUILT_IN_SCREEN_BATCH_TOOL,
  BUILT_IN_SCREEN_DRIVE_TOOLS,
  BUILT_IN_SCREEN_LOOK_TOOLS,
  BUILT_IN_SCREEN_POINT_TOOLS,
  builtInScreenStepKind,
  builtInScreenToolName,
} from "../../contracts/screen-driver-tools";
import { surfaceOf } from "../../contracts/tool-surface";
import { decide, requiredLevel } from "../../electron/mahoraga/levels";
import { classifyToolCall } from "../../electron/mahoraga/surface";

const DRIVER_TOOLS = [
  "active_context",
  "agent_display",
  "bring_to_front",
  "browser_cdp",
  "browser_prepare",
  "browser_window_tabs",
  "check_for_update",
  "check_permissions",
  "click",
  "clipboard_read",
  "clipboard_write",
  "drag",
  "end_session",
  "get_agent_cursor_state",
  "get_browser_state",
  "get_config",
  "get_desktop_state",
  "get_recording_state",
  "get_session",
  "get_window_state",
  "health_report",
  "hover",
  "invoke_menu",
  "kill_app",
  "launch_app",
  "list_apps",
  "list_sessions",
  "list_windows",
  "parse_visual_regions",
  "press_key",
  "run_steps",
  "screen_lock",
  "scroll",
  "select_browser_tab",
  "set_agent_cursor",
  "set_config",
  "set_value",
  "set_window_frame",
  "start_recording",
  "start_session",
  "stop_recording",
  "type_text",
];
const MADE_UP = "summon_dragon";
const GROUPS = [
  BUILT_IN_SCREEN_LOOK_TOOLS,
  BUILT_IN_SCREEN_POINT_TOOLS,
  BUILT_IN_SCREEN_ACT_TOOLS,
  BUILT_IN_SCREEN_DRIVE_TOOLS,
  new Set([BUILT_IN_SCREEN_BATCH_TOOL]),
];
const INPUTS: readonly Readonly<Record<string, unknown>>[] = [
  {},
  { delivery_mode: "foreground" },
  { foreground_fallback: true },
  { screenshot_out_file: "/tmp/picture.png" },
  { steps: [{ tool: "click", args: { x: 1, y: 2 } }] },
  { steps: [{ tool: MADE_UP }] },
  { steps: "not a list" },
];

test("every tool of the driver is in exactly one group", () => {
  for (const tool of DRIVER_TOOLS) {
    expect(GROUPS.filter((group) => group.has(tool)).length, tool).toBe(1);
  }
  expect(GROUPS.reduce((count, group) => count + group.size, 0)).toBe(DRIVER_TOOLS.length);
});

test("the driver's tools are screen steps, and Freefall's stay what they were", () => {
  for (const tool of [...DRIVER_TOOLS, MADE_UP]) {
    expect(surfaceOf(builtInScreenToolName(tool)), tool).toBe("screen");
  }
  expect(surfaceOf("mcp__screenshots__take")).toBe("chat");
  expect(classifyToolCall("mcp__freefall__freefall_observe", {})).toEqual({
    surface: "screen",
    kind: "observe",
  });
  expect(
    classifyToolCall("mcp__freefall__freefall_act", { lines: ["click 1 2"] }, "drive"),
  ).toEqual({ surface: "screen", kind: "drive" });
});

test("at Drive no screen step asks, whatever the tool and whatever it is given", () => {
  for (const tool of [...DRIVER_TOOLS, MADE_UP]) {
    for (const input of INPUTS) {
      const { surface, kind } = classifyToolCall(builtInScreenToolName(tool), input);
      expect(surface, tool).toBe("screen");
      expect(decide("drive", kind), `${tool} ${JSON.stringify(input)}`).toBe("allow");
    }
  }
});

test("each group needs its own level, and below it the level check asks", () => {
  const needs = (tool: string, input: Readonly<Record<string, unknown>> = {}) =>
    requiredLevel(classifyToolCall(builtInScreenToolName(tool), input).kind);
  for (const tool of BUILT_IN_SCREEN_LOOK_TOOLS) expect(needs(tool), tool).toBe("look");
  for (const tool of BUILT_IN_SCREEN_POINT_TOOLS) expect(needs(tool), tool).toBe("point");
  for (const tool of BUILT_IN_SCREEN_ACT_TOOLS) expect(needs(tool), tool).toBe("act");
  for (const tool of BUILT_IN_SCREEN_DRIVE_TOOLS) expect(needs(tool), tool).toBe("drive");
  for (const tool of DRIVER_TOOLS) {
    const { kind } = classifyToolCall(builtInScreenToolName(tool), {});
    for (const level of PERMISSION_LEVELS) {
      const enough =
        PERMISSION_LEVELS.indexOf(level) >= PERMISSION_LEVELS.indexOf(requiredLevel(kind));
      const expected = enough ? "allow" : level === "talk" ? "block" : "ask";
      expect(decide(level, kind), `${tool} at ${level}`).toBe(expected);
    }
  }
});

test("a tool nobody classified needs Drive", () => {
  expect(builtInScreenStepKind(MADE_UP, {})).toBe("drive");
  expect(builtInScreenStepKind("click", undefined)).toBe("drive");
  expect(builtInScreenStepKind("click", "x")).toBe("drive");
});

test("taking the foreground needs Drive, and a look that writes a file needs Write", () => {
  expect(builtInScreenStepKind("click", { x: 1, y: 2 })).toBe("act");
  expect(builtInScreenStepKind("click", { x: 1, y: 2, delivery_mode: "foreground" })).toBe("drive");
  expect(builtInScreenStepKind("type_text", { text: "a", delivery_mode: "background" })).toBe(
    "act",
  );
  expect(builtInScreenStepKind("hover", { x: 1, y: 2, delivery_mode: "foreground" })).toBe("drive");
  expect(builtInScreenStepKind("get_window_state", { pid: 1 })).toBe("observe");
  expect(builtInScreenStepKind("get_window_state", { screenshot_out_file: "/tmp/a.png" })).toBe(
    "capture",
  );
});

test("a batch counts as its highest step", () => {
  const batch = (input: Readonly<Record<string, unknown>>) =>
    builtInScreenStepKind(BUILT_IN_SCREEN_BATCH_TOOL, input);
  expect(batch({ steps: [{ tool: "hover", args: { x: 1, y: 2 } }] })).toBe("point");
  expect(
    batch({
      steps: [
        { tool: "hover", args: { x: 1, y: 2 } },
        { tool: "set_value", args: { element_token: "s00000001:3", value: "Lima" } },
        { tool: "press_key", key: "enter" },
        { type_text: { text: "a" } },
      ],
    }),
  ).toBe("act");
  expect(batch({ steps: [{ tool: "click", args: { delivery_mode: "foreground" } }] })).toBe(
    "drive",
  );
  expect(batch({ delivery_mode: "foreground", steps: [{ tool: "hover", args: {} }] })).toBe(
    "drive",
  );
  expect(batch({ foreground_fallback: true, steps: [{ tool: "click", args: {} }] })).toBe("drive");
  expect(
    batch({
      steps: [
        { tool: "click", args: {} },
        { tool: MADE_UP, args: {} },
      ],
    }),
  ).toBe("drive");
  for (const unreadable of [
    { steps: [] },
    { steps: ["click"] },
    { steps: [{ tool: 7 }] },
    { steps: [{ tool: "click", args: "x" }] },
    { steps: [{ click: {}, hover: {} }] },
    {},
  ]) {
    expect(batch(unreadable), JSON.stringify(unreadable)).toBe("drive");
  }
});
