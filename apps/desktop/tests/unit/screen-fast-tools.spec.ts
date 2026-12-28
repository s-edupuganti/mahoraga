import { expect, test } from "@playwright/test";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { PermissionLevel } from "../../contracts/mahoraga";
import { screenOutcomeOf } from "../../contracts/screen-outcome";
import { screenRefusalWords, screenRowWords } from "../../contracts/screen-words";
import { undoMarkOf } from "../../contracts/undo-mark";
import { createMahoragaExtension } from "../../electron/mahoraga/extension";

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

test("an act call Freefall refuses is shown as failed, with a look", async () => {
  const reason = "drive requires explicit app consent";
  const error = new Error(`Error executing tool freefall_act: ${reason}`);
  const harness = await load("drive", "drive", acting("drive", error));
  expect(await harness.run("screen_do", CLICKS)).toMatchObject({
    texts: [error.message, expect.any(String)],
    pictures: 1,
    outcome: "failed",
    words: 'Do on screen: open "Calculator"; click 10 20',
    refusal: `Freefall said: ${reason}`,
  });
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

test("an inner step the person refuses comes back as not done, still with a look", async () => {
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
    expect(done).toMatchObject({ pictures: 1, outcome: "stopped", mark: undefined });
    expect(done.words).toMatch(/^Not done: /);
    expect(harness.asked).toHaveLength(1);
    expect(calls).toEqual(["observe"]);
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

test("a task past its time limit is stopped and says so", async () => {
  const harness = await load("drive", "drive", tasks(Infinity, "completed").freefall);
  const done = await harness.run("screen_task", { text: "Wait", seconds: 1 });
  expect(done.texts[0]).toBe("The task did not finish within 1 s. Freefall was told to stop it.");
  expect(done).toMatchObject({ pictures: 1, outcome: "partly" });
  expect(harness.steps.slice(-2)).toEqual(["stop", "observe"]);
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

test("a five-minute wait stays inside pi's limit of 256 recorded inner steps", async () => {
  const { POLL_MS, pollEvery } = await import("../../electron/mahoraga/screen-fast-tools");
  expect(pollEvery(60)).toBe(POLL_MS);
  expect((300 * 1_000) / pollEvery(300)).toBeLessThanOrEqual(200);
});
