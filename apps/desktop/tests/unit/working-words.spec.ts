import { expect, test } from "@playwright/test";
import type { PermissionLevel } from "../../contracts/mahoraga";
import type { TimelineTranscriptItem } from "../../contracts/timeline-types";
import { builtInScreenToolName } from "../../contracts/screen-driver-tools";
import { freefallToolName, SCREEN_DO, withScreenMode } from "../../contracts/screen-tools";
import { activeStepWord, thinkingWord } from "../../src/features/conversation/working-words";

const createdAt = "2026-12-27T12:00:00.000Z";
const prompt: TimelineTranscriptItem = {
  kind: "message",
  id: "u",
  role: "user",
  text: "go",
  createdAt,
};
let calls = 0;
function step(
  toolName: string,
  more: { readonly input?: unknown; readonly output?: unknown; readonly done?: boolean } = {},
): TimelineTranscriptItem {
  const callId = `call-${(calls += 1)}`;
  const { done = more.output !== undefined, ...rest } = more;
  const status = done ? "success" : "running";
  return {
    kind: "tool",
    id: callId,
    callId,
    toolName,
    status,
    label: toolName,
    createdAt,
    ...rest,
  };
}
const word = (...items: TimelineTranscriptItem[]) => activeStepWord([prompt, ...items], "drive");

test("a run starts at Adapting and moves on every three and a half seconds", () => {
  expect(thinkingWord(0)).toBe("Adapting…");
  expect(thinkingWord(3_499)).toBe("Adapting…");
  expect(thinkingWord(3_500)).toBe("Attuning…");
  expect(thinkingWord(9 * 3_500)).toBe("Deciding…");
  expect(thinkingWord(10 * 3_500)).toBe("Adapting…");
});

test("a shell step says what it does", () => {
  for (const name of ["read", "grep", "find", "ls"]) expect(word(step(name))).toBe("Reading…");
  for (const name of ["edit", "write"]) expect(word(step(name))).toBe("Editing…");
  for (const name of ["bash", "powershell"]) expect(word(step(name))).toBe("Executing…");
});

test("a screen step says how it uses the screen, by the mode Freefall last gave", () => {
  const observe = freefallToolName("observe");
  const act = freefallToolName("act");
  const looked = (mode: string) =>
    step(observe, { output: { content: [{ type: "text", text: JSON.stringify({ mode }) }] } });
  expect(word(step(observe))).toBe("Observing…");
  for (const [mode, expected] of [
    ["guide", "Guiding…"],
    ["background", "Acting…"],
    ["drive", "Driving…"],
  ] as const) {
    expect(word(looked(mode), step(act))).toBe(expected);
    const acted = step(act, { output: { content: [], details: withScreenMode({}, mode) } });
    expect(word(acted, step(act))).toBe(expected);
    expect(word(step(freefallToolName("run_task"), { input: { text: "x", mode } }))).toBe(expected);
  }
  expect(word(step(SCREEN_DO, { input: { lines: [] } }))).toBe("Observing…");
  expect(word(looked("drive"), step(SCREEN_DO, { input: { lines: ["click 1 2"] } }))).toBe(
    "Driving…",
  );
});

test("before Freefall gave its mode, a screen step goes by the person's level", () => {
  const first = (level: PermissionLevel, ...items: TimelineTranscriptItem[]) =>
    activeStepWord([prompt, ...items], level);
  for (const tool of [freefallToolName("act"), SCREEN_DO]) {
    const click = step(tool, { input: { lines: ["click 1 2"] } });
    expect(first("drive", click)).toBe("Driving…");
    expect(first("act", click)).toBe("Acting…");
    expect(first("look", click)).toBe("Acting…");
  }
  const background = step(freefallToolName("act"), {
    output: { content: [], details: withScreenMode({}, "background") },
  });
  expect(first("drive", background, step(freefallToolName("act")))).toBe("Acting…");
});

test("a step that only draws is guiding in every mode", () => {
  const draw = { input: { lines: ['point 10 20 "Here"'] } };
  for (const mode of ["background", "drive"]) {
    const acted = step(freefallToolName("act"), {
      output: { content: [], details: withScreenMode({}, mode) },
    });
    expect(word(acted, step(SCREEN_DO, draw))).toBe("Guiding…");
    expect(word(acted, step(freefallToolName("act"), draw))).toBe("Guiding…");
    const both = { input: { lines: [...draw.input.lines, "click 1 2"] } };
    expect(word(acted, step(SCREEN_DO, both))).not.toBe("Guiding…");
  }
});

test("the step inside a script gives the word, and no step gives none", () => {
  expect(word(step("codemode"), step("read"))).toBe("Reading…");
  expect(word(step("codemode"))).toBeUndefined();
  expect(word(step("bash", { done: true }))).toBeUndefined();
  expect(word(step("mcp__mail__search"))).toBeUndefined();
  expect(activeStepWord([step("bash"), prompt], "drive")).toBeUndefined();
});

test("a built-in screen step gives the word for what it does, whatever the level", () => {
  const at = (tool: string, input: unknown = {}) =>
    word(step(builtInScreenToolName(tool), { input }));
  const click = { tool: "click", args: { x: 1, y: 2 } };
  expect(at("list_windows")).toBe("Observing…");
  expect(at("get_window_state", { pid: 1 })).toBe("Observing…");
  expect(at("get_window_state", { screenshot_out_file: "/tmp/a.png" })).toBe("Observing…");
  expect(at("hover", { x: 1, y: 2 })).toBe("Guiding…");
  expect(at("click", { x: 1, y: 2 })).toBe("Acting…");
  expect(at("run_steps", { steps: [click], observe: {} })).toBe("Acting…");
  expect(at("kill_app", { pid: 1 })).toBe("Acting…");
  expect(at("click", { x: 1, y: 2, delivery_mode: "foreground" })).toBe("Driving…");
  expect(at("press_key", { key: "a", scope: "desktop" })).toBe("Driving…");
  expect(at("bring_to_front", { pid: 1 })).toBe("Driving…");
  expect(at("run_steps", { steps: [click], foreground_fallback: true })).toBe("Driving…");
  expect(at("run_steps", { steps: [{ click: { scope: "desktop" } }] })).toBe("Driving…");
});
