import { mock } from "node:test";
import { expect, test } from "@playwright/test";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { PermissionLevel } from "../../contracts/mahoraga";
import { FREEFALL_STOPPED_NOTE, screenOutcomeOf } from "../../contracts/screen-outcome";
import { screenRefusalWords, screenRowWords } from "../../contracts/screen-words";
import { undoMarkOf } from "../../contracts/undo-mark";
import { createMahoragaExtension } from "../../electron/mahoraga/extension";
import {
  fastScreenTools,
  KEY_PACE_MS,
  paceLines,
  POLL_MS,
  pollEvery,
  POST_ACT_SETTLE_MS,
  runLines,
} from "../../electron/mahoraga/screen-fast-tools";

type Handler = (event: unknown, ctx: unknown) => unknown;
type Content = readonly { readonly type: string; readonly text?: string }[];
interface Outcome {
  readonly result: { readonly content: Content; readonly details?: unknown };
  readonly isError: boolean;
}
type Freefall = (
  tool: string,
  input: Record<string, unknown>,
  signal: AbortSignal | undefined,
) => string | readonly string[] | Error | Promise<string>;

const PREFIX = "mcp__freefall__freefall_";
const PICTURE = { type: "image", data: "cGljdHVyZQ==", mimeType: "image/jpeg" };
const TASK = { task_id: 7, title: "Export", state: "active", notes: [], origin: "model" };

async function load(level: PermissionLevel, mode: string, freefall: Freefall) {
  const handlers = new Map<string, Handler>();
  const tools = new Map<string, ToolDefinition>();
  let exposure = "direct";
  await createMahoragaExtension({
    stopped: { found: () => undefined, working: () => undefined },
    settings: () => ({ defaultLevel: level, shellFirst: true }),
    ownFolders: { app: "/own/app", agent: "/own/agent" },
    screen: { subscribe: () => () => undefined },
  })({
    on: (event: string, handler: Handler) => handlers.set(event, handler),
    registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
    getAllTools: () => [{ name: `${PREFIX}act`, exposure }, ...tools.values()],
  } as unknown as ExtensionAPI);

  const asked: string[] = [];
  const steps: string[] = [];
  let answer = true;
  const abort = new AbortController();
  const hostCtx = {
    cwd: "/project",
    hasUI: true,
    ui: {
      confirm: (_title: string, message: string) => {
        asked.push(message);
        return Promise.resolve(answer);
      },
    },
  };
  const emit = async (type: string, event: object) =>
    handlers.get(type)?.({ type, ...event }, hostCtx);

  async function pipeline(
    call: { toolCallId: string; toolName: string; input: Record<string, unknown> },
    execute: () => Promise<Outcome>,
  ): Promise<Outcome> {
    const gate = (await emit("tool_call", call)) as { block?: boolean; reason: string } | undefined;
    if (gate?.block) {
      return {
        result: { content: [{ type: "text", text: gate.reason }], details: {} },
        isError: true,
      };
    }
    const { result, isError } = await execute();
    const changed = await emit("tool_result", { ...call, ...result, isError });
    return { result: { ...result, ...(changed as object | undefined) }, isError };
  }

  async function executeTool(
    toolName: string,
    input: Record<string, unknown>,
    options: { signal?: AbortSignal } = {},
  ) {
    const tool = toolName.slice(PREFIX.length);
    steps.push(tool);
    return pipeline(
      { toolCallId: `outer/${steps.length}`, toolName, input, parentToolCallId: "outer" } as never,
      async () => {
        const reply = await freefall(tool, input, options.signal ?? abort.signal);
        const texts =
          reply instanceof Error ? [reply.message] : typeof reply === "string" ? [reply] : reply;
        const content = texts.map((text) => ({ type: "text", text }));
        return {
          result: {
            content: tool === "observe" ? [...content, PICTURE] : content,
            details: { server: "freefall" },
          },
          isError: reply instanceof Error,
        };
      },
    );
  }

  await emit("before_agent_start", { systemPromptOptions: { sections: {} } });
  await emit("tool_result", {
    toolCallId: "look",
    toolName: `${PREFIX}observe`,
    input: {},
    content: [{ type: "text", text: JSON.stringify({ mode }) }],
    isError: false,
  });
  return {
    asked,
    steps,
    tools,
    abort,
    refuse: () => {
      answer = false;
    },
    hide: async () => {
      exposure = "hidden";
      await emit("before_agent_start", { systemPromptOptions: { sections: {} } });
    },
    run: async (name: string, input: Record<string, unknown>) => {
      const { result, isError } = await pipeline(
        { toolCallId: "outer", toolName: name, input },
        async () => ({
          result: (await tools
            .get(name)
            ?.execute("outer", input as never, abort.signal, undefined, {
              ...hostCtx,
              executeTool,
            } as never)) as Outcome["result"],
          isError: false,
        }),
      );
      const row = {
        toolName: name,
        input,
        status: isError ? ("error" as const) : ("success" as const),
        output: result,
      };
      return {
        isError,
        texts: result.content.flatMap(({ text }) => (text === undefined ? [] : [text])),
        pictures: result.content.filter(({ type }) => type === "image").length,
        words: screenRowWords(row),
        outcome: screenOutcomeOf(row),
        mark: undoMarkOf(row),
        refusal: screenRefusalWords(row),
      };
    },
  };
}

const acting =
  (mode: string, replies: readonly string[] | Error): Freefall =>
  (tool) =>
    tool === "act" ? replies : JSON.stringify({ seq: 2, mode, label: "Idle" });

const CLICKS = { lines: ['open "Calculator"', "click 10 20"] };
const CLICKED = ['open "Calculator" (ok)', "click 10 20 (ok)"];

test("the tools are offered only while Freefall's own tools can be reached", async () => {
  const harness = await load("drive", "drive", acting("drive", CLICKED));
  expect([...harness.tools.values()].map(({ name, exposure }) => [name, exposure])).toEqual([
    ["screen_do", "model-only"],
    ["screen_task", "model-only"],
  ]);
  await harness.hide();
  expect([...harness.tools.values()].map(({ exposure }) => exposure)).toEqual(["hidden", "hidden"]);
});

test("both fast tools describe lagging pictures and a read-only check before further input", async () => {
  const harness = await load("drive", "drive", acting("drive", CLICKED));
  for (const name of ["screen_do", "screen_task"]) {
    const description = harness.tools.get(name)?.description;
    expect(description).not.toMatch(/fresh picture/i);
    expect(description).toMatch(/picture.*(?:cached|lag)/i);
    expect(description).toMatch(/read-only look.*screen_do.*no lines/i);
    expect(description).toMatch(/stop/i);
  }
  expect(harness.steps).toEqual([]);
});

test("screen_do acts, looks and answers both in one result", async () => {
  const harness = await load("drive", "drive", acting("drive", CLICKED));
  expect(await harness.run("screen_do", CLICKS)).toEqual({
    isError: false,
    texts: [...CLICKED, '{"seq":2,"mode":"drive","label":"Idle"}'],
    pictures: 1,
    words: 'Did on screen: open "Calculator"; click 10 20',
    outcome: "ran",
    mark: "Acts in a live app",
    refusal: undefined,
  });
  expect(harness.steps).toEqual(["act", "observe"]);
});

const BURST = Array.from({ length: 7 }, (_, i) => `click ${i + 1} 20`);
const ack = (lines: readonly string[]) => lines.map((line) => `${line} (ok)`);
const frame = (seq: number, mode = "drive") =>
  JSON.stringify({ seq, mode, label: "Listening", tasks: [] });

test("a Drive transition can show a later frame in the same result without replay", async () => {
  for (const [lines, intermediate, final] of [
    [BURST, "0", "sum"],
    [["press cmd+n"], "file chooser", "document"],
  ] as const) {
    const times: number[] = [];
    const started = performance.now();
    const harness = await load("drive", "drive", (tool, input) => {
      if (tool === "act") {
        expect(input.lines).toEqual(lines);
        return ack(lines);
      }
      times.push(performance.now() - started);
      return JSON.stringify({
        mode: "drive",
        seq: times.length,
        label: "Listening",
        view: times.length === 1 || performance.now() - started < 620 ? intermediate : final,
      });
    });
    const done = await harness.run("screen_do", { lines });
    expect(harness.steps).toEqual(["act", "observe", "observe"]);
    expect(times[1]).toBeGreaterThanOrEqual(620);
    expect(done.texts.slice(0, lines.length)).toEqual(ack(lines));
    expect(done.texts.join(" ")).toContain(`"view":"${final}"`);
    expect(done.texts.join(" ")).not.toContain(`"view":"${intermediate}"`);
    expect(done.texts.join(" ")).toMatch(/may still lag/i);
    expect(done).toMatchObject({ outcome: "ran", pictures: 1 });
  }
});

test("command spelling keeps the Drive recheck and requires the exact acknowledged step", async () => {
  for (const [lines, echo] of [
    [["- hotkey(meta+n)"], ["hotkey meta+n"]],
    [["hotkey(cmd+n) // blank"], ["hotkey(cmd+n)"]],
    [["`key command + n`"], ["key command + n"]],
    [["1. press rightcmd+n // blank"], ["press rightcmd+n"]],
    [
      ["click 10 20", "dblclick(30,40)"],
      ["click 10 20", "dblclick 30,40"],
    ],
    [
      ["click 10 20", "dblclick(30.5,40)"],
      ["click 10 20", "dblclick 30.5,40"],
    ],
    [
      ["right_click(1.4,2.5)", "click 10 20.5 right"],
      ["right_click 1.4,2.5", "click 10 20.5 right"],
    ],
    [
      ["doubleclick 10 20", "double_click(30, 40)"],
      ["doubleclick 10 20", "double_click 30, 40"],
    ],
    [
      ["double click 10 20", "double-click 30 40"],
      ["double click 10 20", "double-click 30 40"],
    ],
    [
      ["1) right_click(1,2)", "> click 30 40"],
      ["right_click 1,2", "click 30 40"],
    ],
  ] as const) {
    let seq = 0;
    const harness = await load("drive", "drive", (tool, input) => {
      if (tool === "act") {
        expect(input.lines).toEqual(lines);
        return ack(echo);
      }
      return frame(++seq);
    });
    const done = await harness.run("screen_do", { lines });
    expect(harness.steps, lines.join("; ")).toEqual(["act", "observe", "observe"]);
    expect(done).toMatchObject({ pictures: 1, outcome: "ran" });
  }
  const mismatch = await load("drive", "drive", acting("drive", ["press cmd+n (ok)"]));
  const result = await mismatch.run("screen_do", { lines: ["- hotkey(meta+n)"] });
  expect(mismatch.steps).toEqual(["act", "observe"]);
  expect(result).toMatchObject({ pictures: 0, outcome: "unclear" });
});

test("comma-separated Drive bursts withhold the first picture and require exact receipts", async () => {
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  mock.method(performance, "now", () => Date.now());
  try {
    for (const [lines, result] of [
      [["click,10,20", "click,80,30"], "later"],
      [["click,10,20", "click,80,30"], "mismatched"],
      [["click,,10,20,left", "dblclick,80,30"], "stale"],
      [["click ,١٠,٢٠.٥,middle,x2", "click 80,30,right"], "later"],
      [["move,10,20", "click,80,30"], "ordinary"],
    ] as const) {
      let seq = 0;
      const harness = await load("drive", "drive", (tool) => {
        if (tool === "act") return result === "mismatched" ? ack(lines).reverse() : ack(lines);
        return frame(result === "stale" ? 1 : ++seq);
      });
      const pending = harness.run("screen_do", { lines });
      const flush = () => new Promise((resolve) => setImmediate(resolve));
      await flush();
      mock.timers.tick(POST_ACT_SETTLE_MS);
      await flush();
      mock.timers.tick(300);
      const done = await pending;
      const later = result === "later" || result === "stale";
      expect
        .soft(harness.steps, result)
        .toEqual(later ? ["act", "observe", "observe"] : ["act", "observe"]);
      if (result === "later" || result === "ordinary") {
        expect.soft(done.texts, result).toContain(frame(later ? 2 : 1));
        expect.soft(done.pictures, result).toBe(1);
      } else {
        expect.soft(done.pictures, result).toBe(0);
        expect.soft(done.texts.join(" "), result).toMatch(/unverified.*do not repeat/i);
      }
    }
  } finally {
    mock.reset();
  }
});

test("mixed New recheck requires the complete paced batch and action-specific receipts", async () => {
  const edit = 'type "draft"';
  const shortcut = "press cmd+n";
  const typed = edit + ' (ok, into textfield "Title")';
  const wait = "wait 100 (ok)";
  const key = shortcut + " (ok)";
  for (const replies of [
    [typed, wait],
    [typed],
    [typed, key],
    [typed, wait, shortcut + ' (ok, into textfield "Title")'],
    [typed, wait, shortcut + " (ok, its window came to the front first)"],
    [typed, wait, "press cmd+t (ok)"],
    [typed, wait, typed],
    [key, wait, typed],
    [edit + " (ok, into button)", wait, key],
    [edit + ' (ok, into textfield "Title") (ok)', wait, key],
    [edit + ' (denied: no) (ok, into textfield "Title")', wait, key],
  ]) {
    const harness = await load("drive", "drive", acting("drive", replies));
    const done = await harness.run("screen_do", { lines: [edit, shortcut] });
    expect.soft(harness.steps, replies.join("; ")).toEqual(["act", "observe"]);
    expect.soft(done, replies.join("; ")).toMatchObject({ pictures: 0, outcome: "unclear" });
  }
});

test("a rejected or mismatched double click never earns a second look", async () => {
  const rejected = await load(
    "drive",
    "drive",
    acting("drive", new Error("invalid command batch")),
  );
  await rejected.run("screen_do", { lines: ["click 10 20", "double click #٣"] });
  expect(rejected.steps).toEqual(["act"]);

  const mismatch = await load(
    "drive",
    "drive",
    acting("drive", ack(["click 10 20", "double 30 40"])),
  );
  const result = await mismatch.run("screen_do", { lines: ["click 10 20", "dblclick(30,40)"] });
  expect(mismatch.steps).toEqual(["act", "observe"]);
  expect(result).toMatchObject({ pictures: 0, outcome: "unclear" });
});

test("a fractional click needs the exact receipt before another look", async () => {
  const lines = ["click 10 20", "dblclick(30.5,40)"];
  for (const [reply, outcome] of [
    ["dblclick 30,40 (ok)", "unclear"],
    ["dblclick 30.5,40 (denied: no)", "partly"],
  ] as const) {
    const harness = await load("drive", "drive", acting("drive", ["click 10 20 (ok)", reply]));
    const done = await harness.run("screen_do", { lines });
    expect(harness.steps).toEqual(["act", "observe"]);
    expect(done.outcome).toBe(outcome);
    expect(done.pictures).toBe(0);
    expect(done.texts).toContain(reply);
  }
});

test("only processing the matching first receipt counts toward the recheck delay", async () => {
  const look = PREFIX + "observe";
  const input = "press cmd+n";
  const make = () => {
    let receive: Handler | undefined;
    const api = {
      on: (name: string, handler: Handler) => {
        if (name === "tool_result") receive = handler;
      },
      registerTool: (tool: ToolDefinition) => {
        if (tool.name === "screen_do") run = tool.execute;
      },
    };
    let run: ToolDefinition["execute"];
    const tools = fastScreenTools(api as unknown as ExtensionAPI);
    tools.offer(true);
    return {
      run: (executeTool: unknown) =>
        run("step", { lines: [input] }, undefined, undefined, { executeTool } as never),
      record: (content: Content, id = "step/2") =>
        receive?.(
          { toolName: look, parentToolCallId: "step", toolCallId: id, content, isError: false },
          {},
        ),
    };
  };
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  mock.method(performance, "now", () => Date.now());
  const budgets: number[] = [];
  mock.method(AbortSignal, "timeout", (ms: number) => {
    budgets.push(ms);
    return new AbortController().signal;
  });
  try {
    for (const kind of [
      "match",
      "slow",
      "missing",
      "old",
      "other session",
      "wrong id",
      "copy",
      "changed",
      "metadata",
    ]) {
      const here = make();
      let content = [{ type: "text", text: frame(1) }, { ...PICTURE }];
      if (kind === "old") here.record(content);
      const starts: number[] = [];
      const begin = Date.now();
      const pending = here.run(async (name: string) => {
        const toolCall = { name, id: "step/" + (starts.length + 1) };
        starts.push(Date.now() - begin);
        if (name !== look)
          return {
            toolCall,
            isError: false,
            result: {
              details: { screenMode: "drive" },
              content: [{ type: "text", text: input + " (ok)" }],
            },
          };
        if (starts.length === 3) {
          // Even when normalization outlasts the wait, the full read budget remains.
          if (kind === "slow") mock.timers.tick(499);
          return {
            toolCall,
            isError: false,
            result: { content: [{ type: "text", text: frame(2) }, PICTURE] },
          };
        }
        mock.timers.tick(120); // queue, permission and controller time are never credited
        if (kind === "other session") make().record(content);
        else if (kind === "wrong id") here.record(content, "step/3");
        else if (kind !== "old" && kind !== "missing") here.record(content);
        mock.timers.tick(kind === "slow" ? 340 : 40); // Pi processes the image
        if (kind === "copy") content = [...content];
        if (kind === "changed") content[1] = { ...PICTURE, data: "bmV3" };
        if (kind === "metadata") content[0] = { type: "text", text: frame(0) };
        return { toolCall, isError: false, result: { content } };
      });
      const flush = () => new Promise((done) => setImmediate(done));
      await flush();
      mock.timers.tick(350);
      await flush();
      mock.timers.tick(260);
      await flush();
      mock.timers.tick(40);
      const result = await pending;
      expect(result.content, kind).toContainEqual(PICTURE);
      const wait = kind === "match" ? 260 : kind === "slow" ? 0 : 300;
      expect(starts, kind).toEqual([0, 350, 470 + (kind === "slow" ? 340 : 40) + wait]);
      expect(budgets.pop(), kind).toBe(500 + wait);
    }
  } finally {
    mock.reset();
  }
});

for (const lines of [BURST, ["press cmd+n"]]) {
  test(`Drive recheck deadline holds even before the timer callback for ${lines[0]}`, async () => {
    mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
    mock.method(performance, "now", () => Date.now());
    // The event loop can return a frame before running an already-due timeout callback.
    mock.method(AbortSignal, "timeout", () => new AbortController().signal);
    const flush = () => new Promise((done) => setImmediate(done));
    try {
      for (const kind of ["timely", "boundary", "late", "overslept", "Stop"]) {
        let looks = 0;
        const harness = await load("drive", "drive", (tool, _, signal) => {
          if (tool === "act") return ack(lines);
          if (++looks === 2) {
            if (kind === "Stop") harness.abort.abort();
            expect(signal?.aborted, kind).toBe(kind === "Stop");
            if (kind !== "Stop")
              mock.timers.tick(kind === "timely" ? 499 : kind === "boundary" ? 500 : 501);
          }
          return frame(looks);
        });
        const pending = harness.run("screen_do", { lines });
        await flush();
        mock.timers.tick(POST_ACT_SETTLE_MS);
        await flush();
        mock.timers.tick(kind === "overslept" ? 801 : 300);
        const result = await pending;
        expect(harness.steps, kind).toEqual(
          kind === "overslept" ? ["act", "observe"] : ["act", "observe", "observe"],
        );
        expect(result.texts.slice(0, lines.length), kind).toEqual(ack(lines));
        if (kind === "timely") {
          expect(result, kind).toMatchObject({ pictures: 1, outcome: "ran" });
          expect(result.texts, kind).toContain(frame(2));
        } else {
          expect(result, kind).toMatchObject({ pictures: 0, outcome: "unclear" });
          expect(result.texts.join(" "), kind).toMatch(/unverified.*do not repeat/i);
        }
      }
    } finally {
      mock.reset();
    }
  });
}

test("a cached non-Drive mode cannot dismiss a possible live transition, even if seen again", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    for (const lines of [["press cmd+n"], ["click,10,20", "click,80,30"]]) {
      const practice = lines.map((line) => line + " (ok, simulated)");
      const refused = [lines[0] + " (refused: guide mode never acts)"];
      for (const [mode, seen, reply, outcome] of [
        ["guide", "drive", ack(lines), "unclear"],
        ["dry-run", "drive", ack(lines), "unclear"],
        ["background", "drive", ack(lines), "unclear"],
        ["dry-run", "drive", practice, "practised"],
        ["guide", "drive", refused, "stopped"],
        ["guide", "guide", ack(lines), "unclear"],
        ["dry-run", "dry-run", ack(lines), "unclear"],
        ["background", "background", ack(lines), "ran"],
        ["dry-run", "dry-run", practice, "practised"],
        ["guide", "guide", refused, "stopped"],
        ...(lines.length > 1
          ? ([
              ["guide", "guide", ack(lines).reverse(), "unclear"],
              ["dry-run", "dry-run", [...practice].reverse(), "unclear"],
            ] as const)
          : []),
      ] as const) {
        const harness = await load("drive", mode, (tool) =>
          tool === "act" ? reply : frame(1, seen),
        );
        const pending = harness.run("screen_do", { lines });
        await new Promise((resolve) => setImmediate(resolve));
        mock.timers.tick(POST_ACT_SETTLE_MS);
        const done = await pending;
        expect(harness.steps).toEqual(["act", "observe"]);
        expect.soft(done.texts.slice(0, reply.length), mode).toEqual(reply);
        expect.soft(done.outcome, mode).toBe(outcome);
        if (outcome === "unclear") {
          expect.soft(done.pictures, mode).toBe(0);
          expect.soft(done.texts.join(" "), mode).toMatch(/unverified.*do not repeat/i);
        } else {
          expect.soft(done.pictures, mode).toBe(1);
        }
      }
    }
  } finally {
    mock.reset();
  }
});

test("only ordered, fully acknowledged Drive transitions with usable evidence qualify", async () => {
  for (const [mode, replies, first] of [
    ["background", ack(BURST), frame(1, "background")],
    ["dry-run", ack(BURST), frame(1, "dry-run")],
    ["unknown", ack(BURST), frame(1)],
    ["drive", ack(BURST).reverse(), frame(1)],
    ["drive", ack(BURST).slice(1), frame(1)],
    ["drive", ["click 1 20 (denied: no)"], frame(1)],
    ["drive", ack(BURST), frame(1, "background")],
    ["drive", ack(BURST), '{"mode":"drive"}'],
    ["drive", ack(BURST), '{"mode":"drive","seq":3,"label":"Paused"}'],
    ["drive", ack(BURST), new Error("No frame")],
  ] as const) {
    const harness = await load("drive", mode, (tool) => (tool === "act" ? replies : first));
    const result = await harness.run("screen_do", { lines: BURST });
    expect(harness.steps).toEqual(["act", "observe"]);
    if (mode === "unknown") expect(result).toMatchObject({ outcome: "unclear", pictures: 0 });
  }
});

test("static, missing and contradictory later frames leave the result unverified", async () => {
  for (const later of [
    frame(1),
    frame(0),
    frame(2, "background"),
    '{"mode":"drive","seq":"2"}',
    new Error("No frame"),
  ]) {
    let looks = 0;
    const harness = await load("drive", "drive", (tool) => {
      if (tool === "act") return ack(BURST);
      return ++looks === 1 ? frame(1) : later;
    });
    const done = await harness.run("screen_do", { lines: BURST });
    expect(harness.steps).toEqual(["act", "observe", "observe"]);
    expect(done.pictures).toBe(0);
    expect(done.texts.join(" ")).toMatch(/unverified.*do not repeat/i);
    expect(done.outcome).toBe("unclear");
  }
});

test("Stop during the extra settle prevents another observation", async () => {
  const harness = await load("drive", "drive", (tool) => {
    if (tool === "act") return ack(BURST);
    setTimeout(() => harness.abort.abort(), 10);
    return frame(1);
  });
  const done = await harness.run("screen_do", { lines: BURST });
  expect(harness.steps).toEqual(["act", "observe"]);
  expect(done.pictures).toBe(0);
});

test("screen_do with no lines only looks", async () => {
  const harness = await load("look", "drive", acting("drive", CLICKED));
  expect(await harness.run("screen_do", { lines: [] })).toMatchObject({
    pictures: 1,
    words: "Looked at the screen",
    mark: undefined,
  });
  expect(harness.steps).toEqual(["observe"]);
  expect(harness.asked).toEqual([]);
});

test("a practised, stopped or half-run batch never reads as done", async () => {
  const cases: [string, string[], string, string][] = [
    ["dry-run", CLICKED, "practised", "Only practised"],
    ["drive", CLICKED.map((line) => line.replace("ok", "ok, simulated")), "practised", "Only"],
    ["drive", ['open "Calculator" (denied: risk 1.00)'], "stopped", "Not done"],
    ["drive", ['open "Calculator" (ok)', "click 10 20 (denied: no)"], "partly", "Partly done"],
  ];
  for (const [mode, replies, outcome, words] of cases) {
    const done = await (await load("drive", mode, acting(mode, replies))).run("screen_do", CLICKS);
    expect(done.outcome).toBe(outcome);
    expect(done.words).toContain(words);
  }
});

test("a plain ok in dry-run is practice only while the look after it still says dry-run", async () => {
  for (const [look, words, mark] of [
    ['{"mode": "dry-run"}', /^Only practised: /, undefined],
    ['{"mode": "drive"}', /^Screen step: /, "May have acted in a live app"],
    [new Error("no screen frame"), /^Screen step: /, "May have acted in a live app"],
  ] as const) {
    const harness = await load("drive", "dry-run", (tool) => (tool === "act" ? CLICKED : look));
    const done = await harness.run("screen_do", CLICKS);
    expect(done.words).toMatch(words);
    expect(done.mark).toBe(mark);
  }
});

test("a batch whose mode the look contradicts is not claimed as done", async () => {
  const harness = await load("drive", "background", acting("dry-run", CLICKED));
  expect((await harness.run("screen_do", CLICKS)).words).toMatch(/^Screen step: /);
});

const NOT_LOOKED = "There is no fresh picture: Mahoraga did not look after this step.";
const LOOK_YOURSELF = `${NOT_LOOKED} To see the screen, call screen_do with no lines.`;

test("an act call Freefall refuses is shown as failed, without a look", async () => {
  const reason = "drive requires explicit app consent";
  const error = new Error(`Error executing tool freefall_act: ${reason}`);
  const harness = await load("drive", "drive", acting("drive", error));
  expect(await harness.run("screen_do", CLICKS)).toMatchObject({
    texts: [error.message, LOOK_YOURSELF],
    pictures: 0,
    outcome: "failed",
    words: 'Do on screen: open "Calculator"; click 10 20',
    refusal: `Freefall said: ${reason}`,
  });
  expect(harness.steps).toEqual(["act"]);
});

test("a task Freefall does not start is shown as failed, without a look", async () => {
  const harness = await load("drive", "drive", () => new Error("a task is already running"));
  const done = await harness.run("screen_task", { text: "Export the chart" });
  expect(done).toMatchObject({
    texts: ["a task is already running", LOOK_YOURSELF],
    pictures: 0,
    outcome: "failed",
  });
  expect(harness.steps).toEqual(["run_task"]);
});

test("a stopped Freefall is not looked at, and the agent is not told to look", async () => {
  const stopped = "click 10 20 (error: mode_unavailable)";
  for (const [replies, outcome, mark] of [
    [['open "Calculator" (error: mode_unavailable)'], "stopped", undefined],
    [[CLICKED[0] ?? "", stopped], "partly", "Acts in a live app"],
  ] as const) {
    const harness = await load("drive", "drive", acting("drive", replies));
    const done = await harness.run("screen_do", CLICKS);
    expect(done).toMatchObject({ pictures: 0, outcome, mark });
    expect(done.texts).toEqual([...replies, FREEFALL_STOPPED_NOTE, NOT_LOOKED]);
    expect(harness.steps).toEqual(["act"]);
  }
});

test("a step that may have changed the screen is given a moment before the look", async () => {
  const times: [string, number][] = [];
  const executeTool = (tool: string) => {
    times.push([tool.slice(PREFIX.length), Date.now()]);
    return Promise.resolve({
      result: { content: [{ type: "text", text: "wait 1 (ok)" }] },
      isError: false,
    });
  };
  const waited = async (lines: string[]) => {
    times.length = 0;
    await runLines({ lines }, undefined, { executeTool } as never, 150);
    const [first, last] = [times.at(0)?.[1] ?? 0, times.at(-1)?.[1] ?? 0];
    expect(times.at(-1)?.[0]).toBe("observe");
    return last - first >= 140;
  };
  expect(POST_ACT_SETTLE_MS).toBe(350);
  expect(await waited(["click 1 2"])).toBe(true);
  expect(await waited(["wait 1", "press return"])).toBe(true);
  expect(await waited(['point "the Save button"'])).toBe(true);
  expect(await waited([])).toBe(false);
  expect(await waited(["wait 1", 'point 1 2 "Here"'])).toBe(false);
});

// Both pinned controllers gave this exact reply in the separate TextEdit focus trial.
const EDIT = 'type "Hello World!"';
const denied = (line: string) => `${line} (denied: the focused element is unknown (not confirmed))`;

async function checkAfter(
  lines: string[],
  replies: (string | typeof PICTURE)[],
  { mode = "drive", error = false, stop = false } = {},
) {
  const calls: [string, number][] = [];
  const abort = new AbortController();
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const pending = runLines({ lines }, abort.signal, {
      executeTool: async (name, _args, options) => {
        expect(options?.signal).toBe(abort.signal);
        calls.push([name.slice(PREFIX.length), Date.now()]);
        const act = name === `${PREFIX}act`;
        if (act && stop) abort.abort();
        const parts = act ? replies : [JSON.stringify({ mode, seq: 1 }), PICTURE];
        return {
          toolCall: { id: String(calls.length), type: "toolCall", name, arguments: {} },
          isError: act && error,
          result: {
            content: parts.map((part) =>
              typeof part === "string"
                ? { type: "text" as const, text: part }
                : { ...part, type: "image" as const },
            ),
            details: { screenMode: mode },
          },
        };
      },
    });
    await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(349);
    await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(1);
    const result = await pending;
    return { calls, result };
  } finally {
    mock.timers.reset();
  }
}

test("a matching Background look still needs ordered receipts for the entire transition", async () => {
  const burst = ["click 10 20", "click 30 40"];
  const first = "click 10 20 (ok)";
  const second = "click 30 40 (ok)";
  const shortcut = "press cmd+n";
  const typed = EDIT + ' (ok, into textfield "Title")';
  const wait = "wait 100 (ok)";
  const opened = shortcut + " (ok)";
  const refused = shortcut + " (denied: not confirmed)";
  for (const [lines, replies, outcome] of [
    [burst, [first, second], "ran"],
    [burst, [second, first], "unclear"],
    [burst, [], "unclear"],
    [burst, [first], "unclear"],
    [burst, [second], "unclear"],
    [burst, [first, first], "unclear"],
    [burst, [first, second, second], "unclear"],
    [burst, [first, "click 30 40 (ok, simulated)"], "unclear"],
    [burst, [first, "click 30 40 (error: lost acknowledgement)"], "unclear"],
    [burst, [first, "click 30 40 (denied: not confirmed)"], "partly"],
    [[shortcut], [refused], "stopped"],
    [[shortcut], ["press cmd+s (denied: not confirmed)"], "unclear"],
    [[EDIT, shortcut], [typed, wait, opened], "ran"],
    [[EDIT, shortcut], [typed, opened], "unclear"],
    [[EDIT, shortcut], [typed, wait, refused], "partly"],
  ] as const) {
    const { calls, result } = await checkAfter([...lines], [...replies], { mode: "background" });
    const label = JSON.stringify(replies);
    const step = {
      toolName: "screen_do",
      input: { lines },
      output: result,
      status: "success",
    } as const;
    expect.soft(calls, label).toEqual([
      ["act", 0],
      ["observe", POST_ACT_SETTLE_MS],
    ]);
    expect.soft(screenOutcomeOf(step), label).toBe(outcome);
    const visible = outcome === "ran" || outcome === "stopped";
    expect
      .soft(
        result.content.filter((part) => part.type === "image"),
        label,
      )
      .toHaveLength(visible ? 1 : 0);
    const texts = result.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
    const shown = replies.filter((reply) => reply !== wait);
    expect.soft(texts.slice(0, shown.length), label).toEqual(shown);
    expect.soft(/unverified.*do not repeat/i.test(texts.join(" ")), label).toBe(!visible);
  }
});

test("all-ok receipts cannot bypass the direct stroke limit for a later picture", async () => {
  const strokes = Array.from({ length: 6 }, (_, i) => `drag ${i} 2 90 50`);
  for (const extra of [[], ["drag 6 2 90 50"], ["hold mouse", "release all"]]) {
    const lines = [...strokes, ...extra, "press cmd+n"];
    let seq = 0;
    const harness = await load("drive", "drive", (tool) =>
      tool === "act" ? ack(lines) : frame(++seq),
    );
    const result = await harness.run("screen_do", { lines });
    if (!extra.length) {
      expect(harness.steps).toEqual(["act", "observe", "observe"]);
      expect(result).toMatchObject({ pictures: 1, outcome: "ran" });
    } else {
      expect.soft(harness.steps).toEqual(["act", "observe"]);
      expect.soft(result).toMatchObject({ pictures: 0, outcome: "unclear" });
      expect.soft(result.texts.join(" ")).toMatch(/unverified.*do not repeat/i);
    }
  }
});

test("risky refusals require ordered receipts for every dispatch including pacing", async () => {
  const shortcut = "press cmd+n";
  const refused = shortcut + " (denied: not confirmed)";
  const wrong = "click 10 20 (denied: not confirmed)";
  const typed = EDIT + ' (ok, into textfield "Title")';
  const wait = "wait 100 (ok)";
  const burst = ["click 10 20", "click 30 40"];
  const clicked = "click 10 20 (ok)";
  const halted = "click 30 40 (denied: risk (not confirmed))";
  const circle = "circle 40 50 12";
  const notDrawn = circle + " (not drawn: drawing too fast (at most 4 in 1 s))";
  const capped = " (skipped: more than 6 strokes in one turn)";
  const skipped = " (skipped: an earlier line went past the drawing limit)";
  const strokes = Array.from({ length: 6 }, (_, i) => `drag ${i} 2 90 50`);
  const hold = "hold mouse";
  const strokeBatch = [...strokes, hold, shortcut, "release all"];
  const limited = [...ack(strokes), hold + capped];
  for (const [lines, replies, outcome] of [
    [[shortcut], [refused], "stopped"],
    [["hotkey(cmd+n)"], ["hotkey cmd+n (denied: not confirmed)"], "stopped"],
    [[shortcut], [wrong], "unclear"],
    [[shortcut], [shortcut + " (ok) (denied: no)"], "unclear"],
    [[shortcut], [refused + " (denied: no)"], "unclear"],
    [[shortcut], [shortcut + " (not drawn: limit)"], "unclear"],
    [
      [shortcut],
      [shortcut + " (not pressed: Start is already open, and the key would close it)"],
      "unclear",
    ],
    [[shortcut], [shortcut + " (not run: unknown control)"], "unclear"],
    [[shortcut], [shortcut + " (skipped: interrupted)"], "stopped"],
    [[shortcut], [shortcut + skipped], "unclear"],
    [[shortcut], [shortcut + capped], "unclear"],
    [burst, [wrong, "click 30 40 (ok)"], "unclear"],
    [burst, [wrong, halted], "unclear"],
    [burst, ["click 10 20 (skipped: interrupted)", "click 30 40 (ok)"], "unclear"],
    [burst, [clicked, "click 30 40 (not drawn: limit)"], "unclear"],
    [[circle, shortcut], [notDrawn, shortcut + " (ok)"], "partly"],
    [[circle, shortcut], [circle + " (denied: not confirmed)", shortcut + " (ok)"], "unclear"],
    [strokeBatch, [...limited, shortcut + skipped, "release all (ok)"], "partly"],
    [[...strokes, hold, circle, shortcut], [...limited, notDrawn, shortcut + skipped], "partly"],
    [[...strokes, hold, circle, shortcut], [...limited, notDrawn, shortcut + " (ok)"], "unclear"],
    [strokeBatch, [...limited, shortcut + " (not drawn: limit)", "release all (ok)"], "unclear"],
    [
      [...strokes, hold, "release mouse", shortcut],
      [...limited, "release mouse" + skipped, shortcut + skipped],
      "partly",
    ],
    [strokeBatch, [...limited, shortcut + " (ok)", "release all (ok)"], "unclear"],
    [burst, [clicked, halted], "partly"],
    [burst, [halted, clicked], "unclear"],
    [burst, [clicked, wrong], "unclear"],
    [burst, ["click 10 20 (ok, into textarea)", halted], "unclear"],
    [burst, [halted, wrong], "unclear"],
    [[EDIT, shortcut], [typed, wait, refused], "partly"],
    [[EDIT, shortcut], [typed, refused], "unclear"],
    [[EDIT, shortcut], [typed, wait, wrong], "unclear"],
    [[EDIT, shortcut], [typed, "wait 200 (ok)", refused], "unclear"],
  ] as const) {
    const { calls, result } = await checkAfter([...lines], [...replies]);
    const step = {
      toolName: "screen_do",
      input: { lines },
      output: result,
      status: "success",
    } as const;
    const label = replies.join("; ");
    expect.soft(calls, label).toEqual([
      ["act", 0],
      ["observe", POST_ACT_SETTLE_MS],
    ]);
    expect.soft(screenOutcomeOf(step), label).toBe(outcome);
    expect
      .soft(
        result.content.some((part) => part.type === "image"),
        label,
      )
      .toBe(outcome === "stopped");
    const texts = result.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
    expect
      .soft(
        texts.some((text) => /unverified.*do not repeat/i.test(text)),
        label,
      )
      .toBe(outcome !== "stopped");
    const shown = replies.filter((text) => text !== wait);
    expect.soft(texts.slice(0, shown.length), label).toEqual(shown);
  }
});

test("a single exact Drive focus denial checks once without a settle", async () => {
  const { calls, result } = await checkAfter([EDIT], [denied(EDIT)]);
  expect(calls).toEqual([
    ["act", 0],
    ["observe", 0],
  ]);
  expect(result.details).toEqual({
    step: { status: "success", replies: 1 },
    screenMode: "drive",
    modeConfirmed: true,
  });
  expect(result.content).toEqual([
    { type: "text", text: denied(EDIT) },
    { type: "text", text: '{"mode":"drive","seq":1}' },
    PICTURE,
  ]);
});

test("only the known denial of a single unambiguous edit can omit the settle", async () => {
  const cases: [string[], (string | typeof PICTURE)[], string?][] = [
    [[EDIT], []],
    [[EDIT], ["[]"]],
    [[EDIT], [denied('type "Other text"')]],
    [[EDIT], [denied(EDIT).slice(0, -1)]],
    [[EDIT], [denied(EDIT) + "\n"]],
    [[EDIT], [EDIT + " (ok)\n" + denied(EDIT)]],
    [[EDIT], [denied(EDIT), PICTURE]],
    [[EDIT], [denied(EDIT), denied(EDIT)]],
    [[EDIT], [denied(EDIT)], "dry-run"],
    [[EDIT], [denied(EDIT)], "background"],
    [[EDIT], [denied(EDIT)], "unknown"],
    [[EDIT], [EDIT + " (ok, simulated)"], "dry-run"],
    [[EDIT], [EDIT + " (ok)"]],
    [[EDIT], [EDIT + " (denied: risk 1.00 (not confirmed))"]],
    [[EDIT], [EDIT + " (error: stale_target)"]],
    [[EDIT], [EDIT + " (error: denied: the focused element is unknown (not confirmed))"]],
    [[EDIT], [EDIT + " (unconfirmed: timed out)"]],
    [[EDIT, "press return"], [denied(EDIT)]],
    [["click 1 2", EDIT], [denied(EDIT)]],
    [
      [EDIT],
      [
        EDIT +
          ' (denied: always asks: credentials: securetextfield "Untitled" is a password field (not confirmed))',
      ],
    ],
    [
      ["click 1 2", EDIT],
      ["click 1 2 (ok)", denied(EDIT)],
    ],
    [
      ["press return", EDIT],
      ["press return (ok)", "wait 100 (ok)", denied(EDIT)],
    ],
  ];
  for (const line of [
    "release mouse",
    "release all",
    "1. Release mouse",
    "click 1 2",
    'type "bad',
    'type ""',
    'type "a" release mouse',
    'type "a\\nb"',
    'type "a\nb"',
    'type "a\rb"',
    'type "a\u2028b"',
  ])
    cases.push([[line], [denied(line)]]);
  for (const [lines, replies, mode] of cases) {
    const { calls } = await checkAfter(lines, replies, mode ? { mode } : {});
    expect(calls, JSON.stringify([lines, replies, mode])).toEqual([
      ["act", 0],
      ["observe", 350],
    ]);
  }
});

test("an MCP error or Stop still prevents the post-denial observation", async () => {
  for (const options of [{ stop: true }, { error: true }]) {
    const { calls } = await checkAfter([EDIT], [denied(EDIT)], options);
    expect(calls).toEqual([["act", 0]]);
  }
});

test("a short wait goes between typing and a key press, and nowhere else", () => {
  const wait = `wait ${KEY_PACE_MS}`;
  expect(wait).toBe("wait 100");
  expect(paceLines(['type "a"', "press cmd+a", ' TYPE "b"', "press return"])).toEqual([
    ...['type "a"', wait, "press cmd+a", wait, ' TYPE "b"', wait, "press return"],
  ]);
  expect(paceLines(["press cmd+l", 'type "a"'])).toEqual(["press cmd+l", wait, 'type "a"']);
  for (const lines of [
    [],
    ['type "a"', "wait 20", "press return", "sleep 1", 'type "b"'],
    ['open "Notes"', "click 1 2", 'type "press"', 'point 1 2 "type"', "press tab"],
    ['type "a"', 'type "b"'],
    ["press tab", "press tab"],
  ]) {
    expect(paceLines(lines)).toEqual(lines);
  }
});

test("command spelling preserves typed text and paces only adjacent type and press commands", () => {
  const payload = '1. write("point, press #2 // type 👋")';
  const key = "• hotkey(cmd+a)";
  const literal = '`type "type: click(1,2), cmd+n"`';
  for (const press of ["- press return", "2) key tab", "keypress(enter)"]) {
    expect(paceLines([payload, key, literal, press])).toEqual([
      payload,
      "wait 100",
      key,
      "wait 100",
      literal,
      "wait 100",
      press,
    ]);
  }
  expect(paceLines([payload, literal])).toEqual([payload, literal]);
});

const BATCH = ["click 10 20", 'type "mahoraga-ok"', "press cmd+a", 'type "verified"'];

test("Freefall gets the lines with the waits, and the agent the replies to its own lines", async () => {
  const sent: unknown[] = [];
  const answers = (lines: readonly string[]) => lines.map((line) => `${line} (ok)`);
  const harness = await load("drive", "drive", (tool, input) => {
    if (tool !== "act") return JSON.stringify({ seq: 2, mode: "drive" });
    sent.push(input.lines);
    return answers(input.lines as string[]);
  });
  const done = await harness.run("screen_do", { lines: BATCH });
  expect(sent).toEqual([
    ["click 10 20", 'type "mahoraga-ok"', "wait 100", "press cmd+a", "wait 100", 'type "verified"'],
  ]);
  expect(done.texts.slice(0, -1)).toEqual(answers(BATCH));
  expect(done.outcome).toBe("ran");

  const own = ['type "a"', "wait 100", "press return"];
  expect((await harness.run("screen_do", { lines: own })).texts.slice(0, -1)).toEqual(answers(own));
});

test("a stop on the automatic wait keeps the reason without a look or a retry", async () => {
  const lines = ['type "draft"', "press tab"];
  const replies = ['type "draft" (ok)', "wait 100 (error: mode_unavailable)"];
  const sent: unknown[] = [];
  const harness = await load("drive", "drive", (tool, input) => {
    if (tool !== "act") return JSON.stringify({ mode: "drive" });
    sent.push(input.lines);
    return replies;
  });
  const done = await harness.run("screen_do", { lines });
  expect(sent).toEqual([['type "draft"', "wait 100", "press tab"]]);
  expect(harness.steps).toEqual(["act"]);
  expect(done.texts).toEqual([...replies, FREEFALL_STOPPED_NOTE, NOT_LOOKED]);
  expect(done).toMatchObject({ outcome: "partly", pictures: 0, mark: "Acts in a live app" });
});

test("a fully simulated batch hides only its automatic wait and still reads as practice", async () => {
  for (const [lines, echoes] of [
    [
      ['type "draft"', "press tab", "wait 100"],
      ['type "draft"', "wait 100", "press tab", "wait 100"],
    ],
    [
      ['- write "draft"', "hotkey(tab)"],
      ['write "draft"', "wait 100", "hotkey tab"],
    ],
  ] as const) {
    for (const status of ["ok, simulated", "simulated"]) {
      const replies = echoes.map((line) => `${line} (${status})`);
      const harness = await load("drive", "dry-run", acting("dry-run", replies));
      const done = await harness.run("screen_do", { lines });
      expect(done.outcome).toBe("practised");
      expect(done.texts.slice(0, -1)).toEqual(replies.filter((_, index) => index !== 1));
      expect(done.pictures).toBe(1);
      expect(harness.steps).toEqual(["act", "observe"]);
    }
  }
});

for (const [problem, echoes] of [
  ["missing key", ['write "draft"', "wait 100"]],
  ["wrong key", ['write "draft"', "wait 100", "press tab"]],
  ["extra status", ['write "draft"', "wait 100", "hotkey tab (denied: no)"]],
  ["wrong wait", ['write "draft"', "wait 200", "hotkey tab"]],
] as const) {
  test(`mismatched simulated replies keep the automatic wait visible and the result unclear: ${problem}`, async () => {
    const lines = ['- write "draft"', "hotkey(tab)"];
    const replies = echoes.map((line) => `${line} (ok, simulated)`);
    const harness = await load("drive", "dry-run", acting("dry-run", replies));
    const done = await harness.run("screen_do", { lines });
    expect(done.texts.slice(0, replies.length)).toEqual(replies);
    expect(done.outcome).toBe("unclear");
    expect(done.words).toMatch(/^Screen step: /);
    expect(done.texts.at(-2)).toContain("unconfirmed");
    expect(done.texts.at(-1)).toBe(NOT_LOOKED);
    expect(harness.steps).toEqual(["act"]);
  });
}

test("a simulated automatic wait cannot hide a denied key", async () => {
  const replies = ['write "draft" (simulated)', "wait 100 (simulated)", "hotkey tab (denied: no)"];
  const harness = await load("drive", "dry-run", acting("dry-run", replies));
  const done = await harness.run("screen_do", { lines: ['- write "draft"', "hotkey(tab)"] });
  expect(done.texts).toEqual([...replies, NOT_LOOKED]);
  expect(done.outcome).toBe("stopped");
  expect(done.words).toMatch(/^Not done: /);
  expect(harness.steps).toEqual(["act"]);
});

test("an unexpected automatic wait reply cannot count as the next requested input", async () => {
  const lines = ["press tab", 'type "draft"'];
  for (const [reply, outcome] of [
    ["wait 100 (denied: not confirmed)", "partly"],
    ["wait 100 (error: lost acknowledgement)", "unclear"],
    ["wait 100 (ok, did nothing)", "unclear"],
    ["wait 100 (ok, simulated)", "unclear"],
    ["wait 100 (ok", "unclear"],
  ] as const) {
    const replies = ["press tab (ok)", reply];
    const harness = await load("drive", "drive", acting("drive", replies));
    const done = await harness.run("screen_do", { lines });
    expect(done.texts.slice(0, 2), reply).toEqual(replies);
    expect(done.outcome, reply).toBe(outcome);
    expect(done.texts.at(-1)).toBe(NOT_LOOKED);
    expect(harness.steps).toEqual(["act"]);
  }
});

test("a later acknowledgement cannot erase an uncertain wait", async () => {
  const replies = ['type "a" (ok)', "wait 100 (unconfirmed: timed out)", "press tab (ok)"];
  const harness = await load("drive", "drive", acting("drive", replies));
  const done = await harness.run("screen_do", { lines: ['type "a"', "press tab"] });
  expect(done.texts.slice(0, 3)).toEqual(replies);
  expect(done.outcome).toBe("unclear");
  expect(harness.steps).toEqual(["act"]);
});

test("a batch that ends early is not taken for whole because of the waits", async () => {
  const early = [
    "click 10 20 (ok)",
    'type "mahoraga-ok" (ok)',
    "wait 100 (ok)",
    "press cmd+a (ok)",
  ];
  const harness = await load("drive", "drive", acting("drive", early));
  const done = await harness.run("screen_do", { lines: BATCH });
  expect(done.texts.slice(0, -1)).toEqual(early.filter((line) => !line.startsWith("wait")));
  expect(done.outcome).toBe("partly");

  const stopped = ["click 10 20 (ok)", 'type "mahoraga-ok" (error: mode_unavailable)'];
  const halted = await load("drive", "drive", acting("drive", stopped));
  expect((await halted.run("screen_do", { lines: BATCH })).texts).toEqual([
    ...stopped,
    FREEFALL_STOPPED_NOTE,
    NOT_LOOKED,
  ]);
});

test("stopping the run ends that moment at once, without a look", async () => {
  const steps: string[] = [];
  const abort = new AbortController();
  const executeTool = (tool: string) => {
    steps.push(tool.slice(PREFIX.length));
    setTimeout(() => abort.abort(), 20);
    return Promise.resolve({
      result: { content: [{ type: "text", text: "click 1 2 (ok)" }] },
      isError: false,
    });
  };
  const startedAt = Date.now();
  await runLines({ lines: ["click 1 2"] }, abort.signal, { executeTool } as never, 5_000);
  expect(Date.now() - startedAt).toBeLessThan(2_000);
  expect(steps).toEqual(["act"]);
});

test("at the look level the inner step asks once, exactly as a direct call would", async () => {
  const harness = await load("look", "background", acting("background", CLICKED));
  expect((await harness.run("screen_do", CLICKS)).outcome).toBe("ran");
  expect(harness.asked).toEqual([
    '“open "Calculator"; click 10 20” needs the act level and you are at look. A yes covers screen steps up to the act level until your next message.',
  ]);
});

test("the question for a handed-over task says one yes covers the whole job", async () => {
  const harness = await load("look", "background", tasks(1, "completed", "background").freefall);
  await harness.run("screen_task", { text: "Export the chart" });
  expect(harness.asked).toEqual([
    "“Export the chart” needs the act level and you are at look. One yes covers this whole job, and screen steps up to the act level until your next message.",
  ]);
});

test("at the point level screen_do points without asking, and asks for a click", async () => {
  const point = 'point 10 20 "Here"';
  const pointing = await load("point", "drive", acting("drive", [`${point} (ok)`]));
  expect(await pointing.run("screen_do", { lines: [point] })).toMatchObject({
    words: `Pointed: ${point}`,
    outcome: "ran",
    mark: undefined,
  });
  expect(pointing.asked).toEqual([]);

  const clicking = await load("point", "drive", acting("drive", CLICKED));
  await clicking.run("screen_do", { lines: [point, ...CLICKS.lines] });
  expect(clicking.asked).toHaveLength(1);
  expect(clicking.asked[0]).toContain("needs the drive level and you are at point");
});

test("an inner step the person refuses comes back as not done, without a look", async () => {
  for (const [name, input] of [
    ["screen_do", CLICKS],
    ["screen_task", { text: "Export the chart" }],
  ] as const) {
    const calls: string[] = [];
    const harness = await load("look", "background", (tool) => {
      calls.push(tool);
      return '{"mode":"background"}';
    });
    harness.refuse();
    const done = await harness.run(name, input);
    expect(done.texts[0]).toContain("The user said no to this screen step.");
    expect(done.texts.slice(1)).toEqual([LOOK_YOURSELF]);
    expect(done).toMatchObject({ pictures: 0, outcome: "stopped", mark: undefined });
    expect(done.words).toMatch(/^Not done: /);
    expect(harness.asked).toHaveLength(1);
    expect(calls).toEqual([]);
  }
});

test("at the talk level both tools are blocked before anything runs", async () => {
  const harness = await load("talk", "drive", acting("drive", CLICKED));
  for (const name of ["screen_do", "screen_task"]) {
    const done = await harness.run(name, { ...CLICKS, text: "x" });
    expect(done.isError).toBe(true);
    expect(done.texts[0]).toContain("the current level is talk");
    expect(done.mark).toBeUndefined();
  }
  expect(harness.steps).toEqual([]);
  expect(harness.asked).toEqual([]);
});

function tasks(finishAfter: number, outcome: string, mode = "drive") {
  let checks = 0;
  const ids: unknown[] = [];
  const freefall: Freefall = (tool, input) => {
    if (tool === "run_task") return JSON.stringify(TASK);
    if (tool === "stop") return '{"stopped": true}';
    if (tool === "observe") return JSON.stringify({ mode });
    checks += 1;
    ids.push(input.id);
    const done = checks >= finishAfter;
    return JSON.stringify({
      ...TASK,
      state: done ? "done" : "active",
      notes: done ? ["Saved it"] : [],
      outcome: done ? outcome : null,
    });
  };
  return { freefall, ids };
}

test("screen_task waits for the outcome and returns it with its notes and a picture", async () => {
  const { freefall, ids } = tasks(3, "completed");
  const harness = await load("drive", "drive", freefall);
  const done = await harness.run("screen_task", { text: "Export the chart" });
  expect(JSON.parse(done.texts[0] ?? "")).toMatchObject({
    outcome: "completed",
    notes: ["Saved it"],
  });
  expect(done).toMatchObject({
    pictures: 1,
    words: "Ran a screen task: Export the chart",
    outcome: "ran",
    mark: "Acts in a live app",
  });
  expect(ids).toEqual([7, 7, 7]);
  expect(harness.steps).toEqual([
    "run_task",
    "task_status",
    "task_status",
    "task_status",
    "observe",
  ]);
});

test("a task that needs an answer or was only practised does not read as done", async () => {
  const asks = await load("drive", "drive", tasks(1, "needs_input").freefall);
  expect((await asks.run("screen_task", { text: "Send it" })).words).toBe(
    "Screen task not finished: Send it",
  );
  const practice = await load("drive", "dry-run", tasks(1, "completed", "dry-run").freefall);
  expect((await practice.run("screen_task", { text: "Send it" })).words).toBe(
    "Only practised: Send it",
  );
});

for (const seconds of [1, 1.001]) {
  test(`a task past its ${seconds} s limit is stopped once and says so`, async () => {
    const harness = await load("drive", "drive", tasks(Infinity, "completed").freefall);
    const done = await harness.run("screen_task", { text: "Wait", seconds });
    expect(done.texts[0]).toBe(
      `The task did not finish within ${seconds} s. Freefall was told to stop it.`,
    );
    expect(done).toMatchObject({
      pictures: 1,
      outcome: "partly",
      words: "Screen task not finished: Wait",
    });
    expect(harness.steps.join(" ")).toMatch(/^run_task (task_status )+stop observe$/);
  });
}

test("a task can finish normally before a fractional deadline", async () => {
  const harness = await load("drive", "drive", tasks(1, "completed").freefall);
  const done = await harness.run("screen_task", { text: "Check the draft", seconds: 12.3456 });
  expect(done).toMatchObject({ pictures: 1, outcome: "ran" });
  expect(harness.steps).toEqual(["run_task", "task_status", "observe"]);
});

test("cancelling the run ends the wait at once and stops the task", async () => {
  let stopSignal: AbortSignal | undefined;
  const { freefall } = tasks(Infinity, "completed");
  const harness = await load("drive", "drive", (tool, input, signal) => {
    if (tool === "stop") stopSignal = signal;
    if (tool === "task_status") {
      setTimeout(() => harness.abort.abort(), 20);
      return new Promise<string>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")));
      }).catch(() => "aborted");
    }
    return freefall(tool, input, signal);
  });
  const startedAt = Date.now();
  const done = await harness.run("screen_task", { text: "Wait" });
  expect(Date.now() - startedAt).toBeLessThan(1_500);
  expect(done.texts[0]).toContain("This run was stopped before the task finished.");
  expect(done).toMatchObject({ pictures: 0, outcome: "partly" });
  expect(harness.steps).toEqual(["run_task", "task_status", "stop"]);
  expect(stopSignal?.aborted).toBe(false);
});

test("a task whose status cannot be read is stopped, not waited for", async () => {
  const { freefall } = tasks(1, "completed");
  const harness = await load("drive", "drive", (tool, input, signal) =>
    tool === "task_status" ? new Error("unknown task") : freefall(tool, input, signal),
  );
  const done = await harness.run("screen_task", { text: "Wait" });
  expect(done.texts[0]).toContain("The task could not be followed: unknown task.");
  expect(done.outcome).toBe("partly");
  expect(harness.steps).toEqual(["run_task", "task_status", "stop", "observe"]);
});

test("a five-minute wait stays inside pi's limit of 256 recorded inner steps", () => {
  expect(pollEvery(60)).toBe(POLL_MS);
  expect((300 * 1_000) / pollEvery(300)).toBeLessThanOrEqual(200);
});

const ALTERNATING = [
  'type "a"',
  "press tab",
  'type "b"',
  "press tab",
  'type "c"',
  "press tab",
  'type "d"',
];

test("screen_do refuses over 12 lines after pacing without acting, looking or splitting", async () => {
  for (const lines of [ALTERNATING, Array.from({ length: 13 }, () => "click 1 2")]) {
    const harness = await load("drive", "drive", acting("drive", []));
    const result = await harness.run("screen_do", { lines });
    expect(harness.steps).toEqual([]);
    expect(result.texts[0]).toMatch(/13 lines.*at most 12.*none ran.*shorter/i);
    expect(result).toMatchObject({ pictures: 0, outcome: "stopped", mark: undefined });
    expect(result.words).toMatch(/^Not done: /);
  }
});

test("exactly 12 paced lines run once with one look and no duplicate inputs", async () => {
  const lines = ["click 1 2", ...ALTERNATING.slice(0, 6)];
  const sent: unknown[] = [];
  const harness = await load("drive", "drive", (tool, input) => {
    if (tool !== "act") return JSON.stringify({ mode: "drive" });
    sent.push(input.lines);
    return (input.lines as string[]).map((line) => line + " (ok)");
  });
  const done = await harness.run("screen_do", { lines });
  expect(paceLines(lines)).toHaveLength(12);
  expect(sent).toEqual([paceLines(lines)]);
  expect(harness.steps).toEqual(["act", "observe"]);
  expect(done.texts.slice(0, -1)).toEqual(lines.map((line) => line + " (ok)"));
  expect(done.outcome).toBe("ran");
});
