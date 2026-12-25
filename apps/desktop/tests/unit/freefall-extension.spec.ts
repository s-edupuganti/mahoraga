import { expect, test } from "@playwright/test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ScreenCompanionState } from "../../contracts/mahoraga";
import { createFreefallExtension } from "../../electron/freefall/extension";

const READY: ScreenCompanionState = {
  status: "ready",
  mcp: { command: "/ff/python3", args: ["-m", "freefall", "mcp"] },
};

async function load(initial: ScreenCompanionState) {
  let state = initial;
  const listeners = new Set<(state: ScreenCompanionState) => void>();
  const handlers = new Map<string, () => void>();
  const servers = new Map<string, unknown>();
  const pi = {
    on: (event: string, handler: () => void) => {
      handlers.set(event, handler);
      return () => undefined;
    },
    registerMcpServer: (name: string, config: unknown) => servers.set(name, config),
    unregisterMcpServer: (name: string) => servers.delete(name),
  } as unknown as ExtensionAPI;
  await createFreefallExtension({
    state: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  })(pi);
  return {
    servers,
    listeners,
    set: (next: ScreenCompanionState) => {
      state = next;
      for (const listener of listeners) listener(next);
    },
    startSession: () => handlers.get("session_start")?.(),
    endSession: () => handlers.get("session_shutdown")?.(),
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
        exposure: "direct",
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
