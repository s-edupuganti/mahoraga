import { expect, test } from "@playwright/test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { PermissionLevel } from "../../contracts/mahoraga";
import { createMahoragaExtension } from "../../electron/mahoraga/extension";

type Handler = (event: unknown, ctx: unknown) => unknown;

async function load(level: PermissionLevel) {
  const handlers = new Map<string, Handler>();
  const pi = {
    on: (event: string, handler: Handler) => {
      handlers.set(event, handler);
      return () => undefined;
    },
  } as unknown as ExtensionAPI;
  await createMahoragaExtension({ settings: () => ({ defaultLevel: level, shellFirst: true }) })(
    pi,
  );
  const asked: string[] = [];
  let answer = true;
  const ctx = (hasUI: boolean) => ({
    hasUI,
    ui: {
      confirm: (title: string, message: string) => {
        asked.push(`${title}: ${message}`);
        return Promise.resolve(answer);
      },
    },
  });
  return {
    asked,
    setAnswer: (next: boolean) => {
      answer = next;
    },
    startTask: () => handlers.get("agent_start")?.({ type: "agent_start" }, ctx(true)),
    call: (toolName: string, input: Record<string, unknown>, hasUI = true) =>
      handlers.get("tool_call")?.(
        { type: "tool_call", toolCallId: "t1", toolName, input },
        ctx(hasUI),
      ),
  };
}

test("an allowed call passes without a question", async () => {
  const harness = await load("write");
  expect(await harness.call("bash", { command: "npm test" })).toBeUndefined();
  expect(harness.asked).toEqual([]);
});

test("a call above the level asks once, and a yes covers that kind for the task", async () => {
  const harness = await load("look");
  expect(await harness.call("bash", { command: "npm install" })).toBeUndefined();
  expect(await harness.call("write", { path: "a.txt" })).toBeUndefined();
  expect(harness.asked).toHaveLength(1);
  expect(harness.asked[0]).toContain("npm install");
});

test("the yes ends with the task", async () => {
  const harness = await load("look");
  await harness.call("bash", { command: "npm install" });
  await harness.startTask();
  await harness.call("bash", { command: "npm install" });
  expect(harness.asked).toHaveLength(2);
});

test("a no blocks the call and tells the model why", async () => {
  const harness = await load("look");
  harness.setAnswer(false);
  expect(await harness.call("bash", { command: "rm -rf build" })).toEqual({
    block: true,
    reason: expect.stringContaining("said no") as string,
  });
  expect(await harness.call("bash", { command: "rm -rf build" })).toMatchObject({ block: true });
  expect(harness.asked).toHaveLength(2);
});

test("with nobody to ask, a call above the level is blocked", async () => {
  const harness = await load("look");
  expect(await harness.call("bash", { command: "npm install" }, false)).toMatchObject({
    block: true,
  });
  expect(harness.asked).toEqual([]);
});

test("at the talk level every tool is blocked without a question", async () => {
  const harness = await load("talk");
  expect(await harness.call("read", { path: "a.txt" })).toMatchObject({ block: true });
  expect(harness.asked).toEqual([]);
});
