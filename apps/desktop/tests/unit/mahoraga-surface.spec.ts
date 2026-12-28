import { expect, test } from "@playwright/test";
import {
  classifyBash,
  classifyToolCall,
  screenModeFromResult,
} from "../../electron/mahoraga/surface";

test("file tools are shell steps that read or write", () => {
  for (const toolName of ["read", "grep", "find", "ls"]) {
    expect(classifyToolCall(toolName, {})).toEqual({ surface: "shell", kind: "read" });
  }
  for (const toolName of ["edit", "write"]) {
    expect(classifyToolCall(toolName, {})).toEqual({ surface: "shell", kind: "write" });
  }
});

test("a shell command that only looks is a read", () => {
  for (const command of [
    "ls -la",
    "git status",
    "git log --oneline -5 | head -3",
    "cat package.json && wc -l README.md",
    "rg TODO src; pwd",
    "find . -name '*.ts' -newer package.json",
    "git diff HEAD~1 -- src",
  ]) {
    expect(classifyBash(command), command).toBe("read");
  }
});

test("a shell command that could change anything is a write", () => {
  for (const command of [
    "rm -rf build",
    "npm install",
    "echo hi > notes.txt",
    "cat a >> b",
    "ls; rm x",
    "git status && git push",
    "git branch feature",
    "git checkout main",
    "find . -name '*.log' -delete",
    "find . -exec rm {} +",
    "cat $(which node)",
    "ls `pwd`",
    "FOO=1 ls",
    "sleep 5 & ls",
    "sed -i s/a/b/ file",
    "git diff --output=patch.diff",
    "sort -o names.txt names.txt",
    "uniq a.txt b.txt",
    "curl https://example.com",
    "unknowntool --help",
    "",
  ]) {
    expect(classifyBash(command), command).toBe("write");
  }
});

test("bash is classified by its command, and a missing command counts as a write", () => {
  expect(classifyToolCall("bash", { command: "git status" })).toEqual({
    surface: "shell",
    kind: "read",
  });
  expect(classifyToolCall("bash", { command: "npm test" })).toEqual({
    surface: "shell",
    kind: "write",
  });
  expect(classifyToolCall("bash", {})).toEqual({ surface: "shell", kind: "write" });
  expect(classifyToolCall("bash", { command: 7 })).toEqual({ surface: "shell", kind: "write" });
});

const screen = (tool: string) => `mcp__freefall__freefall_${tool}`;

test("looking at the screen needs no more than the look level", () => {
  for (const tool of ["observe", "decide", "task_status", "tasks", "stop"]) {
    expect(classifyToolCall(screen(tool), {}), tool).toEqual({
      surface: "screen",
      kind: "observe",
    });
  }
});

test("changing the screen mode counts as the most that mode can do", () => {
  const kinds = { "dry-run": "point", guide: "point", background: "act", drive: "drive" } as const;
  for (const [mode, kind] of Object.entries(kinds)) {
    expect(classifyToolCall(screen("set_mode"), { mode }), mode).toEqual({
      surface: "screen",
      kind,
    });
  }
  expect(classifyToolCall(screen("set_mode"), { mode: "turbo" }).kind).toBe("drive");
  expect(classifyToolCall(screen("set_mode"), {}).kind).toBe("drive");
});

test("a screen action counts as what the current mode lets it do", () => {
  for (const tool of ["act", "point", "run_task"]) {
    expect(classifyToolCall(screen(tool), {}, "guide"), tool).toEqual({
      surface: "screen",
      kind: "point",
    });
    expect(classifyToolCall(screen(tool), {}, "background").kind, tool).toBe("act");
    expect(classifyToolCall(screen(tool), {}, "drive").kind, tool).toBe("drive");
  }
});

test("with the mode unknown, a screen action counts as driving", () => {
  for (const tool of ["act", "point", "run_task"]) {
    expect(classifyToolCall(screen(tool), {}).kind, tool).toBe("drive");
  }
});

test("a task that names its own mode is judged by that mode", () => {
  expect(classifyToolCall(screen("run_task"), { mode: "drive" }, "guide").kind).toBe("drive");
  expect(classifyToolCall(screen("run_task"), { mode: "guide" }, "drive").kind).toBe("point");
  expect(classifyToolCall(screen("run_task"), { mode: "turbo" }, "guide").kind).toBe("drive");
});

test("a screen tool this app has never heard of counts as driving", () => {
  expect(classifyToolCall(screen("teleport"), {}, "guide")).toEqual({
    surface: "screen",
    kind: "drive",
  });
  expect(classifyToolCall("mcp__freefall__other", {}, "guide").kind).toBe("drive");
});

test("pi's script and search tools are chat steps that only read", () => {
  for (const toolName of ["codemode", "tool_search"]) {
    expect(classifyToolCall(toolName, {}), toolName).toEqual({ surface: "chat", kind: "read" });
  }
});

test("any other tool is a chat step that may change something", () => {
  for (const toolName of [
    "send_message_to_thread",
    "mcp__github__create_issue",
    "mcp__freefallx__freefall_observe",
  ]) {
    expect(classifyToolCall(toolName, {}), toolName).toEqual({ surface: "chat", kind: "write" });
  }
  expect(classifyToolCall("bash", {})).toEqual({ surface: "shell", kind: "write" });
  expect(classifyToolCall("powershell", { command: "ls" })).toEqual({
    surface: "shell",
    kind: "write",
  });
});

test("the screen mode is read from what Freefall reports", () => {
  expect(screenModeFromResult([{ type: "text", text: '{"mode": "guide", "seq": 4}' }])).toBe(
    "guide",
  );
  expect(
    screenModeFromResult([
      { type: "image", data: "", mimeType: "image/jpeg" },
      { type: "text", text: '{"mode":"background"}' },
    ]),
  ).toBe("background");
  expect(screenModeFromResult([{ type: "text", text: '{"mode": "turbo"}' }])).toBeUndefined();
  expect(screenModeFromResult([{ type: "text", text: "not json" }])).toBeUndefined();
  expect(screenModeFromResult([{ type: "text", text: '"guide"' }])).toBeUndefined();
  expect(screenModeFromResult([])).toBeUndefined();
});

test("the fast screen tools start as a look; their inner Freefall calls carry the real decision", () => {
  for (const toolName of ["screen_do", "screen_task"]) {
    for (const mode of [undefined, "drive"] as const) {
      expect(classifyToolCall(toolName, { lines: ["click 1 2"] }, mode)).toEqual({
        surface: "screen",
        kind: "observe",
      });
    }
  }
});
