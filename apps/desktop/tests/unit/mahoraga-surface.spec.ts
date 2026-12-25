import { expect, test } from "@playwright/test";
import { classifyBash, classifyToolCall } from "../../electron/mahoraga/surface";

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

test("a tool nobody has classified counts as a shell write", () => {
  expect(classifyToolCall("some_new_tool", {})).toEqual({ surface: "shell", kind: "write" });
});
