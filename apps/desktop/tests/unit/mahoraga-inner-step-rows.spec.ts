import { expect, test } from "@playwright/test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { userSaidNoReason } from "../../contracts/held-step";
import { builtInScreenToolName } from "../../contracts/screen-driver-tools";
import { screenRowWords } from "../../contracts/screen-words";
import { undoMarkOf } from "../../contracts/undo-mark";
import { createMahoragaExtension } from "../../electron/mahoraga/extension";
import {
  CALCULATOR,
  CALCULATOR_CLEARED,
  CALCULATOR_READ,
  CHROME_READ,
  CHROME_WINDOWS,
  SHEET_READ,
  SHEET_WINDOWS,
  SINCE_READ,
} from "./screen-driver-results";

type Handler = (event: unknown, ctx: unknown) => unknown;

interface InnerStep {
  readonly tool: string;
  readonly input?: Readonly<Record<string, unknown>>;
  readonly reply?: readonly string[];
  readonly isError?: boolean;
  readonly omitInput?: boolean;
  readonly picture?: boolean;
}

const MAYBE = "May have acted in a live app";
const ACTS = "Acts in a live app";
const screen = (tool: string) => `mcp__freefall__freefall_${tool}`;
const look = (mode: string): InnerStep => ({ tool: "observe", reply: [JSON.stringify({ mode })] });
const act = (lines: readonly string[], reply: readonly string[] = ["[]"]): InnerStep => ({
  tool: "act",
  input: { lines },
  reply,
});

async function loadExtension() {
  const handlers = new Map<string, Handler>();
  await createMahoragaExtension({
    stopped: { found: () => undefined, working: () => undefined },
    settings: () => ({ defaultLevel: "drive", shellFirst: true }),
    ownFolders: { app: "/own/app", agent: "/own/agent" },
    screen: { subscribe: () => () => undefined },
  })({
    on: (event: string, handler: Handler) => {
      handlers.set(event, handler);
      return () => undefined;
    },
    getAllTools: () => [],
  } as unknown as ExtensionAPI);
  const ctx = { cwd: "/project", hasUI: false, ui: {} };
  return (type: string, event: Readonly<Record<string, unknown>>) =>
    handlers.get(type)?.({ type, ...event }, ctx);
}

async function reopenedRows(messages: readonly unknown[]) {
  const { transcriptFromMessages } =
    await import("../../../../packages/pi-sdk-driver/dist/session-supervisor-utils.js");
  return transcriptFromMessages(messages).flatMap((item) =>
    item.kind === "tool" && item.parentCallId !== undefined
      ? [[screenRowWords(item), undoMarkOf(item)]]
      : [],
  );
}

async function runScript(steps: readonly InnerStep[], scriptId = "script") {
  const emit = await loadExtension();
  const script = { toolCallId: scriptId, toolName: "codemode", input: { code: "" } };
  await emit("tool_call", script);
  const live: [string | undefined, string | undefined][] = [];
  const calls: unknown[] = [];
  for (const [
    index,
    { tool, input = {}, reply = [], isError = false, omitInput, picture },
  ] of steps.entries()) {
    const step = {
      toolCallId: `${scriptId}/${index + 1}`,
      parentToolCallId: scriptId,
      toolName: tool === "bash" || tool.startsWith("mcp__") ? tool : screen(tool),
      input,
    };
    await emit("tool_call", step);
    const result = {
      content: [
        ...(picture ? [{ type: "image", data: "", mimeType: "image/png" }] : []),
        ...reply.map((text) => ({ type: "text", text })),
      ],
      details: { server: "freefall" },
    };
    const changed = await emit("tool_result", { ...step, ...result, isError });
    const row = {
      toolName: step.toolName,
      input,
      status: isError ? ("error" as const) : ("success" as const),
      output: { ...result, ...(changed as object | undefined) },
    };
    live.push([screenRowWords(row), undoMarkOf(row)]);
    calls.push({
      id: step.toolCallId,
      name: step.toolName,
      ...(omitInput
        ? { argumentsBytes: Buffer.byteLength(JSON.stringify(input)) }
        : { arguments: input }),
      status: isError ? "error" : "ok",
      ...(isError ? { error: reply.join("\n") } : {}),
    });
  }
  const own = { content: [{ type: "text", text: "Script completed" }], details: { calls: [] } };
  const changed = await emit("tool_result", { ...script, ...own, isError: false });
  const { details } = { ...own, ...(changed as { details: Record<string, unknown> } | undefined) };
  const saved = (savedDetails: unknown): unknown[] => [
    {
      role: "assistant",
      id: "reply",
      content: [{ type: "toolCall", id: scriptId, name: "codemode", arguments: { code: "" } }],
    },
    {
      role: "toolResult",
      toolCallId: scriptId,
      toolName: "codemode",
      content: own.content,
      details: savedDetails,
      isError: false,
      nestedCalls: { calls, complete: !steps.some((step) => step.omitInput) },
    },
  ];
  const reopen = (savedDetails: unknown) =>
    reopenedRows(JSON.parse(JSON.stringify(saved(savedDetails))) as unknown[]);
  return { live, details, reopened: await reopen(details), older: await reopen(own.details) };
}

test("a screen step a script ran reads the same after the thread is reopened", async () => {
  const denied = "click 90 90 (denied: risk 1.00 (not confirmed))";
  const { live, reopened } = await runScript([
    act(["click 1 1"]),
    look("guide"),
    act(["point 10 20"]),
    { tool: "point", input: { instruction: "Show Export" }, reply: ["point 1 2 (ok)"] },
    look("drive"),
    act(["click 10 20"]),
    act(['type "hi"'], ['type "hi" (ok)']),
    act(["click 90 90"], [denied]),
    act(["click 10 20", "click 90 90"], ["click 10 20 (ok)", denied]),
    { ...act(["click 5 5"], ["Freefall went away"]), isError: true },
    { tool: "run_task", input: { text: "Export the chart" }, reply: ["{}"] },
  ]);
  expect(live).toEqual([
    ["Screen step: click 1 1", MAYBE],
    ["Looked at the screen", undefined],
    ["Screen step: point 10 20", undefined],
    ["Pointed: Show Export", undefined],
    ["Looked at the screen", undefined],
    ["Clicked: click 10 20", ACTS],
    ['Acted: type "hi"', ACTS],
    ["Not done: click 90 90", undefined],
    ["Partly done: click 10 20; click 90 90", ACTS],
    ["Screen step: click 5 5", ACTS],
    // Freefall may be back in another mode by now.
    ["Started a screen task: Export the chart", MAYBE],
  ]);
  expect(reopened).toEqual(live);
});

test("a script step saved without its mode makes no claim", async () => {
  const { older } = await runScript([look("guide"), act(["point 10 20"])]);
  expect(older).toEqual([
    ["Looked at the screen", undefined],
    ["Screen step: point 10 20", undefined],
  ]);
});

test("a full-size script keeps every ordinary step, whatever its call id", async () => {
  const steps = Array.from({ length: 255 }, () => act(["click 1024 768"], ["click 1024 768 (ok)"]));
  const { live, reopened, details } = await runScript([look("drive"), ...steps], "x".repeat(450));
  expect(reopened).toEqual(live);
  expect(JSON.stringify(details).length).toBeLessThan(33 * 1024);
});

test("a reply too long to save leaves its step unclaimed and the others whole", async () => {
  const long = `type "${"x".repeat(40_000)}"`;
  const { reopened, details } = await runScript([
    look("drive"),
    act(["click 10 20"]),
    act([long], [`${long} (denied: risk 1.00)`]),
    act(["click 30 40"]),
  ]);
  expect(reopened).toEqual([
    ["Looked at the screen", undefined],
    ["Clicked: click 10 20", ACTS],
    [expect.stringMatching(/^Screen step: type/), MAYBE],
    ["Clicked: click 30 40", ACTS],
  ]);
  expect(JSON.stringify(details).length).toBeLessThan(33 * 1024);
});

const builtIn = (tool: string, input: object, reply: readonly string[]): InnerStep => ({
  tool: builtInScreenToolName(tool),
  input: { ...CALCULATOR, ...input },
  reply,
});

test("a built-in step keeps what its row reads, and one too long to save is left out whole", async () => {
  const click = (more = "") =>
    builtIn("click", { element_token: "s00000001:15" }, [
      `Sent, effect not verified: performed AXPress on element [15] AXButton "" in window 102987 of pid 64873, in the background.${more}`,
    ]);
  const { steps, reply } = CALCULATOR_CLEARED;
  const { live, reopened, details } = await runScript([
    builtIn("get_window_state", {}, [CALCULATOR_READ]),
    click(),
    click("x".repeat(40_000)),
    { ...click(), reply: ["AXUIElementPerformAction(AXPress) returned -25202."], isError: true },
    { ...click(), picture: true },
    builtIn("run_steps", { steps, observe: {} }, reply),
  ]);
  const one = { screenElements: { "s00000001:15": { role: "button", name: "1" } } };
  expect(details).toEqual({
    calls: [],
    nestedOutputs: {
      "1": { content: [{ type: "text", text: '- [0] AXWindow "Calculator"' }] },
      "2": { content: [{ type: "text", text: click().reply?.[0] }], details: one },
      "4": { details: one },
      "5": { content: [{ type: "text", text: click().reply?.[0] }], details: one },
      "6": {
        content: [{ type: "text", text: reply[0] }],
        details: { screenElements: { "s00000001:4": { role: "button", name: "All Clear" } } },
      },
    },
  });
  expect(live[2]?.[0]).toBe("Clicked the button “1”");
  expect(reopened[2]?.[0]).toBe("Screen step: click an element");
  for (const index of [0, 1, 3, 4, 5]) expect(reopened[index]).toEqual(live[index]);
});

test("a look of a built-in step keeps only the name that its row reads", async () => {
  const listing = `\n  - [1] AXStaticText = "${"x".repeat(40_000)}"`;
  const read = (title: string) => `window_id=1 pid=1\n\n- [0] AXWindow "${title}" [id=main]`;
  const long = "“é”".repeat(20_000);
  const look = (reply: string, input = {}) => builtIn("get_window_state", input, [reply]);
  const list = (reply: string, input = {}) => builtIn("list_windows", input, [reply]);
  const { live, reopened, details } = await runScript([
    look(CALCULATOR_READ + listing),
    { ...look(CHROME_READ), picture: true },
    look(SHEET_READ),
    look(read(long)),
    look(read("")),
    look(SINCE_READ, { since: "s00000002" }),
    look(`since=s1; full read follows.\n${CHROME_READ}`, { since: "s1" }),
    list(CHROME_WINDOWS),
    list(SHEET_WINDOWS + listing),
    list("Found 1 window(s).\n- Notes (pid 7) (no title) [window_id: 9] 1x1+0+0"),
    list(CHROME_WINDOWS, { pid: undefined }),
    list("Found 0 window(s)."),
    builtIn("list_apps", {}, [`Found 1 app(s).${listing}`]),
    { ...look("the window is gone"), isError: true },
    { ...look(userSaidNoReason("screen")), isError: true },
  ]);
  const name = `${long.slice(0, 79)}…`;
  expect(live.map(([words]) => words)).toEqual([
    "Looked at “Calculator”",
    "Looked at “Freefall lab - Google Chrome”",
    "Looked at “save”",
    `Looked at “${name.replace(/[“”]/g, '"')}”`,
    "Looked at a window",
    "Looked at a window",
    "Looked at a window",
    "Listed the windows of “Google Chrome”",
    "Listed the windows of “TextEdit”",
    "Listed the windows of “Notes”",
    "Listed the open windows",
    "Listed the open windows",
    "Listed the apps",
    "Failed: look at a window",
    "Not done: look at a window",
  ]);
  expect(reopened).toEqual(live);
  const kept = (text: string) => ({ content: [{ type: "text", text }] });
  expect(details).toEqual({
    calls: [],
    nestedOutputs: {
      "1": kept('- [0] AXWindow "Calculator"'),
      "2": kept('- [0] AXWindow "Freefall lab - Google Chrome"'),
      "3": kept("- [0] AXSheet (save)"),
      "4": kept(`- [0] AXWindow "${name}"`),
      "8": kept('- Google Chrome (pid 1663) "Freefall lab" [window_id: 240]'),
      "9": kept('- TextEdit (pid 1754) "Untitled 3" [window_id: 718]'),
      "10": kept("- Notes (pid 7) (no title) [window_id: 9]"),
    },
  });
  expect(JSON.stringify(details).length).toBeLessThan(1_000);
});

test("the looks of a long script do not crowd out what its clicks keep", async () => {
  const click = builtIn("click", { element_token: "s00000001:15" }, [
    'Sent, effect not verified: performed AXPress on element [15] AXButton "" in window 102987 of pid 64873, in the background.',
  ]);
  const pairs = Array.from({ length: 125 }, () => [
    builtIn("get_window_state", {}, [CALCULATOR_READ]),
    click,
  ]);
  const { live, reopened, details } = await runScript(pairs.flat());
  const clicks = (rows: readonly unknown[]) => rows.filter((_, index) => index % 2 === 1);
  expect(clicks(reopened)).toEqual(clicks(live));
  expect(reopened[0]).toEqual(live[0]);
  expect(JSON.stringify(details).length).toBeLessThan(33 * 1024);
});

test("two scripts running together keep their own steps", async () => {
  const emit = await loadExtension();
  await emit("tool_result", {
    toolCallId: "look",
    toolName: screen("observe"),
    input: {},
    content: [{ type: "text", text: '{"mode":"guide"}' }],
    isError: false,
  });
  const inner = (id: string, line: string) => ({
    toolCallId: `${id}/1`,
    parentToolCallId: id,
    toolName: screen("act"),
    input: { lines: [line] },
  });
  for (const id of ["a", "b"]) await emit("tool_call", inner(id, `point ${id}`));
  for (const id of ["a", "b"]) {
    const content = [{ type: "text", text: `point ${id} (ok)` }];
    await emit("tool_result", { ...inner(id, `point ${id}`), content, isError: false });
  }
  for (const id of ["a", "b"]) {
    expect(
      await emit("tool_result", {
        toolCallId: id,
        toolName: "codemode",
        input: {},
        content: [],
        details: { calls: [] },
        isError: false,
      }),
    ).toEqual({
      details: {
        calls: [],
        nestedOutputs: {
          "1": {
            content: [{ type: "text", text: `point ${id} (ok)` }],
            details: { screenMode: "guide" },
          },
        },
      },
    });
  }
});

test("marks survive omitted shell arguments without storing commands, output or held steps", async () => {
  const command = "cp -f source copy # private-name" + "界".repeat(3000);
  const long = { tool: "bash", input: { command }, reply: ["private-output"], omitInput: true };
  // Pi also omits short arguments after the script's aggregate allowance is spent.
  const short = { tool: "bash", input: { command: "cp -f a b && kill 42" }, omitInput: true };
  const { live, reopened, older, details } = await runScript([
    long,
    { ...long, isError: true, reply: ["exit 1"] },
    { ...long, isError: true, reply: [userSaidNoReason("shell")] },
    { ...long, input: { command: "echo private-name" } },
    short,
  ]);
  expect(live.map((row) => row[1])).toEqual([
    "May overwrite files",
    "May overwrite files",
    undefined,
    undefined,
    "May overwrite files; Stops running programs",
  ]);
  expect(reopened).toEqual(live);
  expect(older.every((row) => row[1] === undefined)).toBe(true);
  expect(JSON.stringify(details)).not.toMatch(/private-|cp -f|界/);
});

test("a large screen reply cannot crowd out a shell mark", async () => {
  const reply = 'type "' + "x".repeat(32620) + '" (ok)';
  const { details, reopened } = await runScript([
    look("drive"),
    act(["type"], [reply]),
    { tool: "bash", input: { command: "cp -f a b" }, omitInput: true },
  ]);
  expect(reopened[2]?.[1]).toBe("May overwrite files");
  expect(Buffer.byteLength(JSON.stringify(details))).toBeLessThanOrEqual(32 * 1024);
  expect(reopened[1]?.[1]).toBe(MAYBE);
});

test("only a completed nested bash row with omitted input can use a bounded saved mark", () => {
  const saved = {
    toolName: "bash",
    parentCallId: "script",
    status: "success" as const,
    output: { details: { shellUndoMark: "May overwrite files" } },
  };
  expect(undoMarkOf(saved)).toBe("May overwrite files");
  expect(undoMarkOf({ ...saved, input: { command: "echo hello" } })).toBeUndefined();
  expect(undoMarkOf({ ...saved, input: { command: "kill 42" } })).toBe("Stops running programs");
  expect(undoMarkOf({ ...saved, toolName: "read" })).toBeUndefined();
  expect(undoMarkOf({ ...saved, status: "running" })).toBeUndefined();
  expect(undoMarkOf({ toolName: "bash", status: "success", output: saved.output })).toBeUndefined();
  for (const shellUndoMark of [null, {}, "X".repeat(2000), "May overwrite files\nprivate"]) {
    expect(undoMarkOf({ ...saved, output: { details: { shellUndoMark } } })).toBeUndefined();
  }
});
