import { expect, test } from "@playwright/test";
import { withScreenMode } from "../../contracts/screen-tools";
import { screenRowWords } from "../../contracts/screen-words";
import type { TimelineToolStatus } from "../../contracts/timeline-types";

const CLICK = { lines: ["click 10 20"] };

function row(
  tool: string,
  input: unknown = {},
  mode?: string,
  status: TimelineToolStatus = "success",
) {
  return screenRowWords({
    toolName: `mcp__freefall__freefall_${tool}`,
    input,
    status,
    output:
      mode === undefined
        ? { content: [{ type: "text", text: "[]" }], details: { server: "freefall" } }
        : { content: [], details: withScreenMode({ server: "freefall" }, mode) },
  });
}

test("a finished step that never clicks says what it did", () => {
  expect(row("observe")).toBe("Looked at the screen");
  expect(row("decide", { questions: [] })).toBe("Asked about the screen");
  expect(row("task_status", { id: 7 })).toBe("Checked on a screen task");
  expect(row("tasks")).toBe("Listed the screen tasks");
  expect(row("stop")).toBe("Stopped the screen work");
  expect(row("set_mode", { mode: "drive" })).toBe("Switched the screen to drive mode");
  expect(row("set_mode")).toBe("Switched the screen mode");
  expect(row("run_task", { text: "Export the chart", mode: "drive" })).toBe(
    "Started a screen task: Export the chart",
  );
});

test("a pointing mode reads as pointed and a clicking mode as clicked", () => {
  const instruction = { instruction: "Click the Apply button" };
  for (const mode of ["dry-run", "guide"]) {
    expect(row("act", CLICK, mode), mode).toBe("Pointed: click 10 20");
    expect(row("point", instruction, mode), mode).toBe("Pointed: Click the Apply button");
  }
  for (const mode of ["background", "drive"]) {
    expect(row("act", CLICK, mode), mode).toBe("Clicked: click 10 20");
    expect(row("point", instruction, mode), mode).toBe("Clicked: Click the Apply button");
  }
});

test("only clicks read as clicked", () => {
  expect(row("act", { lines: ["click #3", "double 4 5"] }, "drive")).toBe(
    "Clicked: click #3; double 4 5",
  );
  expect(row("act", { lines: ['type "hi"'] }, "drive")).toBe('Acted: type "hi"');
  expect(row("act", { lines: ["click 1 2", "press cmd+s"] }, "background")).toBe(
    "Acted: click 1 2; press cmd+s",
  );
  expect(row("point", { instruction: "Scroll down" }, "drive")).toBe("Acted: Scroll down");
});

test("a step whose mode is unknown claims neither pointing nor clicking", () => {
  expect(row("act", CLICK)).toBe("Screen step: click 10 20");
  expect(row("act", CLICK, "something new")).toBe("Screen step: click 10 20");
  expect(row("point", { instruction: "Click Send" })).toBe("Screen step: Click Send");
  expect(
    screenRowWords({ toolName: "mcp__freefall__freefall_act", input: CLICK, status: "running" }),
  ).toBe("Screen step: click 10 20");
});

test("a running or failed step is named by what was asked, not as done", () => {
  for (const status of ["running", "error"] as const) {
    expect(row("observe", {}, undefined, status)).toBe("Look at the screen");
    expect(row("set_mode", { mode: "drive" }, undefined, status)).toBe(
      "Switch the screen to drive mode",
    );
    expect(row("run_task", { text: "Export" }, undefined, status)).toBe(
      "Start a screen task: Export",
    );
    expect(row("act", CLICK, "drive", status)).toBe("Screen step: click 10 20");
  }
});

test("an unknown or malformed Freefall step still has a readable name", () => {
  expect(row("read_menu_bar")).toBe("Screen step: read menu bar");
  expect(row("constructor")).toBe("Screen step: constructor");
  expect(row("act", { lines: [] }, "drive")).toBe("Screen step: act");
  expect(row("point", undefined, "guide")).toBe("Screen step: point");
  expect(row("run_task")).toBe("Started a screen task");
  expect(row("")).toBe("Screen step");
  expect(
    screenRowWords({ toolName: "mcp__freefall__write_marker", input: {}, status: "success" }),
  ).toBe("Screen step: write marker");
});

test("a long step is shortened to one line", () => {
  const words = row("act", { lines: [`type "${"a".repeat(200)}"`, "press\nenter"] }, "drive");
  expect(words).toHaveLength("Acted: ".length + 80);
  expect(words).toMatch(/…$/);
});

test("other tools keep their own wording", () => {
  for (const toolName of ["bash", "read", "codemode", "mcp__github__create_issue"]) {
    expect(screenRowWords({ toolName, input: {}, status: "success" }), toolName).toBeUndefined();
  }
});
