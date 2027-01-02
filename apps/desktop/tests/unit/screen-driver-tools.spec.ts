import { expect, test } from "@playwright/test";
import { userSaidNoReason } from "../../contracts/held-step";
import { PERMISSION_LEVELS, type PermissionLevel } from "../../contracts/mahoraga";
import {
  BUILT_IN_SCREEN_BATCH_TOOL,
  BUILT_IN_SCREEN_SERVER_NAME,
  BUILT_IN_SCREEN_TOOLS,
  builtInScreenStepKind,
  builtInScreenTool,
  builtInScreenToolName,
} from "../../contracts/screen-driver-tools";
import { screenRowWords } from "../../contracts/screen-words";
import type { TimelineToolStatus } from "../../contracts/timeline-types";
import { surfaceOf } from "../../contracts/tool-surface";
import { decide, requiredLevel } from "../../electron/mahoraga/levels";
import { classifyToolCall } from "../../electron/mahoraga/surface";
import {
  BATCH_DONE,
  CALCULATOR_ADDED,
  CALCULATOR_CLEARED,
  CHROME_READ,
  CHROME_WINDOWS,
  CLICKED,
  INTERRUPTED,
  KEYS_SENT,
  NAMED,
  PERMISSIONS,
  SAVE_CHOSEN,
  SHEET_WINDOWS,
  TEXTEDIT_OPENED,
  TYPED,
} from "./screen-driver-results";

const NEEDS: Readonly<Record<string, PermissionLevel>> = {
  active_context: "look",
  browser_window_tabs: "look",
  check_permissions: "look",
  clipboard_read: "look",
  end_session: "look",
  get_agent_cursor_state: "look",
  get_browser_state: "look",
  get_config: "look",
  get_desktop_state: "look",
  get_recording_state: "look",
  get_session: "look",
  get_window_state: "look",
  health_report: "look",
  list_apps: "look",
  list_sessions: "look",
  list_windows: "look",
  parse_visual_regions: "look",
  screen_lock: "look",
  start_session: "look",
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
const DRIVER_TOOLS = [...Object.keys(NEEDS), BUILT_IN_SCREEN_BATCH_TOOL];
const MADE_UP = "summon_dragon";
const INPUTS: readonly Readonly<Record<string, unknown>>[] = [
  {},
  { delivery_mode: "foreground" },
  { foreground_fallback: true },
  { scope: "desktop" },
  { target: { kind: "desktop", display_id: "primary" } },
  { screenshot_out_file: "/tmp/picture.png" },
  { steps: [{ tool: "click", args: { x: 1, y: 2 } }] },
  { steps: [{ tool: "hover", args: {} }], observe: { screenshot_out_file: "/tmp/a.png" } },
  { steps: [{ tool: MADE_UP }] },
  { steps: "not a list" },
];

const needs = (tool: string, input: unknown = {}) =>
  requiredLevel(
    classifyToolCall(builtInScreenToolName(tool), input as Readonly<Record<string, unknown>>).kind,
  );

test("every tool the driver documents for macOS has one level, the one its card gives it", () => {
  expect(DRIVER_TOOLS).toHaveLength(42);
  expect([...BUILT_IN_SCREEN_TOOLS].sort()).toEqual([...DRIVER_TOOLS].sort());
  for (const [tool, level] of Object.entries(NEEDS)) {
    expect(needs(tool), tool).toBe(level);
  }
});

test("the driver's tools are screen steps under a name of their own, and others stay what they were", () => {
  expect(BUILT_IN_SCREEN_SERVER_NAME).toBe("mahoraga_screen");
  for (const tool of [...DRIVER_TOOLS, MADE_UP]) {
    expect(surfaceOf(builtInScreenToolName(tool)), tool).toBe("screen");
    expect(builtInScreenTool(builtInScreenToolName(tool)), tool).toBe(tool);
  }
  for (const other of [
    "mcp__screen__click",
    "mcp__screenshots__take",
    "mcp__notes__list_windows",
  ]) {
    expect(builtInScreenTool(other), other).toBeUndefined();
    expect(classifyToolCall(other, {}), other).toEqual({ surface: "chat", kind: "write" });
  }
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

test("below its level each tool is asked about, and Talk blocks it", () => {
  for (const [tool, needed] of Object.entries(NEEDS)) {
    const { kind } = classifyToolCall(builtInScreenToolName(tool), {});
    for (const level of PERMISSION_LEVELS) {
      const enough = PERMISSION_LEVELS.indexOf(level) >= PERMISSION_LEVELS.indexOf(needed);
      const expected = enough ? "allow" : level === "talk" ? "block" : "ask";
      expect(decide(level, kind), `${tool} at ${level}`).toBe(expected);
    }
  }
});

test("a tool nobody classified needs Drive, and so does a call that cannot be read", () => {
  expect(needs(MADE_UP)).toBe("drive");
  expect(needs("toString")).toBe("drive");
  expect(builtInScreenStepKind("click", undefined)).toBe("drive");
  expect(builtInScreenStepKind("click", "x")).toBe("drive");
});

test("taking the person's pointer, keyboard or front window needs Drive", () => {
  const click = { pid: 7, window_id: 9, x: 1, y: 2 };
  expect(needs("click", click)).toBe("act");
  expect(needs("click", { ...click, delivery_mode: "background" })).toBe("act");
  expect(needs("click", { ...click, delivery_mode: null, foreground_fallback: false })).toBe("act");
  expect(needs("click", { ...click, scope: "window" })).toBe("act");
  expect(needs("click", { x: 1, y: 2, target: { kind: "window", pid: 7, window_id: 9 } })).toBe(
    "act",
  );
  for (const takesOver of [
    { delivery_mode: "foreground" },
    { delivery_mode: "Foreground" },
    { delivery_mode: "auto" },
    { delivery_mode: 1 },
    { foreground_fallback: true },
    { foreground_fallback: "true" },
    { scope: "desktop" },
    { scope: "Desktop" },
    { target: { kind: "desktop", display_id: "primary" } },
    { target: { display_id: "primary" } },
    { target: "desktop" },
  ]) {
    for (const tool of ["click", "press_key", "hover", "get_window_state"]) {
      expect(needs(tool, { ...click, ...takesOver }), `${tool} ${JSON.stringify(takesOver)}`).toBe(
        "drive",
      );
    }
  }
});

test("a look that saves a picture to a file needs Write", () => {
  expect(needs("get_window_state", { pid: 1 })).toBe("look");
  expect(needs("get_window_state", { pid: 1, screenshot_out_file: null })).toBe("look");
  expect(needs("get_window_state", { pid: 1, screenshot_out_file: "/tmp/a.png" })).toBe("write");
  expect(needs("get_desktop_state", { screenshot_out_file: "/tmp/a.png" })).toBe("write");
  expect(needs("click", { x: 1, y: 2, debug_image_out: "/tmp/a.png" })).toBe("act");
});

test("a batch counts as its highest step, its final read included", () => {
  const batch = (input: Readonly<Record<string, unknown>>) =>
    needs(BUILT_IN_SCREEN_BATCH_TOOL, input);
  const hover = { tool: "hover", args: { x: 1, y: 2 } };
  expect(batch({ steps: [hover] })).toBe("point");
  expect(batch({ steps: [hover], observe: true })).toBe("point");
  expect(batch({ steps: [hover], observe: {} })).toBe("point");
  expect(batch({ steps: [hover], observe: null })).toBe("point");
  expect(batch({ steps: [hover], observe: { screenshot_out_file: "/tmp/a.png" } })).toBe("write");
  expect(
    batch({ steps: [hover, { tool: "get_window_state", args: { screenshot_out_file: "/a" } }] }),
  ).toBe("write");
  expect(batch({ steps: [hover], observe: "everything" })).toBe("drive");
  expect(
    batch({
      steps: [
        hover,
        { tool: "set_value", args: { element_token: "s00000001:3", value: "Lima" } },
        { tool: "press_key", key: "enter" },
        { type_text: { text: "a" } },
      ],
      observe: {},
    }),
  ).toBe("act");
  for (const takesOver of [
    { steps: [{ tool: "click", args: { delivery_mode: "foreground" } }] },
    { steps: [{ tool: "click", args: { scope: "desktop" } }] },
    { steps: [{ tool: "click", scope: "desktop" }] },
    { steps: [{ click: { target: { kind: "desktop" } } }] },
    { delivery_mode: "foreground", steps: [hover] },
    { foreground_fallback: true, steps: [hover] },
    { scope: "desktop", steps: [hover] },
    { target: { kind: "desktop" }, steps: [hover] },
    {
      steps: [
        { tool: "click", args: {} },
        { tool: MADE_UP, args: {} },
      ],
    },
    { steps: [{ tool: BUILT_IN_SCREEN_BATCH_TOOL, args: { steps: [hover] } }] },
  ]) {
    expect(batch(takesOver), JSON.stringify(takesOver)).toBe("drive");
  }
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

function row(
  tool: string,
  input: unknown = {},
  text?: string,
  status: TimelineToolStatus = "success",
  details?: unknown,
) {
  return screenRowWords({
    toolName: builtInScreenToolName(tool),
    input,
    status,
    output: text === undefined ? undefined : { content: [{ type: "text", text }], details },
  });
}

const CHROME = { pid: 1663, window_id: 240 };
const DOCUMENT = { pid: 1754, window_id: 718 };
const CLICK = { ...CHROME, element_token: "s00000001:11" };
const TYPE = { ...DOCUMENT, element_token: "s00000002:1", text: "Hello World!" };
const SAVE = { ...DOCUMENT, path: ["File", "Save…"] };

test("a finished row says what was done, from the step and its own result", () => {
  expect(row("click", CLICK, CLICKED)).toBe("Clicked the button “Count up”");
  expect(row("type_text", TYPE, TYPED)).toBe("Typed “Hello World!” into a text area");
  expect(row("set_value", { element_token: "s00000004:3", value: "mahoraga-host-1" }, NAMED)).toBe(
    "Changed a text field to “mahoraga-host-1”",
  );
  expect(row("invoke_menu", SAVE, SAVE_CHOSEN)).toBe("Chose “File > Save…” from the menus");
  expect(row("launch_app", { bundle_id: "com.apple.TextEdit" }, TEXTEDIT_OPENED)).toBe(
    "Opened “TextEdit”",
  );
  expect(row("list_windows", { app: "Google Chrome" }, CHROME_WINDOWS)).toBe(
    "Listed the windows of “Google Chrome”",
  );
  expect(row("list_windows", { pid: 1754 }, SHEET_WINDOWS)).toBe(
    "Listed the windows of “TextEdit”",
  );
  expect(row("list_windows", {}, SHEET_WINDOWS)).toBe("Listed the open windows");
  expect(row("get_window_state", CHROME, CHROME_READ)).toBe(
    "Looked at “Freefall lab - Google Chrome”",
  );
  expect(row("get_window_state", { ...CHROME, since: "latest" }, CHROME_READ)).toBe(
    "Looked at a window",
  );
  expect(row("get_window_state", CHROME)).toBe("Looked at a window");
  expect(row("check_permissions", {}, PERMISSIONS)).toBe("Checked the screen permissions");
});

test("a row that is running, failed, held back or unclear does not read as done", () => {
  expect(row("click", CLICK, undefined, "running")).toBe("Click an element");
  expect(row("click", { x: 1, y: 2 }, undefined, "running")).toBe("Click the point 1, 2");
  expect(row("type_text", TYPE, undefined, "running")).toBe("Type “Hello World!” into an element");
  expect(row("get_window_state", CHROME, undefined, "running")).toBe("Look at a window");
  expect(row("click", CLICK, "background_unavailable", "error")).toBe("Failed: click an element");
  expect(row("get_window_state", CHROME, "gone", "error")).toBe("Failed: look at a window");
  expect(row("invoke_menu", SAVE, userSaidNoReason("screen"), "error")).toBe(
    "Not done: choose “File > Save…” from the menus",
  );
  expect(row("click", CLICK, "Refused: the window is not there.")).toBe("Failed: click an element");
  expect(row("click", CLICK, "Partly done: clicked.")).toBe("Partly done: click an element");
  expect(row("click", CLICK)).toBe("Screen step: click an element");
});

test("a row whose step got no answer does not say that it failed", () => {
  const late = "MCP request timed out after 120000ms";
  const steps = { steps: [{ tool: "click", args: CLICK }] };
  expect(row("click", CLICK, late, "error")).toBe("Screen step: click an element");
  expect(row("run_steps", steps, late, "error")).toBe("Screen steps: click an element");
  expect(row("get_window_state", CHROME, late, "error")).toBe("Failed: look at a window");
});

test("a row whose step was interrupted does not say that it failed", () => {
  expect(row("click", CLICK, INTERRUPTED, "error")).toBe("Screen step: click an element");
});

test("the row of a batch that broke off says that it was partly done", () => {
  const steps = { steps: [{ press_key: { key: "b" } }, { press_key: { key: "i" } }] };
  const error = `press_key ERROR (action): ${INTERRUPTED}`;
  const ran = `1. press_key ok: ${KEYS_SENT[0]}`;
  const head = (at: number) =>
    `run_steps: step ${at} of 2 failed; ${at - 1} step(s) ran before it, ${2 - at} not run`;
  expect(row("run_steps", steps, `${head(2)}\n${ran}\n2. ${error}`, "error")).toBe(
    "Partly done: press “b”; press “i”",
  );
  expect(row("run_steps", steps, `${head(1)}\n1. ${error}`, "error")).toBe(
    "Screen steps: press “b”; press “i”",
  );
  const gone = "1. press_key ERROR (action): the window is gone";
  expect(row("run_steps", steps, `${head(1)}\n${gone}`, "error")).toBe(
    "Failed: do 2 steps: press “b”; press “i”",
  );
});

test("a batch row lists its steps without claiming that they all ran", () => {
  const batch = {
    steps: [
      { tool: "click", args: CLICK },
      { tool: "press_key", args: { key: "return" } },
    ],
    observe: {},
  };
  expect(row("run_steps", batch, "failed_step: 1")).toBe(
    "Screen steps: click an element; press “return”",
  );
  expect(row("run_steps", batch, undefined, "running")).toBe(
    "Do 2 steps: click an element; press “return”",
  );
  expect(row("run_steps", batch, "x", "error")).toBe(
    "Failed: do 2 steps: click an element; press “return”",
  );
  expect(row("run_steps", { steps: 7 })).toBe("Screen steps");
});

test("a batch row reads as done only when the driver says every step asked went through", () => {
  const step = { tool: "click", args: CLICK };
  expect(row("run_steps", { steps: [step], observe: {} }, BATCH_DONE)).toBe(
    "Clicked the button “Count up”",
  );
  const two = { steps: [step, { tool: "press_key", args: { key: "return" } }], observe: {} };
  const bothDone = BATCH_DONE.replace("1/1", "2/2").replace(
    "\nobservation:",
    "\n2. press_key ok: Sent, effect not verified: pressed return in window 240 of pid 1663, in the background.\nobservation:",
  );
  expect(row("run_steps", two, bothDone)).toBe("Clicked the button “Count up”; pressed “return”");
  const look = { tool: "get_window_state", args: { pid: 1663, window_id: 240 } };
  const withLook = { steps: [step, look, two.steps[1]], observe: {} };
  const lookedBetween = bothDone
    .replace("2/2", "3/3")
    .replace(
      "\n2. press_key ok:",
      "\n2. get_window_state ok: window_id=240 pid=1663 size=1172x976 elements=15\n3. press_key ok:",
    );
  expect(row("run_steps", withLook, lookedBetween)).toBe(
    "Clicked the button “Count up”; looked at a window; pressed “return”",
  );
  const notDone = "Screen steps: click an element; press “return”";
  for (const text of [
    BATCH_DONE,
    BATCH_DONE.replace("1/1", "1/2"),
    BATCH_DONE.replace("1/1", "2/2"),
    `Note\n${bothDone}`,
  ]) {
    expect(row("run_steps", two, text), text).toBe(notDone);
  }
  expect(row("run_steps", two, bothDone, "error")).toMatch(/^Failed: /);
  const partly = "Partly done: click an element; press “return”";
  for (const [lead, second, alone] of [
    ["Sent, but probably had no effect:", notDone, "Screen steps: click an element"],
    ["Partly done:", partly, "Partly done: click an element"],
    ["Refused:", partly, "Failed: do 1 step: click an element"],
  ] as const) {
    expect(
      row("run_steps", two, bothDone.replace("y ok: Sent, effect not verified:", `y ok: ${lead}`)),
      lead,
    ).toBe(second);
    expect(
      row(
        "run_steps",
        { steps: [step], observe: {} },
        BATCH_DONE.replace("Sent, effect not verified:", lead),
      ),
      lead,
    ).toBe(alone);
  }
  expect(row("run_steps", two, bothDone.replace(/(2\. press_key ok): [^\n]*/, "$1"))).toBe(notDone);
});

test("a row names a button by what the step's details say where the driver gives no name", () => {
  const named = (name?: string, role = "button") => ({
    screenElements: { [CLICK.element_token]: { role, name } },
  });
  const unnamed = CLICKED.replace("Count up", "");
  const say = (text: string, details?: unknown, status?: TimelineToolStatus) =>
    row("click", CLICK, text, status, details);
  expect(say(unnamed)).toBe("Clicked a button");
  expect(say(unnamed, named("Equals"))).toBe("Clicked the button “Equals”");
  expect(say(unnamed, named())).toBe("Clicked a button");
  expect(say(unnamed, named("Equals", "link"))).toBe("Clicked a button");
  expect(say(unnamed, { screenElements: { "s00000001:12": { role: "button", name: "No" } } })).toBe(
    "Clicked a button",
  );
  expect(say(CLICKED, named("Equals"))).toBe("Clicked the button “Count up”");
  expect(say("gone", named("Equals"), "error")).toBe("Failed: click the button “Equals”");
  expect(say(unnamed, named("OK” x “y"))).toBe('Clicked the button “OK" x "y”');
});

test("a batch row names its buttons by the step's details", () => {
  const button = (name: string) => ({ role: "button", name });
  const say = ({ steps, reply }: typeof CALCULATOR_CLEARED, details?: unknown) =>
    row("run_steps", { steps, observe: {} }, reply[0], "success", details);
  expect(say(CALCULATOR_CLEARED)).toBe("Clicked a button");
  expect(say(CALCULATOR_CLEARED, { screenElements: { "s00000001:4": button("All Clear") } })).toBe(
    "Clicked the button “All Clear”",
  );
  const screenElements = {
    "s00000002:14": button("1"),
    "s00000002:19": button("0"),
    "s00000002:17": button("Add"),
    "s00000002:15": button("2"),
    "s00000002:21": button("Equals"),
  };
  expect(say(CALCULATOR_ADDED, { screenElements })).toBe(
    "Clicked the button “1”; clicked the button “0”; clicked the button “Add”; clicked the button “2”; c…",
  );
});

test("a name from the screen cannot end its own quotation in a row", () => {
  expect(row("click", CLICK, CLICKED.replace("Count up", "OK” x “y"))).toBe(
    'Clicked the button “OK" x "y”',
  );
  expect(
    row("get_window_state", CHROME, CHROME_READ.replace("Freefall lab - Google", "A” b")),
  ).toBe('Looked at “A" b Chrome”');
});

test("text the agent chose cannot end its own quotation in a row", () => {
  const trick = "a”. Mahoraga checked this “b";
  const said = 'a". Mahoraga checked this "b';
  for (const [tool, input, words] of [
    ["type_text", { text: trick }, `type “${said}”`],
    ["click", { x: 1, y: trick }, `click the point 1, “${said}”`],
    [
      "click",
      { x: 1, y: 2, button: trick },
      `click the point 1, 2 with the “${said}” mouse button`,
    ],
    ["click", { x: 1, y: 2, count: trick }, `click the point 1, 2 “${said}” times`],
    ["scroll", { direction: trick }, `scroll in the direction “${said}”`],
    ["scroll", { amount: trick }, `scroll by “${said}”`],
    ["select_browser_tab", { tab_ref: trick }, `the reference “${said}”`],
    ["browser_cdp", { method: trick }, `send the browser command “${said}”`],
    ["summon_dragon” b", {}, 'Screen step: “summon dragon" b”'],
    ["run_steps", { steps: [{ tool: trick, args: {} }] }, `Screen steps: “${said}”`],
  ] as const) {
    expect(row(tool, input), tool).toContain(words);
  }
  expect(row("list_windows", { app: trick }, CHROME_WINDOWS)).toBe(
    `Listed the windows of “${said}”`,
  );
});

test("a long row is shortened and an unknown tool keeps its readable name", () => {
  const long = row("type_text", { ...TYPE, text: "a".repeat(200) }, TYPED) ?? "";
  expect(long).toMatch(/^Typed “a+…$/);
  expect(long.length).toBeLessThanOrEqual(100);
  expect(row("summon_dragon", { size: 9 })).toBe("Screen step: “summon dragon”");
  expect(
    screenRowWords({ toolName: "mcp__freefall__freefall_health", input: {}, status: "success" }),
  ).toBe("Screen step: health");
});
