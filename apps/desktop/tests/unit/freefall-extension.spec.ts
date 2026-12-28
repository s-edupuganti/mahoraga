import { expect, test } from "@playwright/test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { PermissionLevel } from "../../contracts/mahoraga";
import type { FreefallState } from "../../electron/freefall/companion";
import { createFreefallExtension } from "../../electron/freefall/extension";

const READY: FreefallState = {
  status: "ready",
  mcp: { command: "/ff/python3", args: ["-m", "freefall", "mcp"] },
  port: 8765,
};

async function load(initial: FreefallState) {
  let state = initial;
  const listeners = new Set<(state: FreefallState) => void>();
  const handlers = new Map<string, (event?: unknown, ctx?: unknown) => void>();
  const notices: string[] = [];
  const servers = new Map<string, unknown>();
  const now = { level: "drive" as PermissionLevel, runsTasks: true, lookups: 0 };
  // Pi's registry: what each tool's exposure is, and which tools the model is told about.
  const tools = new Map<string, string>([["bash", "direct"]]);
  let active = ["bash"];
  const pi = {
    getAllTools: () => [...tools].map(([name, exposure]) => ({ name, exposure })),
    getActiveTools: () => [...active],
    setActiveTools: (names: string[]) => {
      active = names;
    },
    on: (event: string, handler: (event?: unknown, ctx?: unknown) => void) => {
      handlers.set(event, handler);
      return () => undefined;
    },
    registerMcpServer: (name: string, config: unknown) => servers.set(name, config),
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
  )(pi);
  return {
    now,
    /** Registers tools as Pi does, which tells the model about them. */
    connect: (names: readonly string[], exposure = "direct") => {
      for (const name of names) tools.set(name, exposure);
      active = [...new Set([...active, ...names])];
    },
    drop: (...names: string[]) => {
      active = active.filter((name) => !names.includes(name));
    },
    offered: () => active,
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
    notices,
    finish: (tool: string, text: string, isError = false) =>
      handlers.get("tool_result")?.(
        {
          toolName: tool === "bash" ? tool : `mcp__freefall__freefall_${tool}`,
          content: [{ type: "text", text }],
          isError,
        },
        { hasUI: true, ui: { notify: (message: string) => notices.push(message) } },
      ),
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
