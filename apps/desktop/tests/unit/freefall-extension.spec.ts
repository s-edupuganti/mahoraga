import { AsyncLocalStorage } from "node:async_hooks";
import { mock } from "node:test";
import { expect, test } from "@playwright/test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { PermissionLevel } from "../../contracts/mahoraga";
import type { FreefallState } from "../../electron/freefall/companion";
import { createFreefallExtension } from "../../electron/freefall/extension";
import { StartReports } from "../../electron/freefall/start-reports";

const READY: FreefallState = {
  status: "ready",
  mcp: { command: "/ff/python3", args: ["-m", "freefall", "mcp"] },
  port: 8765,
};

async function load(initial: FreefallState) {
  let state = initial;
  const listeners = new Set<(state: FreefallState) => void>();
  const handlers = new Map<string, (event?: unknown, ctx?: unknown) => unknown>();
  const notices: string[] = [];
  const servers = new Map<string, unknown>();
  const starts: ReturnType<typeof AsyncLocalStorage.snapshot>[] = [];
  const ctx = {
    hasUI: true,
    ui: { notify: (message: string) => notices.push(message) },
    isIdle: () => true,
    sessionManager: { getSessionId: () => "chat" },
  };
  const reports = new StartReports();
  const now = {
    level: "drive" as PermissionLevel,
    runsTasks: true as boolean | Promise<boolean>,
    lookups: 0,
  };
  // Pi's registry: what each tool's exposure is, and which tools the model is told about.
  const tools = new Map<string, string>([["bash", "direct"]]);
  let active = ["bash"];
  const pi = {
    getAllTools: () => [...tools].map(([name, exposure]) => ({ name, exposure })),
    getActiveTools: () => [...active],
    setActiveTools: (names: string[]) => {
      active = names;
    },
    on: (event: string, handler: (event?: unknown, ctx?: unknown) => unknown) => {
      handlers.set(event, handler);
      return () => undefined;
    },
    registerMcpServer: (name: string, config: unknown) => {
      servers.set(name, config);
      starts.push(AsyncLocalStorage.snapshot());
    },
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
    },
    () => now.level,
    reports,
  )(pi);
  return {
    now,
    /** Registers tools as Pi does, which tells the model about them. */
    connect: (names: readonly string[], exposure = "direct") => {
      for (const name of names) tools.set(name, exposure);
      active = [...new Set([...active, ...names])];
    },
    /** As Mahoraga offers the hand-over: Freefall's own tools stay declared to Pi. */
    delegate: (on: boolean) => {
      tools.set("screen_work", on ? "model-only" : "hidden");
      if (on) tools.set("screen_task", "hidden");
      else tools.set("screen_task", "direct");
      const names = on ? ["screen_work"] : ["screen_task"];
      active = [...new Set([...active, ...names])];
    },
    drop: (...names: string[]) => {
      active = active.filter((name) => !names.includes(name));
    },
    offered: () => active,
    message: () => handlers.get("before_agent_start")?.(),
    step: () => handlers.get("turn_end")?.(),
    moveInTree: () => handlers.get("session_tree")?.(),
    close: (reason: "quit" | "reload") => handlers.get("session_shutdown")?.({ reason }),
    /** Whether Pi's report about the screen tools is not for the person. */
    hidesReport: () => reports.takes("chat", REPORT),
    starts,
    /** Pi tells so once a start has ended, well or not. By default the newest one. */
    startEnds: async (start = starts.at(-1)) => {
      await turn();
      start?.(() => handlers.get("mcp_servers_change")?.({}, ctx));
    },
    /** Pi's word that some start has ended, without saying which. */
    endStart: () => handlers.get("mcp_servers_change")?.({}, ctx),
    send: (streamingBehavior?: "steer") => handlers.get("input")?.({ streamingBehavior }, ctx),
    servers,
    listeners,
    set: (next: FreefallState) => {
      state = next;
      for (const listener of listeners) listener(next);
    },
    startSession: () => handlers.get("session_start")?.({}, ctx),
    endSession: () => handlers.get("session_shutdown")?.(),
    notices,
    finish: (tool: string, text: string, isError = false) =>
      handlers.get("tool_result")?.(
        {
          toolName: tool === "bash" ? tool : `mcp__freefall__freefall_${tool}`,
          content: [{ type: "text", text }],
          isError,
        },
        ctx,
      ),
  };
}

const REPORT = "MCP servers need attention:\n  freefall: failed: gone\nRun /mcp to fix.";
const turn = () => new Promise<void>((done) => setImmediate(done));

test("a session that starts with Freefall ready has its server, declared to the model", async () => {
  const session = await load(READY);
  session.startSession();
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

/** The host clock stands still, except for `pass`. No wait here depends on it. */
async function starting(
  run: (
    session: Awaited<ReturnType<typeof load>>,
    pass: (ms: number) => Promise<void>,
    waits: (message: unknown) => Promise<boolean>,
  ) => Promise<void>,
) {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const session = await load(READY);
  try {
    session.startSession();
    await run(
      session,
      async (ms) => {
        mock.timers.tick(ms);
        await turn();
      },
      async (message) => {
        let waiting = true;
        Promise.resolve(message)
          .finally(() => (waiting = false))
          .catch(() => undefined);
        await turn();
        return waiting;
      },
    );
  } finally {
    session.close("quit");
    mock.timers.reset();
  }
}

test("a message waits ten seconds at most for screen tools that are starting, and it is said once", () =>
  starting(async (session, pass, waits) => {
    await pass(3_000);
    const message = session.send();
    await pass(6_999);
    expect(await waits(message)).toBe(true);
    expect(session.notices).toEqual([]);
    await pass(1);
    expect(await waits(message)).toBe(false);
    expect(await message).toBeUndefined();
    expect(await waits(session.send())).toBe(false);
    expect(session.notices).toEqual([
      "Freefall's screen tools are still starting, so the agent cannot use your screen yet.",
    ]);
    // Freefall that comes back later gives the next message a wait of its own.
    session.set({ status: "stopped" });
    session.set(READY);
    expect(await waits(session.send())).toBe(true);
  }));

test("screen tools that do not start get two more tries, each after a longer pause", () =>
  starting(async (session, pass, waits) => {
    const message = session.send();
    await session.startEnds();
    expect(session.servers.size).toBe(0);
    await pass(999);
    expect(session.starts).toHaveLength(1);
    await pass(1);
    expect(session.starts).toHaveLength(2);
    expect(session.servers.get("freefall")).toMatchObject({ env: { FREEFALL_PORT: "8765" } });
    await session.startEnds();
    await pass(3_999);
    expect(session.starts).toHaveLength(2);
    await pass(1);
    expect(session.starts).toHaveLength(3);
    expect(await waits(message)).toBe(true);
    expect(session.notices).toEqual([]);
    await session.startEnds();
    expect(await waits(message)).toBe(false);
    await pass(600_000);
    expect(session.starts).toHaveLength(3);
    expect(session.notices).toEqual([
      "Freefall's screen tools did not start, so the agent cannot use your screen. Start a new thread to try again, or reopen Mahoraga.",
    ]);
    // Freefall that comes back gets its own tries.
    session.set({ status: "stopped" });
    session.set(READY);
    await session.startEnds();
    await pass(1_000);
    expect(session.starts).toHaveLength(5);
  }));

test("each start that fails hides one report of Pi's, until the person is told instead", () =>
  starting(async (session, pass) => {
    expect(session.hidesReport()).toBe(false);
    for (const pause of [1_000, 4_000, 60_000]) {
      await session.startEnds();
      expect(session.hidesReport()).toBe(true);
      expect(session.hidesReport()).toBe(false);
      await pass(pause);
    }
    expect(session.notices).toHaveLength(1);
  }));

test("a start that works, is given up or never happens hides nothing", async () => {
  const ends: readonly ((session: Awaited<ReturnType<typeof load>>) => unknown)[] = [
    (session) => {
      session.connect([screen("observe")]);
      return session.startEnds();
    },
    (session) => session.set({ status: "stopped" }),
    (session) => session.set({ ...READY, port: 8766 }),
    (session) => session.close("quit"),
    (session) => session.close("reload"),
  ];
  for (const end of ends) {
    await starting(async (session) => {
      await turn();
      await end(session);
      expect(session.hidesReport()).toBe(false);
    });
  }
  // Pi starts nothing when mcp.json has a server of this name, and answers at once.
  await starting(async (session) => {
    session.starts[0]?.(() => session.endStart());
    await turn();
    expect(session.hidesReport()).toBe(false);
  });
});

test("Freefall on another port ends the tries on the old one", () =>
  starting(async (session, pass) => {
    await session.startEnds();
    await pass(500);
    session.set({ ...READY, port: 8766 });
    expect(session.starts).toHaveLength(2);
    expect(session.servers.get("freefall")).toMatchObject({ env: { FREEFALL_PORT: "8766" } });
    await session.startEnds();
    await pass(999);
    expect(session.starts).toHaveLength(2);
    await pass(1);
    expect(session.starts).toHaveLength(3);
    expect(session.servers.get("freefall")).toMatchObject({ env: { FREEFALL_PORT: "8766" } });
  }));

test("only the end of the newest start counts, not that of an earlier one or of another server", () =>
  starting(async (session, pass, waits) => {
    const [first] = session.starts;
    session.set({ ...READY, port: 8766 });
    const message = session.send();
    session.endStart();
    await session.startEnds(first);
    await pass(5_000);
    expect(session.starts).toHaveLength(2);
    expect(await waits(message)).toBe(true);
    session.connect([screen("observe")], "codemode");
    await session.startEnds();
    expect(await waits(message)).toBe(false);
    await pass(60_000);
    expect(session.starts).toHaveLength(2);
    expect(session.notices).toEqual([]);
  }));

for (const [what, happen] of [
  ["Freefall is lost", (session) => session.set({ status: "stopped" })],
  ["the chat closes", (session) => session.close("quit")],
] as const satisfies readonly (readonly [
  string,
  (session: Awaited<ReturnType<typeof load>>) => unknown,
])[]) {
  test(`the screen tools are not tried again once ${what}`, () =>
    starting(async (session, pass) => {
      await session.startEnds();
      happen(session);
      await pass(60_000);
      expect(session.starts).toHaveLength(1);
      expect(session.servers.size).toBe(0);
      expect(session.notices).toEqual([]);
    }));
}

test("without Freefall, at Talk and in a running turn a message waits for nothing", () =>
  starting(async (session, _pass, waits) => {
    expect(await waits(session.send("steer"))).toBe(false);
    session.now.level = "talk";
    expect(await waits(session.send())).toBe(false);
    session.now.level = "look";
    session.set({ status: "stopped" });
    expect(await waits(session.send())).toBe(false);
    expect(session.notices).toEqual([]);
  }));

test("a message that waits goes on in a chat that reloads, and not in one that closes", async () => {
  for (const [reason, result] of [
    ["reload", undefined],
    ["quit", { action: "handled" }],
  ] as const) {
    await starting(async (session) => {
      const message = session.send();
      session.close(reason);
      expect(await message).toEqual(result);
    });
  }
});
