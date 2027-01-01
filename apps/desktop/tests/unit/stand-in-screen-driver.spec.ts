import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { endAll } from "../helpers/stand-in-screen-driver";

/** Ends the drivers of a folder, while macOS answers every end with this error. */
function endWith(code: string): readonly number[] {
  const folder = mkdtempSync(join(tmpdir(), "stand-in-end-"));
  const asked: number[] = [];
  const kill = process.kill;
  writeFileSync(join(folder, "drivers"), "101 102\n");
  process.kill = (pid, signal) => {
    if (signal === 0) return true;
    asked.push(pid);
    throw Object.assign(new Error(`kill ${code}`), { code });
  };
  try {
    endAll(folder);
    return asked;
  } finally {
    process.kill = kill;
    rmSync(folder, { recursive: true });
  }
}

test("a driver that ends by itself just before the clean-up ends it is no error", () => {
  expect(endWith("ESRCH")).toEqual([101, 102]);
});

test("a driver that the clean-up may not end is an error", () => {
  expect(() => endWith("EPERM")).toThrow("kill EPERM");
});
