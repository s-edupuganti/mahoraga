import { expect, test } from "@playwright/test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { PermissionLevel } from "../../contracts/mahoraga";
import {
  BUILT_IN_SCREEN_SERVER_NAME,
  BUILT_IN_SCREEN_TOOLS,
  builtInScreenToolName,
} from "../../contracts/screen-driver-tools";
import { createBuiltInScreenExtension } from "../../electron/screen-driver/extension";
import type { BuiltInScreenState } from "../../electron/screen-driver/host";

const HIDDEN = [
  "set_config",
  "get_config",
  "check_for_update",
  "start_recording",
  "stop_recording",
  "get_recording_state",
  "agent_display",
  "list_sessions",
  "get_session",
  "screen_lock",
  "health_report",
  "check_permissions",
  "end_session",
  "set_agent_cursor",
  "get_agent_cursor_state",
  "parse_visual_regions",
];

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
    registerMcpServer: (name: string, config: Record<string, unknown>) => {
      did.push(`registered ${String(config.command)}`);
      servers.set(name, config);
    },
    unregisterMcpServer: (name: string) => {
      did.push("unregistered");
      servers.delete(name);
    },
  } as unknown as ExtensionAPI;
  await createBuiltInScreenExtension(
    {
      state: () => state,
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

test("a ready driver is offered directly under Mahoraga's own server name", async () => {
  const { servers, start, did } = await session(ready(1));
  start();
  expect([...servers.keys()]).toEqual([BUILT_IN_SCREEN_SERVER_NAME]);
  const server = servers.get(BUILT_IN_SCREEN_SERVER_NAME);
  expect(server).toMatchObject({ command: "/helper/1", args: ["mcp"], exposure: "direct" });
  expect(server).not.toHaveProperty("env");
  expect(did).toEqual(["registered /helper/1"]);
});

test("exactly the tools that are the app's own business are hidden from the model", async () => {
  const { servers } = await session(ready(1));
  const exposure = servers.get(BUILT_IN_SCREEN_SERVER_NAME)?.toolExposure;
  expect(exposure).toEqual(Object.fromEntries(HIDDEN.map((tool) => [tool, "hidden"])));
  for (const tool of Object.keys(exposure as object)) expect(BUILT_IN_SCREEN_TOOLS).toContain(tool);
});

test("a driver that is not ready offers no tools", async () => {
  for (const status of ["stopped", "not-installed"] as const) {
    const { start, did } = await session({ status });
    start();
    expect(did).toEqual([]);
  }
});

test("the tools go away once when the driver stops being ready, and come back with it", async () => {
  const { servers, did, start, become } = await session(ready(1));
  start();
  become({ status: "stopped" });
  become({ status: "not-installed" });
  expect(servers.size).toBe(0);
  become(ready(2));
  expect(did).toEqual(["registered /helper/1", "unregistered", "registered /helper/2"]);
});

test("a new generation registers again, and the same one does not", async () => {
  const { did, start, become } = await session(ready(1));
  start();
  become(ready(1));
  become(ready(2));
  expect(did).toEqual(["registered /helper/1", "registered /helper/2"]);
});

test("a session that has ended no longer follows the driver", async () => {
  const { did, start, end, become } = await session(ready(1));
  start();
  end();
  become({ status: "stopped" });
  expect(did).toEqual(["registered /helper/1"]);
});

const SCREEN = ["get_window_state", "click"].map(builtInScreenToolName);

async function connected() {
  const thread = await session(ready(1));
  thread.start();
  thread.connect(SCREEN);
  return thread;
}

test("at Talk no built-in tool is offered, and the level's next change brings them back", async () => {
  const thread = await connected();
  thread.message();
  expect(thread.offered()).toEqual(["bash", ...SCREEN]);
  thread.now.level = "talk";
  thread.step();
  expect(thread.offered()).toEqual(["bash"]);
  thread.now.level = "look";
  thread.step();
  expect(thread.offered()).toEqual(["bash", ...SCREEN]);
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
  expect(thread.offered()).toEqual(["bash", ...SCREEN]);
});

test("a thread reopened after Talk gets its built-in tools back", async () => {
  const thread = await connected();
  // Pi restores what the thread last offered.
  thread.drop(...SCREEN);
  thread.now.level = "talk";
  thread.message();
  thread.now.level = "look";
  thread.message();
  expect(thread.offered()).toEqual(["bash", ...SCREEN]);
  thread.drop(...SCREEN);
  thread.moveInTree();
  thread.message();
  expect(thread.offered()).toEqual(["bash", ...SCREEN]);
});

test("a built-in tool that someone else left out stays out", async () => {
  const thread = await connected();
  thread.message();
  thread.drop(SCREEN[1]!);
  thread.step();
  expect(thread.offered()).toEqual(["bash", SCREEN[0]]);
});
