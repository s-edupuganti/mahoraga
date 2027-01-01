import { setImmediate } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { expect, test } from "@playwright/test";
import { NOTHING_KNOWN } from "../../contracts/built-in-permissions";
import { builtInScreenToolName } from "../../contracts/screen-driver-tools";
import { createBuiltInScreenExtension } from "../../electron/screen-driver/extension";
import type { BuiltInScreenState } from "../../electron/screen-driver/host";

/** Pi can refuse a name that another extension already owns, without announcing a change. */
async function thread(failAt: number) {
  const failure = new Error("Already registered by another extension");
  const state = { status: "ready" as const, generation: 1, mcp: { command: "unused", args: [] } };
  let changed: (state: BuiltInScreenState) => void;
  let start: () => Promise<unknown>;
  let attempts = 0;
  let removals = 0;
  const tools: { name: string; exposure: string }[] = [];
  const servers = () => [{ generation: state.generation }];
  type Handler = (event: unknown, context: object) => unknown;
  const handlers = new Map<string, Handler[]>();
  const emit = (name: string, event = {}) =>
    Promise.all(handlers.get(name)!.map((handle) => handle(event, {})));
  const pi = {
    on: (name: string, handle: Handler) =>
      handlers.set(name, [...(handlers.get(name) ?? []), handle]),
    registerTool: (tool: { execute: (id: string, params: object) => Promise<unknown> }) => {
      start = () => tool.execute("start", {});
    },
    registerMcpServer: () => {
      if (++attempts === failAt) throw failure;
    },
    unregisterMcpServer: () => removals++,
    getMcpServers: servers,
    getAllTools: () => tools,
    getActiveTools: () => tools.map(({ name }) => name),
  } as unknown as ExtensionAPI;
  await createBuiltInScreenExtension(
    {
      state: () => state,
      check: async () => NOTHING_KNOWN,
      subscribe: (listener) => {
        changed = listener;
        return () => undefined;
      },
    },
    () => "drive",
  )(pi);
  await emit("session_start");
  return {
    failure,
    attempts: () => attempts,
    removals: () => removals,
    start: () => start(),
    endTurn: () => emit("turn_end"),
    replace: () => {
      state.generation++;
      changed(state);
    },
    connect: () => {
      tools.push({ name: builtInScreenToolName("list_windows"), exposure: "direct" });
      return emit("mcp_servers_change", { servers: servers() });
    },
  };
}

/** All of Pi's replies here are synchronous. Leave enough room for the promise callbacks. */
const finished = (work: Promise<unknown>) =>
  Promise.race([work.then(() => true), setImmediate(false)]);

test("a refused registration ends the turn and the same driver can be tried again", async () => {
  const chat = await thread(1);
  await expect(chat.start()).rejects.toBe(chat.failure);
  expect(await finished(chat.endTurn())).toBe(true);
  expect(chat.removals()).toBe(0);

  const retry = chat.start();
  expect(await finished(retry)).toBe(false);
  expect(chat.attempts()).toBe(2);
  await chat.connect();
  expect(await finished(retry)).toBe(true);
});

test("a refused replacement releases a turn already waiting for the first connection", async () => {
  const chat = await thread(2);
  const start = chat.start().catch((error: unknown) => error);
  await setImmediate();
  expect(chat.attempts()).toBe(1);
  const turn = chat.endTurn();
  expect(await finished(turn)).toBe(false);
  expect(chat.replace).toThrow(chat.failure);
  expect(await finished(turn)).toBe(true);
  expect(await finished(start)).toBe(true);
  expect(await start).toBeInstanceOf(Error);
  expect(chat.removals()).toBe(0);
});
