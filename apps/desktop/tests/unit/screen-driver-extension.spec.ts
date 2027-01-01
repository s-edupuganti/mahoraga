import { expect, test } from "@playwright/test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { NOTHING_KNOWN } from "../../contracts/built-in-permissions";
import type { PermissionLevel } from "../../contracts/mahoraga";
import { builtInScreenToolName } from "../../contracts/screen-driver-tools";
import { createBuiltInScreenExtension } from "../../electron/screen-driver/extension";
import type { BuiltInScreenState } from "../../electron/screen-driver/host";

function ready(generation: number): BuiltInScreenState {
  return { status: "ready", generation, mcp: { command: `/helper/${generation}`, args: ["mcp"] } };
}

async function session(first: BuiltInScreenState) {
  let state = first;
  const listeners = new Set<(next: BuiltInScreenState) => void>();
  const handlers = new Map<string, () => void>();
  const servers = new Map<string, Record<string, unknown>>();
  const did: string[] = [];
  const now = { level: "drive" as PermissionLevel };
  const tools = new Map([["bash", "direct"]]);
  let active = ["bash"];
  const api = {
    getAllTools: () => [...tools].map(([name, exposure]) => ({ name, exposure })),
    getActiveTools: () => [...active],
    setActiveTools: (names: string[]) => {
      active = names;
    },
    on: (event: string, handler: () => void) => {
      handlers.set(event, handler);
      return () => undefined;
    },
    registerTool: ({ name, exposure }: { name: string; exposure: string }) => {
      tools.set(name, exposure);
      if (exposure !== "hidden") active = [...new Set([...active, name])];
    },
    registerMcpServer: (name: string, config: Record<string, unknown>) => {
      did.push(`registered ${String(config.command)}`);
      servers.set(name, config);
    },
    getMcpServers: () => [...servers].map(([name, config]) => ({ name, config })),
    unregisterMcpServer: (name: string) => {
      did.push("unregistered");
      servers.delete(name);
    },
  } as unknown as ExtensionAPI;
  await createBuiltInScreenExtension(
    {
      state: () => state,
      check: () => Promise.resolve(NOTHING_KNOWN),
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    () => now.level,
  )(api);
  return {
    now,
    /** Registers tools as Pi does, which tells the model about them. */
    connect: (names: readonly string[], exposure = "direct") => {
      for (const name of names) tools.set(name, exposure);
      if (exposure !== "hidden") active = [...new Set([...active, ...names])];
    },
    drop: (...names: string[]) => {
      active = active.filter((name) => !names.includes(name));
    },
    offered: () => active,
    message: () => handlers.get("before_agent_start")?.(),
    step: () => handlers.get("turn_end")?.(),
    moveInTree: () => handlers.get("session_tree")?.(),
    servers,
    did,
    start: () => handlers.get("session_start")?.(),
    end: () => handlers.get("session_shutdown")?.(),
    become: (next: BuiltInScreenState) => {
      state = next;
      for (const listener of listeners) listener(next);
    },
  };
}

const SCREEN = ["get_window_state", "click"].map(builtInScreenToolName);
/** It is there from the beginning, and the others come with its first use. */
const START = builtInScreenToolName("start_session");

async function connected() {
  const thread = await session(ready(1));
  thread.start();
  thread.connect(SCREEN);
  return thread;
}

test("at Talk no built-in tool is offered, and the level's next change brings them back", async () => {
  const thread = await connected();
  thread.message();
  expect(thread.offered()).toEqual(["bash", START, ...SCREEN]);
  thread.now.level = "talk";
  thread.step();
  expect(thread.offered()).toEqual(["bash"]);
  thread.now.level = "look";
  thread.step();
  expect(thread.offered()).toEqual(["bash", START, ...SCREEN]);
  thread.now.level = "talk";
  thread.message();
  expect(thread.offered()).toEqual(["bash"]);
});

test("at Talk the hand-over to another screen model is not offered either", async () => {
  const thread = await connected();
  thread.connect(["screen_work"], "model-only");
  thread.now.level = "talk";
  thread.message();
  expect(thread.offered()).toEqual(["bash"]);
});

test("built-in tools that connect again while at Talk are taken away again", async () => {
  const thread = await connected();
  thread.now.level = "talk";
  thread.message();
  thread.connect(SCREEN);
  thread.step();
  expect(thread.offered()).toEqual(["bash"]);
  thread.now.level = "drive";
  thread.step();
  expect(thread.offered()).toEqual(["bash", START, ...SCREEN]);
});

test("a thread reopened after Talk gets its built-in tools back", async () => {
  const thread = await connected();
  // Pi restores what the thread last offered.
  thread.drop(...SCREEN);
  thread.now.level = "talk";
  thread.message();
  thread.now.level = "look";
  thread.message();
  expect(thread.offered()).toEqual(["bash", START, ...SCREEN]);
  thread.drop(...SCREEN);
  thread.moveInTree();
  thread.message();
  expect(thread.offered()).toEqual(["bash", START, ...SCREEN]);
});

test("a built-in tool that someone else left out stays out", async () => {
  const thread = await connected();
  thread.message();
  thread.drop(SCREEN[1]!);
  thread.step();
  expect(thread.offered()).toEqual(["bash", START, SCREEN[0]]);
});
