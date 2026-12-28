import { expect, test } from "@playwright/test";
import { editRowLabel, isWriteTool } from "../../src/features/conversation/write-tool";

test("a tool changes files only when a whole word in its name says so", () => {
  for (const name of ["edit", "write", "MultiEdit", "apply_patch", "mcp__fs__write_file"]) {
    expect(isWriteTool(name), name).toBe(true);
  }
  for (const name of ["read", "bash", "mcp__crm__credit_lookup", "underwriter", "dispatch"]) {
    expect(isWriteTool(name), name).toBe(false);
  }
});

test("a row says Edited only once the file was changed", () => {
  const label = (status: "running" | "success" | "error", toolName = "edit") =>
    editRowLabel({ toolName, input: { path: "/work/app/src/a.ts" }, status });
  expect(label("success")).toBe("Edited app/src/a.ts");
  expect(label("running")).toBe("Edit app/src/a.ts");
  expect(label("error")).toBe("Edit app/src/a.ts");
  expect(label("success", "mcp__crm__credit_lookup")).toBeUndefined();
});
