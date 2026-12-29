import { expect, test } from "@playwright/test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { screenRowWords } from "../../contracts/screen-words";
import { undoMarkOf } from "../../contracts/undo-mark";
import { createMahoragaExtension } from "../../electron/mahoraga/extension";

type Handler = (event: unknown, ctx: unknown) => unknown;

interface InnerStep {
  readonly tool: string;
  readonly input?: Readonly<Record<string, unknown>>;
  readonly reply?: readonly string[];
  readonly isError?: boolean;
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
  const live: unknown[] = [];
  const calls: unknown[] = [];
  for (const [index, { tool, input = {}, reply = [], isError = false }] of steps.entries()) {
    const step = {
      toolCallId: `${scriptId}/${index + 1}`,
      parentToolCallId: scriptId,
      toolName: screen(tool),
      input,
    };
    await emit("tool_call", step);
    const result = {
      content: reply.map((text) => ({ type: "text", text })),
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
      arguments: input,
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
      nestedCalls: { calls, complete: true },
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
