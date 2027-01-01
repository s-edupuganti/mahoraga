import { type BuiltInResult, builtInReply, type BuiltInStep } from "./built-in-screen-reply";
import { wasHeldBack } from "./held-step";
import {
  BUILT_IN_SCREEN_BATCH_TOOL,
  BUILT_IN_SCREEN_TOOLS,
  batchStep,
  builtInScreenLooks,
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

export interface ScreenElementsDetails {
  readonly screenElements: Readonly<
    Record<string, Pick<ScreenElement, "role"> & { readonly name?: string }>
  >;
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

/** What a question says will happen, and the exact step it is about where that is text of its own. */
export interface AskedStep {
  readonly words: string;
  readonly step?: string;
}

const NAME_LIMIT = 80;

function screenName(name: string | undefined): string {
  return truncate(name ?? "", NAME_LIMIT);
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

/** Marks text that is not Mahoraga's own. Nothing inside can end the quotation or start a line. */
export function quoted(value: unknown): string {
  if (!given(value)) return "something the call does not give";
  const inside = plain(value)
    .replace(/[“”„‟〝〞〟＂❝❞″]/g, '"')
    .replace(/\r\n|[\r\n\v\f\u0085\u2028\u2029]/g, "↵")
    .replace(/\p{Bidi_Control}/gu, "�");
  return `“${inside}”`;
}

/** A number in Mahoraga's own words, also where it arrives as text. */
function numeric(value: unknown): string | undefined {
  if (typeof value === "number") return String(value);
  return typeof value === "string" && /^-?\d{1,15}(?:\.\d{1,15})?$/.test(value) ? value : undefined;
}

function elementWords({ role, name }: ScreenElement, unnamed = ""): string {
  return name ? `the ${role} ${quoted(name)}` : `${aRole(role)}${unnamed}`;
}

/**
 * Quotes values of the step, or shows them apart from the words, which then call them `below`.
 * `shown` is how they read when they stand alone.
 */
type Exact = (fields: Input, below: string, shown?: unknown, inline?: string) => string;

function alone(fields: Input): unknown {
  const values = Object.values(fields);
  return values.length === 1 ? values[0] : JSON.stringify(fields);
}

const quoteExact: Exact = (fields, _below, shown = alone(fields), inline = quoted(shown)) => inline;

/** Quotes a short value in the words, and shows any other as an exact one. */
function brief(exact: Exact, fields: Input, below: string, inline: string): string {
  const value = alone(fields);
  const short =
    typeof value === "string" &&
    value.length <= NAME_LIMIT &&
    !value.includes('"') &&
    quoted(value) === `“${value}”`;
  return short ? inline : exact(fields, below, value, inline);
}

function pairWords(exact: Exact, pair: Input, before: string, below: string): string {
  const values = Object.values(pair);
  const inline = `${before}${values.map((value) => (given(value) ? (numeric(value) ?? quoted(value)) : "?")).join(", ")}`;
  return values.every((value) => !given(value) || numeric(value) !== undefined)
    ? inline
    : exact(pair, below, undefined, inline);
}

interface Aim {
  /** For a question, which also says what a step does besides. */
  readonly asked: boolean;
  readonly element: (() => string) | undefined;
  readonly point: (() => string) | undefined;
  readonly window: string;
  readonly app: string | undefined;
  readonly unnamedApp: string;
  /** The text and keys of the step go to the point through a click there. */
  readonly clicksFirst: boolean;
  readonly exact: Exact;
}

type Words = readonly [now: string, done: string, rest: string];

interface Action {
  readonly words: (input: Input, aim: Aim) => Words;
  readonly covers?: readonly string[];
  /** What the words leave to be told of a call, where that is more than leaving out `covers`. */
  readonly rest?: (input: Input) => Input;
  readonly inWindow?: true;
}

function targetWords({ element, point }: Aim): string {
  return (element ?? point)?.() ?? "something the call does not name";
}

function targetSuffix({ element, point }: Aim, into: string): string {
  if (element) return ` ${into} ${element()}`;
  return point ? ` at ${point()}` : "";
}

function keyboardSuffix(aim: Aim, into: string): string {
  const clicks = aim.clicksFirst && !aim.element;
  return `${targetSuffix(aim, into)}${clicks ? " (it clicks there first)" : ""}`;
}

function timesWords(count: unknown, exact: Exact): string {
  const times = given(count) ? numeric(count) : "1";
  if (times === "1") return "";
  if (times === "2") return " twice";
  return times === undefined
    ? ` ${brief(exact, { count }, "the number of times below", `${quoted(count)} times`)}`
    : ` ${times} times`;
}

function buttonWords(button: unknown, exact: Exact): string {
  if (!given(button) || button === "left") return "";
  return button === "right" || button === "middle"
    ? ` with the ${button} mouse button`
    : ` with ${brief(exact, { button }, "the mouse button below", `the ${quoted(button)} mouse button`)}`;
}

const DIRECTIONS: readonly unknown[] = ["up", "down", "left", "right"];

function directionWords(direction: unknown, exact: Exact): string {
  if (!given(direction)) return "";
  return DIRECTIONS.includes(direction)
    ? plain(direction)
    : `in ${brief(exact, { direction }, "the direction below", `the direction ${quoted(direction)}`)}`;
}

function amountWords(amount: unknown, exact: Exact): string {
  if (!given(amount)) return "";
  return `by ${numeric(amount) ?? brief(exact, { amount }, "the amount below", quoted(amount))}`;
}

function connectsToOwnBrowser({ strategy }: Input): boolean {
  return isRecord(strategy) && strategy.kind === "existing_profile";
}

function pageScript({ method, params }: Input): string | undefined {
  const script = method === "Runtime.evaluate" && isRecord(params) ? params.expression : undefined;
  return typeof script === "string" ? script : undefined;
}

function without(input: Input, field: string): Input {
  return Object.fromEntries(Object.entries(input).filter(([key]) => key !== field));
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
      `${targetWords(aim)}${timesWords(count, aim.exact)}${buttonWords(button, aim.exact)}`,
    ],
  },
  hover: {
    inWindow: true,
    words: (_, aim) => ["Hover over", "Hovered over", targetWords(aim)],
  },
  drag: {
    covers: ["from_x", "from_y", "to_x", "to_y"],
    inWindow: true,
    words: ({ from_x, from_y, to_x, to_y }, { exact }) => {
      const from = pairWords(exact, { from_x, from_y }, "", "the point below");
      const to = pairWords(exact, { to_x, to_y }, "", "the point below");
      return ["Drag", "Dragged", `from ${from} to ${to}`];
    },
  },
  scroll: {
    covers: ["direction", "amount", "dx", "dy"],
    inWindow: true,
    words: ({ direction, amount, dx, dy }, aim) => [
      "Scroll",
      "Scrolled",
      [
        directionWords(direction, aim.exact),
        amountWords(amount, aim.exact),
        given(dx) || given(dy)
          ? `by ${pairWords(aim.exact, { dx: dx ?? 0, dy: dy ?? 0 }, "", "the distance below")}`
          : "",
        targetSuffix(aim, "on").trim(),
      ]
        .filter(Boolean)
        .join(" "),
    ],
  },
  type_text: {
    covers: ["text"],
    inWindow: true,
    words: ({ text }, aim) => [
      "Type",
      "Typed",
      `${aim.exact({ text }, "the text below")}${keyboardSuffix(aim, "into")}`,
    ],
  },
  press_key: {
    covers: ["key", "modifiers"],
    inWindow: true,
    words: ({ key, modifiers }, aim) => {
      const held = Array.isArray(modifiers) ? modifiers : given(modifiers) ? [modifiers] : [];
      const keys = given(key) ? [...held, key].map(plain).join("+") : undefined;
      const below = held.length > 0 ? "the keys below" : "the key below";
      return [
        "Press",
        "Pressed",
        `${aim.exact({ key, modifiers }, below, keys ?? null)}${keyboardSuffix(aim, "on")}`,
      ];
    },
  },
  set_value: {
    covers: ["value"],
    inWindow: true,
    words: ({ value }, aim) => [
      "Change",
      "Changed",
      `${targetWords(aim)} to ${aim.exact({ value }, "the value below")}`,
    ],
  },
  invoke_menu: {
    covers: ["path"],
    inWindow: true,
    words: ({ path }, { exact }) => [
      "Choose",
      "Chose",
      `${exact({ path }, "the item below", Array.isArray(path) ? path.map(plain).join(" > ") : path)} from the menus`,
    ],
  },
  launch_app: {
    covers: ["name", "bundle_id", "urls"],
    words: ({ name, bundle_id: bundleId, urls }, { asked, app, exact }) => {
      const several = Array.isArray(urls) && urls.length > 1;
      const files = given(urls)
        ? exact(
            { urls },
            several ? "the files or links below" : "the file or link below",
            Array.isArray(urls) ? urls.map(plain).join(", ") : urls,
          )
        : undefined;
      const wanted = given(bundleId) ? { bundle_id: bundleId } : given(name) ? { name } : undefined;
      const inline = `the app ${quoted(bundleId ?? name)}`;
      const opened =
        !asked && app
          ? quoted(app)
          : wanted &&
            (files === undefined
              ? exact(wanted, "the app below", undefined, inline)
              : brief(exact, wanted, "the app below", inline));
      if (files === undefined) return ["Open", "Opened", opened ?? "an app the call does not name"];
      const usual = several ? "their default apps" : "its default app";
      return ["Open", "Opened", `${files} in ${opened ?? usual}`];
    },
  },
  set_window_frame: {
    covers: ["x", "y", "width", "height"],
    words: ({ x, y, width, height }, { window, exact }) => {
      const place = pairWords(exact, { x, y }, "", "the position below");
      const size = pairWords(exact, { width, height }, "the size ", "the size below");
      return ["Move", "Moved", `${window} to ${place} with ${size}`];
    },
  },
  bring_to_front: {
    words: (_, { window }) => ["Bring", "Brought", `${window} to the front`],
  },
  kill_app: {
    words: (_, { asked, app, unnamedApp }) => {
      const ended = app ? `the app ${quoted(app)}` : unnamedApp;
      return asked
        ? ["Force-quit", "Force-quit", `${ended} (unsaved work in it is lost)`]
        : ["End", "Ended", ended];
    },
  },
  select_browser_tab: {
    covers: ["tab_ref"],
    inWindow: true,
    words: ({ tab_ref }, { exact }) => [
      "Switch to",
      "Switched to",
      `the browser tab with the reference ${brief(exact, { tab_ref }, "below", quoted(tab_ref))}`,
    ],
  },
  browser_cdp: {
    covers: ["method"],
    words: (input, { asked, exact }) => {
      const script = asked ? pageScript(input) : undefined;
      if (script !== undefined) {
        const shown = exact({ params: input.params }, "the script below", script);
        return ["Run", "Ran", `${shown} in a browser page`];
      }
      const { method } = input;
      const command = `the browser command ${quoted(method)}`;
      return ["Send", "Sent", brief(exact, { method }, "the browser command below", command)];
    },
    rest: (input) => {
      if (pageScript(input) === undefined) return input;
      const params = without(input.params as Input, "expression");
      return { ...input, params: Object.keys(params).length > 0 ? params : undefined };
    },
  },
  browser_prepare: {
    words: (input, { asked, window }) =>
      asked && connectsToOwnBrowser(input)
        ? ["Connect to", "Connected to", `your own browser, not a separate one, through ${window}`]
        : ["Prepare", "Prepared", "a browser for the agent"],
    rest: (input) => (connectsToOwnBrowser(input) ? without(input, "strategy") : input),
  },
  clipboard_write: {
    covers: ["text"],
    words: ({ text }, { exact }) => [
      "Write",
      "Wrote",
      `${exact({ text }, "the text below")} to the clipboard`,
    ],
  },
  start_recording: fixed("Start", "Started", "recording the screen steps"),
  stop_recording: fixed("Stop", "Stopped", "recording the screen steps"),
  set_config: fixed("Change", "Changed", "the screen driver's settings"),
  check_for_update: fixed("Check for", "Checked for", "an update of the screen driver"),
  get_window_state: { words: (_, { window }) => ["Look at", "Looked at", window] },
  get_desktop_state: fixed("Look at", "Looked at", "the whole screen"),
  list_windows: {
    words: ({ app: asked }, { app, exact }) => {
      const owner = given(asked)
        ? brief(exact, { app: asked }, "the app below", quoted(asked))
        : app && quoted(app);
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

function readable(tool: string): string {
  return tool.replaceAll("_", " ").trim();
}

function pictureWords(input: Input, exact: Exact, done: boolean): string {
  const { screenshot_out_file, debug_image_out } = input;
  const files = Object.entries({ screenshot_out_file, debug_image_out }).filter(([, file]) =>
    given(file),
  );
  if (files.length === 0) return "";
  const where = exact(
    Object.fromEntries(files),
    files.length > 1 ? "the paths below" : "the path below",
    undefined,
    files.map(([, file]) => quoted(file)).join(" and "),
  );
  return ` and ${done ? "saved" : "save"} a picture to ${where}`;
}

function otherArguments(input: Input, covered: readonly string[], exact: Exact): string {
  const others = Object.entries(input).filter(
    ([key, value]) => given(value) && !covered.includes(key),
  );
  if (others.length === 0) return "";
  const fields = Object.fromEntries(others);
  return `, with ${exact(fields, "the values below", JSON.stringify(fields))}`;
}

function windowWords(id: unknown, pid: unknown, names: ScreenNames): string {
  const known = names.window(id);
  if (known && (!given(pid) || pid === known.pid)) {
    return known.title
      ? `${quoted(known.title)} (${quoted(known.app)})`
      : `a window of ${quoted(known.app)} with no title`;
  }
  const name = names.app(pid);
  const app = name && quoted(name);
  if (given(id)) {
    return app ? `a window of ${app} that Mahoraga cannot name` : "a window Mahoraga cannot name";
  }
  return app ?? (given(pid) ? "an app Mahoraga cannot name" : "a window the call does not name");
}

function pointOf(x: unknown, y: unknown, exact: Exact): Aim["point"] {
  if (!given(x) && !given(y)) return undefined;
  return () => pairWords(exact, { x, y }, "the point ", "the point below");
}

function askedAim(input: Input, names: ScreenNames, exact: Exact): Aim {
  const at = isRecord(input.target) ? { ...input, ...input.target } : input;
  const { element_token: token, window_id: windowId, pid, x, y } = at;
  const found = typeof token === "string" ? names.element(token) : undefined;
  const seen =
    found && (!given(windowId) || windowId === found.windowId) && (!given(pid) || pid === found.pid)
      ? found
      : undefined;
  const point = pointOf(x, y, exact);
  const place = () => pairWords(exact, { x, y }, "", "the point below");
  const unnamed = () => `an element Mahoraga cannot name${point ? `, at ${place()},` : ""}`;
  const nameless = seen?.unreadable ? " Mahoraga cannot name" : " with no name";
  return {
    asked: true,
    element: seen ? () => elementWords(seen, nameless) : given(token) ? unnamed : undefined,
    point,
    window: windowWords(windowId ?? seen?.windowId, pid ?? seen?.pid, names),
    app: names.app(pid),
    unnamedApp: "an app Mahoraga cannot name",
    // Without a window or an app the driver types on the whole desktop and leaves the point aside.
    clicksFirst: given(x) && given(y) && (given(pid) || given(windowId) || !takesDesktop(input)),
    exact,
  };
}

function askedStep(
  tool: string,
  input: Input,
  names: ScreenNames,
  exact: Exact = quoteExact,
): string {
  const aim = askedAim(input, names, exact);
  const action = Object.hasOwn(ACTIONS, tool) ? ACTIONS[tool] : undefined;
  if (!action) {
    return `Use the screen tool ${quoted(readable(tool))}${otherArguments(input, ALWAYS_COVERED, exact)}`;
  }
  const [now, , rest] = action.words(input, aim);
  const where = action.inWindow && !takesDesktop(input) ? ` in ${aim.window}` : "";
  const covered = [...ALWAYS_COVERED, ...TARGET_FIELDS, ...(action.covers ?? [])];
  const picture = pictureWords(input, exact, false);
  const others = builtInScreenLooks(tool)
    ? ""
    : otherArguments(action.rest?.(input) ?? input, covered, exact);
  return `${now} ${rest}${where}${picture}${others}`;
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

function askedBatch(input: Input, names: ScreenNames): AskedStep {
  const { steps, observe } = input;
  if (!Array.isArray(steps) || steps.length === 0) {
    const words = "Do a list of steps Mahoraga cannot read";
    return given(steps) ? { words, step: plain(steps) } : { words };
  }
  const listed: string[] = [];
  let window: BatchWindow | undefined = given(input.pid)
    ? { pid: input.pid, windowId: input.window_id }
    : undefined;
  for (const [index, step] of steps.entries()) {
    const read = batchStep(step);
    const [bound, next] = read ? stepInBatch(read[1], window, names) : [undefined, window];
    window = next;
    const words =
      read && bound
        ? askedStep(read[0], bound, names)
        : `A step Mahoraga cannot read: ${quoted(JSON.stringify(step))}`;
    listed.push(`${index + 1}. ${words}`);
  }
  if (given(observe) && observe !== false) {
    const picture = isRecord(observe) ? pictureWords(observe, quoteExact, false) : "";
    listed.push(`Then look at the result${picture}`);
  }
  return {
    words: `Do the ${steps.length === 1 ? "step" : countWords(steps.length)} below`,
    step: listed.join("\n"),
  };
}

function askedAlone(tool: string, input: Input, names: ScreenNames): AskedStep {
  const below: { readonly fields: Input; readonly shown: unknown }[] = [];
  const exact: Exact = (fields, called, shown = alone(fields), inline = quoted(shown)) => {
    if (!given(shown)) return inline;
    below.push({ fields, shown });
    return called;
  };
  const words = askedStep(tool, input, names, exact);
  const [first, ...more] = below;
  if (!first || more.length === 0) return { words, step: first && plain(first.shown) };
  // The first wins: a script's whole params come before what the words leave of them.
  const fields = more.reduce<Input>(
    (all, next) => ({ ...all, ...next.fields, ...all }),
    first.fields,
  );
  return { words, step: JSON.stringify(fields) };
}

export function builtInRequestWords(tool: string, asked: unknown, names: ScreenNames): AskedStep {
  const input = isRecord(asked) ? asked : {};
  const { words, step } =
    tool === BUILT_IN_SCREEN_BATCH_TOOL ? askedBatch(input, names) : askedAlone(tool, input, names);
  const { foreground, desktop } = builtInScreenTakeover(tool, input);
  const said = [
    `${words}.`,
    foreground
      ? "It takes the foreground: it can bring the window to the front and use your pointer and keyboard."
      : "",
    desktop
      ? "It works on the whole desktop: it can move your pointer and reach whatever is in front."
      : "",
  ];
  return { words: said.filter(Boolean).join(" "), step };
}

type Step = Pick<TimelineToolCall, "input" | "status"> & Partial<Pick<TimelineToolCall, "output">>;

const ROW_LIMIT = 100;
const ROW_STARTS: Partial<Readonly<Record<BuiltInResult, string>>> = {
  partly: "Partly done",
  refused: "Failed",
  failed: "Failed",
};

function resultText(output: unknown): string {
  const content = isRecord(output) ? output.content : undefined;
  const parts: readonly unknown[] = Array.isArray(content) ? content : [];
  const text = parts.map((part) => (isRecord(part) ? part.text : undefined));
  return text.find((part) => typeof part === "string") ?? "";
}

function seenElement(output: unknown, token: unknown): ScreenElement | undefined {
  const details = isRecord(output) && isRecord(output.details) ? output.details : {};
  const { screenElements } = details;
  if (typeof token !== "string" || !isRecord(screenElements)) return undefined;
  const element = Object.hasOwn(screenElements, token) ? screenElements[token] : undefined;
  if (!isRecord(element) || typeof element.role !== "string") return undefined;
  const { role, name } = element;
  return { role, name: typeof name === "string" ? screenName(name) || undefined : undefined };
}

function rowAim(input: Input, text: string, output: unknown): Aim {
  const [, role, name] =
    /^[^]* on element \[\d+\] AX(\w+) "([^]*?)" in window \d+ of pid \d+/.exec(text) ?? [];
  const lines = text.split("\n");
  const root = given(input.since)
    ? undefined
    : lines.map(readElementRow).find((element) => element?.row === 0);
  const listed = given(input.pid) ? lines.map(readWindowLine).find(Boolean) : undefined;
  const { element_token: token, x, y } = input;
  const said = role && { role: roleWords(role), name: screenName(name) || undefined };
  const seen = seenElement(output, token);
  const element = seen && (!said || (!said.name && said.role === seen.role)) ? seen : said;
  return {
    asked: false,
    element: element ? () => elementWords(element) : given(token) ? () => "an element" : undefined,
    point: pointOf(x, y, quoteExact),
    window: root?.name ? quoted(root.name) : "a window",
    app: readLaunched(text)?.app ?? listed?.app,
    unnamedApp: "an app",
    clicksFirst: false,
    exact: quoteExact,
  };
}

function rowStep(
  tool: string,
  input: Input,
  text: string,
  done: boolean,
  output: unknown,
): string | undefined {
  const action = Object.hasOwn(ACTIONS, tool) ? ACTIONS[tool] : undefined;
  if (!action) return undefined;
  const aim = rowAim(input, text, output);
  const [now, past, rest] = action.words(input, aim);
  return `${done ? past : now} ${rest}${pictureWords(input, aim.exact, done)}`;
}

function toolWords(tool: string): string {
  return BUILT_IN_SCREEN_TOOLS.includes(tool) ? readable(tool) : quoted(readable(tool));
}

function lowerFirst(words: string): string {
  return words.charAt(0).toLowerCase() + words.slice(1);
}

function rowBatch({ steps }: Input, output: unknown): string | undefined {
  if (!Array.isArray(steps) || steps.length === 0) return undefined;
  return steps
    .map((step) => {
      const read = batchStep(step);
      return lowerFirst(
        (read && (rowStep(...read, "", false, output) ?? toolWords(read[0]))) ?? "unreadable",
      );
    })
    .join("; ");
}

function finishedBatch(
  { steps }: Input,
  told: readonly BuiltInStep[],
  output: unknown,
): string | undefined {
  if (!Array.isArray(steps)) return undefined;
  const words: string[] = [];
  for (const [index, { said }] of told.entries()) {
    const read = batchStep(steps[index]);
    const done = read && rowStep(...read, said, true, output);
    if (!done) return undefined;
    words.push(index === 0 ? done : lowerFirst(done));
  }
  return words.join("; ");
}

export function builtInRowWords(tool: string, { input: asked, status, output }: Step): string {
  const input = isRecord(asked) ? asked : {};
  const batch = tool === BUILT_IN_SCREEN_BATCH_TOOL;
  const text = status === "success" ? resultText(output) : "";
  const reply =
    status === "running" ? undefined : builtInReply(tool, input, output, status === "error");
  const looked = status === "success" && builtInScreenLooks(tool);
  const done = looked || reply?.came === "done";
  const finished = batch && done && reply ? finishedBatch(input, reply.steps, output) : undefined;
  if (finished) return truncate(finished, ROW_LIMIT);
  const list = batch ? rowBatch(input, output) : undefined;
  const words = batch
    ? list && `Do ${countWords((input.steps as readonly unknown[]).length)}: ${list}`
    : rowStep(tool, input, text, done, output);
  if (words === undefined) return batch ? "Screen steps" : `Screen step: ${toolWords(tool)}`;
  const start =
    status === "error" && wasHeldBack(output)
      ? "Not done"
      : reply
        ? ROW_STARTS[reply.came]
        : status === "error"
          ? "Failed"
          : undefined;
  const row = start
    ? `${start}: ${batch && reply?.came === "partly" ? list : lowerFirst(words)}`
    : status === "running" || (done && !batch)
      ? words
      : batch
        ? `Screen steps: ${list}`
        : `Screen step: ${lowerFirst(words)}`;
  return truncate(row, ROW_LIMIT);
}
