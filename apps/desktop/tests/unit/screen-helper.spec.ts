import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";

test.skip(process.platform !== "darwin", "the screen helper is a macOS program");

const RESOURCES = resolve(__dirname, "../../resources");

test("without a driver beside it the helper ends with a reason, and it takes no other words", () => {
  test.setTimeout(180_000);
  const compiler = spawnSync("xcrun", ["--find", "swiftc"], { timeout: 20_000 });
  test.skip(compiler.status !== 0, "swiftc is not available");
  const folder = mkdtempSync(join(tmpdir(), "screen-helper-"));
  try {
    const contents = join(folder, "Mahoraga Screen.app", "Contents");
    const helper = join(contents, "MacOS", "mahoraga-screen");
    mkdirSync(join(contents, "MacOS"), { recursive: true });
    copyFileSync(join(RESOURCES, "screen-helper.Info.plist"), join(contents, "Info.plist"));
    const built = spawnSync(
      "xcrun",
      [
        "swiftc",
        join(RESOURCES, "screen-helper.swift"),
        "-module-cache-path",
        join(folder, "module-cache"),
        "-o",
        helper,
      ],
      { encoding: "utf8", timeout: 150_000 },
    );
    expect(built.status, built.stderr).toBe(0);
    const run = (...args: string[]) => {
      const { status, stderr } = spawnSync(helper, args, {
        encoding: "utf8",
        input: "",
        timeout: 10_000,
        killSignal: "SIGKILL",
      });
      return { status, stderr };
    };
    expect(run("mcp")).toEqual({
      status: 71,
      stderr: "mahoraga-screen: could not start the driver: No such file or directory\n",
    });
    const usage = {
      status: 64,
      stderr: "mahoraga-screen: usage: mahoraga-screen mcp | request control | request screen\n",
    };
    for (const args of [[], ["other"], ["request"], ["mcp", "--socket", "/tmp/one"]]) {
      expect(run(...args), args.join(" ")).toEqual(usage);
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
