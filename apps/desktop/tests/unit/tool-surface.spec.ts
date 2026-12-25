import { expect, test } from "@playwright/test";
import { surfaceOf } from "../../contracts/tool-surface";
import { classifyToolCall } from "../../electron/mahoraga/surface";

test("file and command tools are shell steps", () => {
  for (const toolName of ["read", "grep", "find", "ls", "bash", "powershell", "edit", "write"]) {
    expect(surfaceOf(toolName), toolName).toBe("shell");
  }
});

test("Freefall's tools are screen steps", () => {
  expect(surfaceOf("mcp__freefall__freefall_observe")).toBe("screen");
  expect(surfaceOf("mcp__freefall__anything_else")).toBe("screen");
});

test("everything else is a chat step", () => {
  for (const toolName of ["codemode", "send_message_to_thread", "mcp__github__create_issue"]) {
    expect(surfaceOf(toolName), toolName).toBe("chat");
  }
});

test("the row mark and the level check agree on the surface", () => {
  for (const toolName of [
    "read",
    "bash",
    "write",
    "codemode",
    "list_threads",
    "mcp__freefall__freefall_act",
    "mcp__freefall__other",
    "mcp__github__create_issue",
  ]) {
    expect(classifyToolCall(toolName, {}).surface, toolName).toBe(surfaceOf(toolName));
  }
});
