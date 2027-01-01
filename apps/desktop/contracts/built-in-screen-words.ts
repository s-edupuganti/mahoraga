import { wasHeldBack } from "./held-step";
import {
  BUILT_IN_SCREEN_BATCH_TOOL,
  batchStep,
  builtInScreenStepKind,
  builtInScreenTakeover,
  type Input,
  isRecord,
  takesDesktop,
} from "./screen-driver-tools";
import type { TimelineToolCall } from "./timeline-types";
import { truncate } from "./tool-labels";

export interface ScreenElement {
  readonly role: string;
  readonly name: string | undefined;
  /** Its name cannot be told from the line it stands on, as when it goes on in the next one. */
  readonly unreadable?: true;
}

export interface ScreenWindow {
  readonly id: number;
  readonly pid: number;
  readonly app: string;
  readonly title: string | undefined;
}

export interface ScreenNames {
  readonly app: (pid: unknown) => string | undefined;
  readonly window: (id: unknown) => ScreenWindow | undefined;
  readonly element: (
    token: string,
  ) => (ScreenElement & { readonly pid: number; readonly windowId: number }) | undefined;
}

const TEXT_LIMIT = 600;
const BATCH_TEXT_LIMIT = 200;
const BATCH_LIMIT = 1_200;
const NAME_LIMIT = 80;

function screenName(name: string | undefined): string {
  return truncate((name ?? "").replace(/[“”]/g, '"'), NAME_LIMIT);
}

const ROW_NAME = /^ (?:"(.*?)"(?= = | \[| \(|$)|\((.*?)\)(?= = | \[|$))/;
/** The driver writes a description after the value, so a value it may stand behind is not one. */
const ROW_WITHOUT_NAME = /^(?: = "(?!.*" \().*")?(?: \[|$)/;

export function readElementRow(
  line: string,
): (ScreenElement & { readonly row: number }) | undefined {
  const [, row, role, rest = ""] = /^\s*- \[(\d+)\] AX(\w+)([^]*)$/.exec(line) ?? [];
  if (row === undefined || role === undefined) return undefined;
  const [, name, description] = ROW_NAME.exec(rest) ?? [];
  const shown = screenName(name ?? description) || undefined;
  return {
    row: Number(row),
    role: roleWords(role),
    name: shown,
    ...(shown || name === "" || ROW_WITHOUT_NAME.test(rest) ? {} : { unreadable: true }),
  };
}

export function readWindowLine(line: string): ScreenWindow | undefined {
  const [, app, pid, title, id] =
    /^- (.+?) \(pid (\d+)\) (?:"(.*)"|\(no title\)) \[window_id: (\d+)\]/.exec(line) ?? [];
  if (app === undefined) return undefined;
  return {
    id: Number(id),
    pid: Number(pid),
    app: screenName(app),
    title: screenName(title) || undefined,
  };
}

export function readLaunched(
  text: string,
): { readonly app: string; readonly pid: number } | undefined {
  const [, app, pid] = /^✅ Launched (.+?) \(pid (\d+)\)/.exec(text) ?? [];
  return app === undefined ? undefined : { app: screenName(app), pid: Number(pid) };
}

function roleWords(role: string): string {
  return role.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
}

function aRole(role: string): string {
  return `${/^[aeiou]/.test(role) ? "an" : "a"} ${role}`;
}

function given(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function plain(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function quoted(value: unknown, limit: number): string {
  if (!given(value)) return "something the call does not give";
  const text = plain(value);
  const shown = text.slice(0, limit).replace(/\r\n|\r|\n/g, "↵");
  return text.length > limit ? `“${shown}…”${cutNote(text, limit)}` : `“${shown}”`;
}

function cutNote(text: string, limit: number): string {
  return ` (cut: the first ${limit} of ${text.length} characters)`;
}

function elementWords({ role, name }: ScreenElement, unnamed = ""): string {
  return name ? `the ${role} “${name}”` : `${aRole(role)}${unnamed}`;
}

function pointWords(x: unknown, y: unknown): string {
  return `${given(x) ? plain(x) : "?"}, ${given(y) ? plain(y) : "?"}`;
}

interface Aim {
  readonly element: string | undefined;
  readonly point: string | undefined;
  readonly window: string;
  readonly app: string | undefined;
  readonly unnamedApp: string;
  readonly quote: (value: unknown) => string;
}

type Words = readonly [now: string, done: string, rest: string];

interface Action {
  readonly words: (input: Input, aim: Aim) => Words;
  readonly covers?: readonly string[];
  readonly inWindow?: true;
}

function targetWords({ element, point }: Aim): string {
  return element ?? (point ? `the point ${point}` : "something the call does not name");
}

function targetSuffix({ element, point }: Aim, into: string): string {
  if (element) return ` ${into} ${element}`;
  return point ? ` at the point ${point}` : "";
}

function timesWords(count: unknown): string {
  if (!given(count) || count === 1) return "";
  return count === 2 ? " twice" : ` ${plain(count)} times`;
}

const fixed = (now: string, done: string, rest: string): Action => ({
  words: () => [now, done, rest],
});

const ACTIONS: Readonly<Record<string, Action>> = {
  click: {
    covers: ["count", "button"],
    inWindow: true,
    words: ({ count, button }, aim) => [
      "Click",
      "Clicked",
      `${targetWords(aim)}${timesWords(count)}${given(button) && button !== "left" ? ` with the ${aim.quote(button)} mouse button` : ""}`,
    ],
  },
  hover: {
    inWindow: true,
    words: (_, aim) => ["Hover over", "Hovered over", targetWords(aim)],
  },
  drag: {
    covers: ["from_x", "from_y", "to_x", "to_y"],
    inWindow: true,
    words: (input) => [
      "Drag",
      "Dragged",
      `from ${pointWords(input.from_x, input.from_y)} to ${pointWords(input.to_x, input.to_y)}`,
    ],
  },
  scroll: {
    covers: ["direction", "amount", "dx", "dy"],
    inWindow: true,
    words: ({ direction, amount, dx, dy }, aim) => [
      "Scroll",
      "Scrolled",
      [
        given(direction) ? plain(direction) : "",
        given(amount) ? `by ${plain(amount)}` : "",
        given(dx) || given(dy) ? `by ${pointWords(dx ?? 0, dy ?? 0)}` : "",
        targetSuffix(aim, "on").trim(),
      ]
        .filter(Boolean)
        .join(" "),
    ],
  },
  type_text: {
    covers: ["text"],
    inWindow: true,
    words: ({ text }, aim) => ["Type", "Typed", `${aim.quote(text)}${targetSuffix(aim, "into")}`],
  },
  press_key: {
    covers: ["key", "modifiers"],
    inWindow: true,
    words: ({ key, modifiers }, aim) => {
      const held = Array.isArray(modifiers) ? modifiers : given(modifiers) ? [modifiers] : [];
      const keys = given(key) ? [...held, key].map(plain).join("+") : undefined;
      return ["Press", "Pressed", `${aim.quote(keys)}${targetSuffix(aim, "on")}`];
    },
  },
  set_value: {
    covers: ["value"],
    inWindow: true,
    words: ({ value }, aim) => ["Change", "Changed", `${targetWords(aim)} to ${aim.quote(value)}`],
  },
  invoke_menu: {
    covers: ["path"],
    inWindow: true,
    words: ({ path }, aim) => [
      "Choose",
      "Chose",
      `${aim.quote(Array.isArray(path) ? path.map(plain).join(" > ") : path)} from the menus`,
    ],
  },
  launch_app: {
    covers: ["name", "bundle_id", "urls"],
    words: ({ name, bundle_id: bundleId, urls }, { app, quote }) => {
      const asked = bundleId ?? name;
      const opened = app || (given(asked) ? `the app ${quote(asked)}` : "");
      if (!given(urls)) return ["Open", "Opened", opened || "an app the call does not name"];
      const files = quote(Array.isArray(urls) ? urls.map(plain).join(", ") : urls);
      return ["Open", "Opened", `${files} in ${opened || "its default app"}`];
    },
  },
  set_window_frame: {
    covers: ["x", "y", "width", "height"],
    words: ({ x, y, width, height }, { window }) => [
      "Move",
      "Moved",
      `${window} to ${pointWords(x, y)} with the size ${pointWords(width, height)}`,
    ],
  },
  bring_to_front: {
    words: (_, { window }) => ["Bring", "Brought", `${window} to the front`],
  },
  kill_app: {
    words: (_, { app, unnamedApp }) => ["End", "Ended", app ? `the app ${app}` : unnamedApp],
  },
  select_browser_tab: {
    covers: ["tab_ref"],
    inWindow: true,
    words: ({ tab_ref: tab }, { quote }) => [
      "Switch to",
      "Switched to",
      `the browser tab with the reference ${quote(tab)}`,
    ],
  },
  browser_cdp: {
    covers: ["method"],
    words: ({ method }, { quote }) => ["Send", "Sent", `the browser command ${quote(method)}`],
  },
  browser_prepare: fixed("Prepare", "Prepared", "a browser for the agent"),
  clipboard_write: {
    covers: ["text"],
    words: ({ text }, { quote }) => ["Write", "Wrote", `${quote(text)} to the clipboard`],
  },
  start_recording: fixed("Start", "Started", "recording the screen steps"),
  stop_recording: fixed("Stop", "Stopped", "recording the screen steps"),
  set_config: fixed("Change", "Changed", "the screen driver's settings"),
  check_for_update: fixed("Check for", "Checked for", "an update of the screen driver"),
  get_window_state: { words: (_, { window }) => ["Look at", "Looked at", window] },
  get_desktop_state: fixed("Look at", "Looked at", "the whole screen"),
  list_windows: {
    words: ({ app: asked }, { app }) => {
      const owner = given(asked) ? truncate(plain(asked), NAME_LIMIT) : app;
      return ["List", "Listed", owner ? `the windows of ${owner}` : "the open windows"];
    },
  },
  list_apps: fixed("List", "Listed", "the apps"),
  check_permissions: fixed("Check", "Checked", "the screen permissions"),
  clipboard_read: fixed("Look at", "Looked at", "the clipboard"),
  browser_window_tabs: fixed("List", "Listed", "the browser tabs"),
  get_browser_state: fixed("Look at", "Looked at", "the browser page"),
};

const ALWAYS_COVERED = ["session", "tool"];
const TARGET_FIELDS = [
  ...["pid", "window_id", "element_token", "x", "y", "target", "scope", "capture_id"],
  ...["delivery_mode", "foreground_fallback", "screenshot_out_file", "debug_image_out"],
];

function onlyLooks(tool: string): boolean {
  return builtInScreenStepKind(tool, {}) === "observe";
}

function readable(tool: string): string {
  return tool.replaceAll("_", " ").trim();
}

function pictureWords(input: Input, quote: Aim["quote"], done: boolean): string {
  const files = [input.screenshot_out_file, input.debug_image_out].filter(given);
  return files.length > 0
    ? ` and ${done ? "saved" : "save"} a picture to ${files.map(quote).join(" and ")}`
    : "";
}

function otherArguments(input: Input, covered: readonly string[], limit: number): string {
  const others = Object.entries(input).filter(
    ([key, value]) => given(value) && !covered.includes(key),
  );
  if (others.length === 0) return "";
  const text = JSON.stringify(Object.fromEntries(others));
  return `, with ${text.length > limit ? `${text.slice(0, limit)}…${cutNote(text, limit)}` : text}`;
}

function windowWords(id: unknown, pid: unknown, names: ScreenNames): string {
  const known = names.window(id);
  if (known && (!given(pid) || pid === known.pid)) {
    return known.title
      ? `“${known.title}” (${known.app})`
      : `a window of ${known.app} with no title`;
  }
  const app = names.app(pid);
  if (given(id)) {
    return app ? `a window of ${app} that Mahoraga cannot name` : "a window Mahoraga cannot name";
  }
  return app ?? (given(pid) ? "an app Mahoraga cannot name" : "a window the call does not name");
}

function askedAim(input: Input, names: ScreenNames, limit: number): Aim {
  const at = isRecord(input.target) ? { ...input, ...input.target } : input;
  const { element_token: token, window_id: windowId, pid, x, y } = at;
  const found = typeof token === "string" ? names.element(token) : undefined;
  const seen =
    found && (!given(windowId) || windowId === found.windowId) && (!given(pid) || pid === found.pid)
      ? found
      : undefined;
  const point = given(x) || given(y) ? pointWords(x, y) : undefined;
  const unnamed = `an element Mahoraga cannot name${point ? `, at ${point},` : ""}`;
  const nameless = seen?.unreadable ? " Mahoraga cannot name" : " with no name";
  return {
    element: seen ? elementWords(seen, nameless) : given(token) ? unnamed : undefined,
    point,
    window: windowWords(windowId ?? seen?.windowId, pid ?? seen?.pid, names),
    app: names.app(pid),
    unnamedApp: "an app Mahoraga cannot name",
    quote: (value) => quoted(value, limit),
  };
}

function askedStep(tool: string, input: Input, names: ScreenNames, limit: number): string {
  const aim = askedAim(input, names, limit);
  const action = Object.hasOwn(ACTIONS, tool) ? ACTIONS[tool] : undefined;
  if (!action) {
    return `Use the screen tool ${aim.quote(readable(tool))}${otherArguments(input, ALWAYS_COVERED, limit)}`;
  }
  const [now, , rest] = action.words(input, aim);
  const where = action.inWindow && !takesDesktop(input) ? ` in ${aim.window}` : "";
  const covered = [...ALWAYS_COVERED, ...TARGET_FIELDS, ...(action.covers ?? [])];
  const others = onlyLooks(tool) ? "" : otherArguments(input, covered, limit);
  return `${now} ${rest}${where}${pictureWords(input, aim.quote, false)}${others}`;
}

interface BatchWindow {
  readonly pid: unknown;
  readonly windowId: unknown;
}

/**
 * A step of a batch as the driver runs it, and the window the next steps inherit. A step that names
 * no window runs in the last one a step named with its own `pid`, else in the batch's, else in the
 * one its element was read from.
 */
function stepInBatch(
  input: Input,
  inherited: BatchWindow | undefined,
  names: ScreenNames,
): readonly [step: Input, inherited: BatchWindow | undefined] {
  if (given(input.pid)) return [input, { pid: input.pid, windowId: input.window_id }];
  if (isRecord(input.target)) {
    const { kind, pid, window_id: windowId } = input.target;
    const own = kind === "window" && given(pid) ? { pid, windowId } : undefined;
    return [input, inherited ?? own];
  }
  const token = input.element_token;
  if (takesDesktop(input) && !given(input.window_id) && !given(token)) return [input, inherited];
  const read = typeof token === "string" ? names.element(token) : undefined;
  const window = given(inherited?.windowId)
    ? inherited
    : read
      ? { pid: read.pid, windowId: read.windowId }
      : given(token)
        ? undefined
        : inherited;
  if (!window) return [input, undefined];
  return [{ ...input, pid: window.pid, window_id: input.window_id ?? window.windowId }, window];
}

function countWords(count: number): string {
  return `${count} ${count === 1 ? "step" : "steps"}`;
}

function askedBatch(input: Input, names: ScreenNames): string {
  const { steps, observe } = input;
  if (!Array.isArray(steps) || steps.length === 0) {
    return "Do a list of steps Mahoraga cannot read";
  }
  const listed: string[] = [];
  let length = 0;
  let window: BatchWindow | undefined = given(input.pid)
    ? { pid: input.pid, windowId: input.window_id }
    : undefined;
  for (const [index, step] of steps.entries()) {
    const read = batchStep(step);
    const [bound, next] = read ? stepInBatch(read[1], window, names) : [undefined, window];
    window = next;
    const words =
      read && bound
        ? askedStep(read[0], bound, names, BATCH_TEXT_LIMIT)
        : `A step Mahoraga cannot read: ${quoted(JSON.stringify(step), BATCH_TEXT_LIMIT)}`;
    length += words.length;
    if (index > 0 && length > BATCH_LIMIT) break;
    listed.push(`${index + 1}. ${words}`);
  }
  const left = steps.length - listed.length;
  const more =
    left > 0 ? `; and ${left} more ${left === 1 ? "step" : "steps"} that do not fit here` : "";
  const look =
    given(observe) && observe !== false
      ? `. Then look at the result${isRecord(observe) ? pictureWords(observe, (value) => quoted(value, BATCH_TEXT_LIMIT), false) : ""}`
      : "";
  return `Do ${countWords(steps.length)}: ${listed.join("; ")}${more}${look}`;
}

export function builtInRequestWords(tool: string, asked: unknown, names: ScreenNames): string {
  const input = isRecord(asked) ? asked : {};
  const words =
    tool === BUILT_IN_SCREEN_BATCH_TOOL
      ? askedBatch(input, names)
      : askedStep(tool, input, names, TEXT_LIMIT);
  const { foreground, desktop } = builtInScreenTakeover(tool, input);
  return [
    `${words}.`,
    foreground
      ? "It takes the foreground: it can bring the window to the front and use your pointer and keyboard."
      : "",
    desktop
      ? "It works on the whole desktop: it can move your pointer and reach whatever is in front."
      : "",
  ]
    .filter(Boolean)
    .join(" ");
}

type Step = Pick<TimelineToolCall, "input" | "status"> & Partial<Pick<TimelineToolCall, "output">>;

const ROW_LIMIT = 100;
const DELIVERED = /^(?:Sent, effect not verified: |✅ )/;

function resultText(output: unknown): string {
  const content = isRecord(output) ? output.content : undefined;
  const parts: readonly unknown[] = Array.isArray(content) ? content : [];
  const text = parts.map((part) => (isRecord(part) ? part.text : undefined));
  return text.find((part) => typeof part === "string") ?? "";
}

function rowAim(input: Input, text: string): Aim {
  const [, role, name] =
    /^[^]* on element \[\d+\] AX(\w+) "([^]*?)" in window \d+ of pid \d+/.exec(text) ?? [];
  const lines = text.split("\n");
  const root = given(input.since)
    ? undefined
    : lines.map(readElementRow).find((element) => element?.row === 0);
  const listed = given(input.pid) ? lines.map(readWindowLine).find(Boolean) : undefined;
  const { element_token: token, x, y } = input;
  return {
    element: role
      ? elementWords({ role: roleWords(role), name: screenName(name) || undefined })
      : given(token)
        ? "an element"
        : undefined,
    point: given(x) || given(y) ? pointWords(x, y) : undefined,
    window: root?.name ? `“${root.name}”` : "a window",
    app: readLaunched(text)?.app ?? listed?.app,
    unnamedApp: "an app",
    quote: (value) => quoted(value, Infinity),
  };
}

function rowStep(tool: string, input: Input, text: string, done: boolean): string | undefined {
  const action = Object.hasOwn(ACTIONS, tool) ? ACTIONS[tool] : undefined;
  if (!action) return undefined;
  const aim = rowAim(input, text);
  const [now, past, rest] = action.words(input, aim);
  return `${done ? past : now} ${rest}${pictureWords(input, aim.quote, done)}`;
}

function lowerFirst(words: string): string {
  return words.charAt(0).toLowerCase() + words.slice(1);
}

function rowBatch({ steps }: Input): string | undefined {
  if (!Array.isArray(steps) || steps.length === 0) return undefined;
  return steps
    .map((step) => {
      const read = batchStep(step);
      return lowerFirst(
        (read && (rowStep(...read, "", false) ?? readable(read[0]))) ?? "unreadable",
      );
    })
    .join("; ");
}

function finishedBatch({ steps }: Input, text: string): string | undefined {
  if (!Array.isArray(steps) || steps.length === 0) return undefined;
  const [first, ...lines] = text.split("\n");
  if (first !== `run_steps: ${steps.length}/${steps.length} steps ok`) return undefined;
  const words: string[] = [];
  for (const [index, step] of steps.entries()) {
    const read = batchStep(step);
    if (!read) return undefined;
    const start = `${index + 1}. ${read[0]} ok: `;
    const said = lines.find((candidate) => candidate.startsWith(start))?.slice(start.length);
    const done = said !== undefined && DELIVERED.test(said) && rowStep(...read, said, true);
    if (!done) return undefined;
    words.push(index === 0 ? done : lowerFirst(done));
  }
  return words.join("; ");
}

export function builtInRowWords(tool: string, { input: asked, status, output }: Step): string {
  const input = isRecord(asked) ? asked : {};
  const batch = tool === BUILT_IN_SCREEN_BATCH_TOOL;
  const text = status === "success" ? resultText(output) : "";
  const done = !batch && status === "success" && (onlyLooks(tool) || DELIVERED.test(text));
  const finished = batch ? finishedBatch(input, text) : undefined;
  if (finished) return truncate(finished, ROW_LIMIT);
  const list = batch ? rowBatch(input) : undefined;
  const words = batch
    ? list && `Do ${countWords((input.steps as readonly unknown[]).length)}: ${list}`
    : rowStep(tool, input, text, done);
  if (words === undefined) return batch ? "Screen steps" : `Screen step: ${readable(tool)}`;
  const row =
    status === "error"
      ? `${wasHeldBack(output) ? "Not done" : "Failed"}: ${lowerFirst(words)}`
      : done || status === "running"
        ? words
        : batch
          ? `Screen steps: ${list}`
          : `Screen step: ${lowerFirst(words)}`;
  return truncate(row, ROW_LIMIT);
}
