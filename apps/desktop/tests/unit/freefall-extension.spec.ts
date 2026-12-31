import { expect, test } from "@playwright/test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { wasHeldBack } from "../../contracts/held-step";
import type { PermissionLevel } from "../../contracts/mahoraga";
import { undoMarkOf } from "../../contracts/undo-mark";
import type { FreefallState } from "../../electron/freefall/companion";
import { createFreefallExtension, missedAnswerRefusal } from "../../electron/freefall/extension";

const READY: FreefallState = {
  status: "ready",
  mcp: { command: "/ff/python3", args: ["-m", "freefall", "mcp"] },
  port: 8765,
};
/** It was ready until its last answer did not come. */
const MISSED: FreefallState = { status: "starting", missedOn: 8765 };

type Called = NonNullable<Parameters<typeof missedAnswerRefusal>[1]>;

async function load(initial: FreefallState) {
  let state = initial;
  const listeners = new Set<(state: FreefallState) => void>();
  const handlers = new Map<string, (event?: unknown, ctx?: unknown) => unknown>();
  const notices: string[] = [];
  const servers = new Map<string, { readonly description?: string }>();
  const now = {
    level: "drive" as PermissionLevel,
    runsTasks: true as boolean | Promise<boolean>,
    lookups: 0,
    /** Stands for the Freefall that is connected. */
    identity: {} as object | undefined,
    /** Whether that one is there when a call waits for its answer, or a Stop is checked. */
    there: true as boolean | Promise<boolean>,
    checks: 0,
    checkFails: false,
    waits: [] as { identity: object; ms: number; end: AbortSignal | undefined }[],
  };
  // Pi's registry: what each tool's exposure is, what its server says about itself, and which tools
  // the model is told about.
  const tools = new Map<string, { exposure: string; description?: string | undefined }>([
    ["bash", { exposure: "direct" }],
  ]);
  let active = ["bash"];
  const pi = {
    getAllTools: (): Called[] =>
      [...tools].map(([name, { exposure, description }]) => ({
        name,
        exposure,
        ...(name.startsWith("mcp__freefall__")
          ? { namespace: { name: "mcp__freefall", ...(description ? { description } : {}) } }
          : {}),
      })),
    getActiveTools: () => [...active],
    setActiveTools: (names: string[]) => {
      active = names;
    },
    on: (event: string, handler: (event?: unknown, ctx?: unknown) => unknown) => {
      handlers.set(event, handler);
      return () => undefined;
    },
    registerMcpServer: (name: string, config: { description?: string }) =>
      servers.set(name, config),
    unregisterMcpServer: (name: string) => servers.delete(name),
  } as unknown as ExtensionAPI;
  await createFreefallExtension(
    {
      state: () => state,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      runsTasks: () => {
        now.lookups += 1;
        return Promise.resolve(now.runsTasks);
      },
      readyIdentity: () => now.identity,
      isStillThere: async (identity, ms, end) => {
        now.waits.push({ identity, ms, end });
        return identity === now.identity && (await now.there);
      },
      check: () => {
        now.checks += 1;
        return now.checkFails ? Promise.reject(new Error("check failed")) : Promise.resolve();
      },
    },
    () => now.level,
  )(pi);
  const result = (tool: string, text: string, isError = false) =>
    handlers.get("tool_result")?.(
      {
        toolCallId: tool === "bash" ? tool : `mcp__freefall__freefall_${tool}`,
        toolName: tool === "bash" ? tool : `mcp__freefall__freefall_${tool}`,
        content: [{ type: "text", text }],
        isError,
      },
      { hasUI: true, ui: { notify: (message: string) => notices.push(message) } },
    ) as Promise<{ content: { text: string }[]; isError: boolean } | undefined> | undefined;
  return {
    now,
    /** Registers tools as Pi does, which tells the model about them. */
    connect: (names: readonly string[], exposure = "direct") => {
      const { description } = servers.get("freefall") ?? {};
      for (const name of names) tools.set(name, { exposure, description });
      active = [...new Set([...active, ...names])];
    },
    /** The same for a server of that name in the person's own mcp.json, which wins. */
    connectOwn: (names: readonly string[], description?: string) => {
      for (const name of names) tools.set(name, { exposure: "direct", description });
      active = [...new Set([...active, ...names])];
    },
    /** As Mahoraga offers the hand-over: Freefall's own tools stay declared to Pi. */
    delegate: (on: boolean) => {
      tools.set("screen_work", { exposure: on ? "model-only" : "hidden" });
      tools.set("screen_task", { exposure: on ? "hidden" : "direct" });
      const names = on ? ["screen_work"] : ["screen_task"];
      active = [...new Set([...active, ...names])];
    },
    drop: (...names: string[]) => {
      active = active.filter((name) => !names.includes(name));
    },
    offered: () => active,
    /** What the last check before a step says, from what Pi knows of the tool. */
    refusal: (toolName: string) =>
      missedAnswerRefusal(
        { state: () => state },
        pi.getAllTools().find(({ name }) => name === toolName),
      ),
    message: () => handlers.get("before_agent_start")?.(),
    step: () => handlers.get("turn_end")?.(),
    moveInTree: () => handlers.get("session_tree")?.(),
    servers,
    listeners,
    set: (next: FreefallState) => {
      state = next;
      for (const listener of listeners) listener(next);
    },
    startSession: () => handlers.get("session_start")?.(),
    endSession: () => handlers.get("session_shutdown")?.(),
    call: (toolName: string, parentToolCallId?: string, signal?: AbortSignal) =>
      handlers.get("tool_call")?.(
        {
          toolCallId: toolName,
          toolName,
          input: {},
          ...(parentToolCallId === undefined ? {} : { parentToolCallId }),
        },
        { signal },
      ) as Promise<{ block: boolean; reason: string } | undefined>,
    /** The model's reply, before any of its calls. */
    replies: (calls: number) =>
      handlers.get("message_end")?.({
        message: { role: "assistant", content: Array(calls).fill({ type: "toolCall" }) },
      }),
    notices,
    finish: (tool: string, text: string, isError = false) => {
      result(tool, text, isError)?.catch(() => undefined);
    },
    result,
  };
}

test("a session that starts with Freefall ready has its server, declared to the model", async () => {
  const session = await load(READY);
  expect([...session.servers]).toEqual([
    [
      "freefall",
      expect.objectContaining({
        command: "/ff/python3",
        args: ["-m", "freefall", "mcp"],
        env: { FREEFALL_PORT: "8765" },
        exposure: "direct",
        toolExposure: { freefall_point: "hidden" },
      }),
    ],
  ]);
});

test("an open session gains and loses the server as Freefall comes and goes", async () => {
  const session = await load({ status: "starting" });
  session.startSession();
  expect(session.servers.size).toBe(0);
  session.set(READY);
  expect(session.servers.has("freefall")).toBe(true);
  session.set({ status: "stopped" });
  expect(session.servers.size).toBe(0);
});

test("an open session follows Freefall to another port", async () => {
  const session = await load(READY);
  session.startSession();
  session.set({ ...READY, port: 8766 });
  expect(session.servers.get("freefall")).toMatchObject({ env: { FREEFALL_PORT: "8766" } });
  session.set({ status: "failed", message: "Freefall is open but not connected." });
  expect(session.servers.size).toBe(0);
  session.set({ ...READY, port: 8767 });
  expect(session.servers.get("freefall")).toMatchObject({ env: { FREEFALL_PORT: "8767" } });
});

test("one missed answer leaves an open session its server, and gives a new one none", async () => {
  const session = await load(READY);
  session.startSession();
  session.connect(SCREEN);
  const server = session.servers.get("freefall");
  session.set(MISSED);
  expect(session.servers.get("freefall")).toBe(server);
  session.set(READY);
  expect(session.servers.get("freefall")).toBe(server);
  session.set(MISSED);
  session.set({ status: "starting" });
  expect(session.servers.size).toBe(0);

  const fresh = await load(MISSED);
  fresh.startSession();
  expect(fresh.servers.size).toBe(0);
  fresh.set(READY);
  expect(fresh.servers.has("freefall")).toBe(true);
});

test("a look or a Stop that may still wait beside another call takes the connection with it", async () => {
  // Whether the connection stays when an answer goes missing now.
  const stays = async (
    calls: number,
    then: (session: Awaited<ReturnType<typeof load>>) => Promise<unknown>,
  ) => {
    const session = await connected();
    session.startSession();
    session.connect(["decide", "task_status", "tasks", "stop"].map(screen));
    session.replies(calls);
    await then(session);
    session.set(MISSED);
    return session.servers.size === 1;
  };
  const look = screen("observe");
  for (const tool of ["observe", "decide", "task_status", "tasks", "stop"])
    expect(await stays(2, ({ call }) => call(screen(tool)))).toBe(false);
  // Alone in its reply, or inside another step, it runs as soon as it is let through.
  expect(await stays(1, ({ call }) => call(look))).toBe(true);
  expect(await stays(2, ({ call }) => call(look, "screen_do"))).toBe(true);
  expect(await stays(2, ({ call }) => call(screen("task_status"), "screen_task"))).toBe(true);
  const done = await stays(2, async ({ call, finish }) => {
    await call(look);
    finish("observe", "{}");
  });
  expect(done).toBe(true);
  // One that never came back belongs to the reply before.
  const earlier = await stays(2, async ({ call, replies }) => {
    await call(look);
    replies(2);
  });
  expect(earlier).toBe(true);
});

test("a server for another port does not stay when an answer is missed", async () => {
  const session = await load(READY);
  // Freefall moved after this loaded, and missed an answer there before the session began.
  session.set({ status: "starting", missedOn: 8766 });
  session.startSession();
  expect(session.servers.size).toBe(0);
});

test("tools that were still connecting when an answer is missed go, as no step can run there", async () => {
  const session = await load(READY);
  session.startSession();
  session.set(MISSED);
  expect(session.servers.size).toBe(0);
});

test("a missed answer takes new input away at once, and the next good one gives it back", async () => {
  const session = await connected();
  session.startSession();
  session.connect([screen("stop"), screen("set_mode")]);
  await session.message();
  session.set(MISSED);
  expect(session.offered()).toEqual(["bash", screen("observe"), "screen_do", screen("stop")]);
  // Nothing that is decided meanwhile brings it back early.
  session.now.level = "talk";
  await session.step();
  expect(session.offered()).toEqual(["bash"]);
  session.now.level = "drive";
  await session.step();
  await session.message();
  expect(session.offered()).not.toContain(screen("act"));
  expect(session.offered()).not.toContain(screen("set_mode"));
  session.set(READY);
  expect(session.offered()).toEqual(expect.arrayContaining([...LOOK_AND_ACT, screen("set_mode")]));
  await session.step();
  expect(session.offered()).toEqual(expect.arrayContaining(SCREEN));
});

test("what was left out before stays out after a missed answer", async () => {
  const session = await connected();
  session.startSession();
  await session.message();
  session.drop(screen("act"));
  session.set(MISSED);
  session.set(READY);
  await session.message();
  expect(session.offered()).not.toContain(screen("act"));
});

test("while an answer is missing no input goes out and no picture is taken, whoever asked before", async () => {
  const session = await load(READY);
  session.startSession();
  const held = (tool: string) => session.call(`mcp__freefall__freefall_${tool}`);
  const input = ["act", "point", "run_task", "set_mode", "something_new"];
  const looks = ["observe", "decide"];
  session.connect([...input, ...looks].map(screen));
  for (const tool of [...input, ...looks]) expect(await held(tool)).toBeUndefined();
  session.set(MISSED);
  for (const tool of [...input, ...looks]) {
    const none = looks.includes(tool) ? "No picture was taken." : "No input was sent.";
    const answer = await held(tool);
    expect(answer).toEqual({ block: true, reason: expect.stringContaining(none) });
    expect(session.refusal(screen(tool))).toBe(answer?.reason);
    // So the thread and the log say that it did not run, and nothing is marked as done.
    const step = {
      toolName: `mcp__freefall__freefall_${tool}`,
      input: { lines: ["click 10 10"] },
      output: { content: [{ type: "text", text: answer?.reason }] },
      status: "error",
    } as const;
    expect(wasHeldBack(step.output)).toBe(true);
    expect(undoMarkOf(step)).toBeUndefined();
  }
  expect(await session.call("bash")).toBeUndefined();
  session.set(READY);
  for (const tool of [...input, ...looks]) expect(await held(tool)).toBeUndefined();
});

/** The tools that are about what runs already. */
const ABOUT_RUNNING = ["task_status", "tasks", "stop"];
const MAY_RUN = expect.stringContaining("A task it was doing may still be running.");

test("what is asked about running work waits for the Freefall that has it, a Stop not too long", async () => {
  const session = await load(READY);
  session.startSession();
  session.connect(ABOUT_RUNNING.map(screen));
  session.set(MISSED);
  const { signal } = new AbortController();
  for (const tool of ABOUT_RUNNING) {
    for (const there of [true, false]) {
      let answered = false;
      let answer = (_: boolean) => {};
      session.now.there = new Promise((done) => (answer = done));
      const call = session.call(screen(tool), undefined, signal).finally(() => (answered = true));
      await new Promise((done) => setImmediate(done));
      expect(answered).toBe(false);
      answer(there);
      expect(await call).toEqual(there ? undefined : { block: true, reason: MAY_RUN });
      const wait = session.now.waits.at(-1);
      expect(wait?.identity).toBe(session.now.identity);
      // The run is over when the person presses Stop, and Mahoraga's own Stop comes after that.
      expect(wait?.end).toBe(tool === "stop" ? undefined : signal);
      // `screen_task` waits five seconds for its Stop, and then would say nothing about the task.
      expect((wait?.ms ?? 0) < 5_000).toBe(tool === "stop");
    }
  }
});

test("a task belongs to the Freefall it was started on, also when another one is ready", async () => {
  const session = await load(READY);
  session.startSession();
  session.connect(["run_task", ...ABOUT_RUNNING].map(screen));
  const about = (tool: string, parent?: string) => session.call(screen(tool), parent);
  await about("run_task", "job");
  expect(await about("task_status", "job")).toBeUndefined();
  session.now.identity = {};
  for (const tool of ["task_status", "stop"])
    expect(await about(tool, "job")).toEqual({ block: true, reason: MAY_RUN });
  // The next task is the new one's, and so is what the agent asks for itself.
  await about("run_task", "next job");
  await about("run_task", "job");
  for (const parent of ["next job", "job", undefined])
    expect(await about("stop", parent)).toBeUndefined();
});

test("a Stop is only said to have arrived when Freefall still answers after it", async () => {
  const session = await load(READY);
  session.startSession();
  session.connect([screen("stop")]);
  const stop = async (after: Partial<typeof session.now> = {}) => {
    Object.assign(session.now, { there: true, checkFails: false });
    expect(await session.call(screen("stop"))).toBeUndefined();
    const { checks } = session.now;
    Object.assign(session.now, after);
    const result = await session.result("stop", '{"stopped":true}');
    expect(session.now.checks).toBe(checks + 1);
    return result;
  };
  const unknown = { content: [{ type: "text", text: MAY_RUN }], isError: true };
  expect(await stop()).toBeUndefined();
  expect(await stop({ there: false })).toEqual(unknown);
  expect(await stop({ identity: {} })).toEqual(unknown);
  expect(await stop({ checkFails: true })).toEqual(unknown);
  // One that failed says so itself.
  await session.call(screen("stop"));
  expect(await session.result("stop", "MCP connection closed", true)).toBeUndefined();
});

test("what is asked about running work goes to nobody once its Freefall is gone", async () => {
  for (const tool of ABOUT_RUNNING) {
    const session = await connected();
    session.startSession();
    session.connect(ABOUT_RUNNING.map(screen));
    // It left while the call waited for another one, and its tools are still there.
    session.now.identity = undefined;
    expect(await session.call(screen(tool))).toEqual({ block: true, reason: MAY_RUN });
    expect(await session.call(screen(tool), "job")).toEqual({ block: true, reason: MAY_RUN });
    expect(session.now).toMatchObject({ waits: [], checks: 0 });
    expect(await session.call("bash")).toBeUndefined();
  }
});

for (const [name, description] of [
  ["without a description", undefined],
  ["with its own description", "My Freefall"],
] as const) {
  test(`a person's own server of that name, ${name}, does not depend on Mahoraga's Freefall`, async () => {
    const session = await load({ status: "stopped" });
    session.startSession();
    session.now.identity = undefined;
    const own = [...SCREEN, ...["decide", "point", "set_mode", ...ABOUT_RUNNING].map(screen)];
    session.connectOwn(own, description);
    await session.message();
    const asNow = async () => {
      expect(session.offered()).toEqual(["bash", ...own]);
      for (const tool of own) expect(session.refusal(tool)).toBeUndefined();
      for (const tool of own) expect(await session.call(tool, "job")).toBeUndefined();
      session.replies(2);
      for (const tool of own) expect(await session.call(tool)).toBeUndefined();
      expect(await session.result("stop", '{"stopped":true}')).toBeUndefined();
      expect(session.now).toMatchObject({ waits: [], checks: 0 });
      await session.step();
      expect(session.offered()).toEqual(["bash", ...own]);
    };
    await asNow();
    // Mahoraga's own Freefall comes, misses answers, comes back and goes.
    for (const state of [READY, MISSED, READY, MISSED, { status: "starting" }, READY] as const) {
      session.now.identity = state.status === "ready" ? {} : session.now.identity;
      session.now.runsTasks = state !== MISSED;
      session.now.there = false;
      session.set(state);
      await asNow();
    }
    session.now.identity = undefined;
    session.set({ status: "stopped" });
    await asNow();
  });
}

test("Freefall becoming ready between load and session start is not missed", async () => {
  const session = await load({ status: "starting" });
  session.set(READY);
  session.startSession();
  expect(session.servers.has("freefall")).toBe(true);
});

test("only a live session listens", async () => {
  const session = await load(READY);
  expect(session.listeners.size).toBe(0);
  session.startSession();
  expect(session.listeners.size).toBe(1);
  session.endSession();
  expect(session.listeners.size).toBe(0);
});

test("the first screen step that can only practise says so, once", async () => {
  const session = await load(READY);
  session.finish("observe", JSON.stringify({ mode: "dry-run" }));
  expect(session.notices).toEqual([]);
  session.finish("act", "click 1 2 (ok)");
  session.finish("act", "click 1 2 (ok)");
  expect(session.notices).toEqual([expect.stringContaining("practice mode")]);
});

test("a mode Freefall refuses says so too", async () => {
  const session = await load(READY);
  session.finish("set_mode", "drive requires explicit app consent", true);
  expect(session.notices).toEqual([]);
  session.finish("set_mode", "mode unavailable on this client", true);
  expect(session.notices).toHaveLength(1);
});

test("a step in a mode that points or acts, and other tools, say nothing", async () => {
  const session = await load(READY);
  session.finish("observe", JSON.stringify({ mode: "dry-run" }));
  session.finish("set_mode", JSON.stringify({ mode: "guide" }));
  session.finish("act", "point 1 2 (ok)");
  session.finish("bash", "mode unavailable on this client", true);
  expect(session.notices).toEqual([]);
});

test("one refused mode says nothing while Freefall can act in another", async () => {
  const session = await load(READY);
  session.finish("observe", JSON.stringify({ mode: "background" }));
  session.finish("set_mode", "mode unavailable on this client", true);
  expect(session.notices).toEqual([]);
});

const screen = (tool: string) => `mcp__freefall__freefall_${tool}`;
const LOOK_AND_ACT = [screen("observe"), screen("act"), "screen_do"];
const WHOLE_TASKS = [screen("run_task"), "screen_task"];
const SCREEN = [...LOOK_AND_ACT, ...WHOLE_TASKS];

async function connected() {
  const session = await load(READY);
  session.connect(SCREEN);
  return session;
}

test("at Talk no screen tool is offered, and the level's next change brings them back", async () => {
  const session = await connected();
  await session.message();
  expect(session.offered()).toEqual(["bash", ...SCREEN]);
  session.now.level = "talk";
  await session.step();
  expect(session.offered()).toEqual(["bash"]);
  session.now.level = "look";
  await session.step();
  expect(session.offered()).toEqual(["bash", ...SCREEN]);
  session.now.level = "talk";
  await session.message();
  expect(session.offered()).toEqual(["bash"]);
});

test("whole tasks are offered only while Freefall has a model for them", async () => {
  const session = await connected();
  session.now.runsTasks = false;
  await session.message();
  expect(session.offered()).toEqual(["bash", ...LOOK_AND_ACT]);
  await session.step();
  expect(session.offered()).toEqual(["bash", ...LOOK_AND_ACT]);
  session.now.runsTasks = true;
  await session.step();
  expect(session.offered()).toEqual(["bash", ...SCREEN]);
});

test("a thread without screen tools does not look up what Freefall can do", async () => {
  const session = await load({ status: "stopped" });
  await session.message();
  await session.step();
  expect(session.now.lookups).toBe(0);
  // Left out after the thread began, so by someone else: that stays when the tools come.
  session.connect(SCREEN);
  session.drop(screen("observe"));
  await session.message();
  expect(session.now.lookups).toBe(1);
  expect(session.offered()).not.toContain(screen("observe"));
});

/** Ends in under a second even though Freefall never answers. */
const withoutWaiting = async (work: unknown) => {
  const late = new Promise((done) => setTimeout(() => done("waited"), 500));
  expect(await Promise.race([Promise.resolve(work).then(() => "went on"), late])).toBe("went on");
};
const never = () => new Promise<boolean>(() => undefined);

test("another model at the screen never waits for what Freefall can do alone", async () => {
  const session = await connected();
  session.delegate(true);
  session.now.runsTasks = never();
  await withoutWaiting(session.message());
  await withoutWaiting(session.step());
  expect(session.now.lookups).toBe(0);
  expect(session.offered()).toContain("screen_work");
  expect(session.offered()).not.toContain(screen("run_task"));

  // Back to one model: the very next request goes by a fresh answer.
  session.delegate(false);
  session.now.runsTasks = false;
  await session.step();
  expect(session.now.lookups).toBe(1);
  for (const name of WHOLE_TASKS) expect(session.offered()).not.toContain(name);
  session.now.runsTasks = true;
  await session.step();
  expect(session.offered()).toEqual(expect.arrayContaining(SCREEN));
});

test("a thread with another model at the screen, reopened, gets whole tasks back later", async () => {
  const session = await connected();
  session.delegate(true);
  await session.message();
  session.moveInTree();
  await session.message();
  expect(session.now.lookups).toBe(0);
  session.delegate(false);
  await session.message();
  expect(session.offered()).toEqual(expect.arrayContaining(SCREEN));
});

test("without a whole-task tool, or at Talk, Freefall is not asked", async () => {
  const session = await load(READY);
  session.now.runsTasks = never();
  session.connect(LOOK_AND_ACT);
  await withoutWaiting(session.message());
  expect(session.offered()).toEqual(["bash", ...LOOK_AND_ACT]);
  session.connect(WHOLE_TASKS);
  session.now.level = "talk";
  await withoutWaiting(session.step());
  expect(session.offered()).toEqual(["bash"]);
  expect(session.now.lookups).toBe(0);
});

test("what changes while Freefall is asked counts, not what was true before", async () => {
  for (const change of ["talk", "delegate"] as const) {
    const session = await connected();
    let answer = (_runs: boolean) => {};
    session.now.runsTasks = new Promise((done) => (answer = done));
    const message = session.message();
    if (change === "talk") session.now.level = "talk";
    else session.delegate(true);
    answer(true);
    await message;
    expect(session.now.lookups).toBe(1);
    const offered = session.offered();
    if (change === "talk") expect(offered).toEqual(["bash"]);
    else expect(offered).not.toContain(screen("run_task"));
  }
});

test("a thread without Freefall's tools is not offered whole tasks while an answer is missing", async () => {
  const session = await load(MISSED);
  session.startSession();
  session.connect(["screen_task"]);
  session.now.runsTasks = false;
  await session.message();
  expect(session.offered()).toEqual(["bash"]);
});

test("a tool that comes while Freefall is asked is not lost", async () => {
  const session = await connected();
  session.now.runsTasks = false;
  const message = session.message();
  session.connect(["late"]);
  await message;
  expect(session.offered()).toEqual(["bash", ...LOOK_AND_ACT, "late"]);
});

test("a thread reopened after Talk gets its screen tools back", async () => {
  const session = await connected();
  // Pi restores what the thread last offered.
  session.drop(...SCREEN);
  session.now.level = "talk";
  await session.message();
  session.now.level = "look";
  await session.message();
  expect(session.offered()).toEqual(["bash", ...SCREEN]);
  session.drop(...SCREEN);
  session.moveInTree();
  await session.message();
  expect(session.offered()).toEqual(["bash", ...SCREEN]);
});

test("what another extension or the person's own settings left out stays out", async () => {
  const session = await connected();
  session.connect([screen("decide")], "codemode");
  session.drop(screen("decide"));
  await session.message();
  session.drop(screen("observe"));
  await session.message();
  expect(session.offered()).not.toContain(screen("observe"));
  expect(session.offered()).not.toContain(screen("decide"));
});

test("practice mode sends people to Mahoraga's setup, never to Freefall", async () => {
  const session = await load(READY);
  session.finish("observe", JSON.stringify({ mode: "dry-run" }));
  session.finish("act", "click 1 2 (ok)");
  expect(session.notices[0]).toContain("Settings > General > Open setup");
  expect(session.notices[0]).toContain("Turn on Drive");
  expect(session.notices[0]).not.toContain("in Freefall");
});
