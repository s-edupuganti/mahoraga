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
    result: (toolName: string, input: Record<string, unknown>, text: string, isError = false) =>
      handlers.get("tool_result")?.(
        {
          type: "tool_result",
          toolCallId: "t1",
          toolName,
          input,
          content: [{ type: "text", text }],
          isError,
        },
        ctx(true),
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

const screen = (tool: string) => `mcp__freefall__freefall_${tool}`;

test("at the point level a screen action passes once Freefall reports a pointing mode", async () => {
  const harness = await load("point");
  harness.setAnswer(false);
  expect(await harness.call(screen("act"), { lines: ["click #3"] })).toMatchObject({ block: true });
  expect(harness.asked[0]).toContain("drive level");

  await harness.result(screen("observe"), {}, '{"mode": "guide", "seq": 1}');
  expect(await harness.call(screen("act"), { lines: ["point #3"] })).toBeUndefined();
  expect(harness.asked).toHaveLength(1);
});

test("a later report of a stronger mode is asked about again", async () => {
  const harness = await load("point");
  harness.setAnswer(false);
  await harness.result(screen("set_mode"), { mode: "guide" }, '{"mode": "guide"}');
  expect(await harness.call(screen("point"), { instruction: "Show Export" })).toBeUndefined();

  await harness.result(screen("observe"), {}, '{"mode": "background"}');
  expect(await harness.call(screen("point"), { instruction: "Click Export" })).toMatchObject({
    block: true,
  });
  expect(harness.asked).toHaveLength(1);
  expect(harness.asked[0]).toContain("act level");
});

test("a mode change that fails or reports nothing readable forgets the mode", async () => {
  const harness = await load("point");
  harness.setAnswer(false);
  await harness.result(screen("observe"), {}, '{"mode": "guide"}');
  await harness.result(screen("set_mode"), { mode: "guide" }, "busy", true);
  expect(await harness.call(screen("act"), { lines: ["point #1"] })).toMatchObject({ block: true });

  await harness.result(screen("observe"), {}, '{"mode": "guide"}');
  await harness.result(screen("set_mode"), { mode: "guide" }, "ok");
  expect(await harness.call(screen("act"), { lines: ["point #1"] })).toMatchObject({ block: true });
});

test("the screen mode is shared by every session of the app", async () => {
  const sessions = [new Map<string, Handler>(), new Map<string, Handler>()];
  const factory = createMahoragaExtension({
    settings: () => ({ defaultLevel: "point", shellFirst: true }),
  });
  for (const session of sessions) {
    await factory({
      on: (event: string, handler: Handler) => {
        session.set(event, handler);
        return () => undefined;
      },
    } as unknown as ExtensionAPI);
  }
  const ctx = { hasUI: false, ui: {} };
  await sessions[0]?.get("tool_result")?.(
    {
      type: "tool_result",
      toolCallId: "t1",
      toolName: screen("observe"),
      input: {},
      content: [{ type: "text", text: '{"mode": "guide"}' }],
      isError: false,
    },
    ctx,
  );
  expect(
    await sessions[1]?.get("tool_call")?.(
      { type: "tool_call", toolCallId: "t2", toolName: screen("act"), input: {} },
      ctx,
    ),
  ).toBeUndefined();
});

test("the question names a screen step and what it would do", async () => {
  const harness = await load("look");
  await harness.call(screen("run_task"), { text: "Export the chart", mode: "background" });
  expect(harness.asked[0]).toContain("Allow this screen step?");
  expect(harness.asked[0]).toContain("Export the chart");
  expect(harness.asked[0]).toContain("act level");
});
