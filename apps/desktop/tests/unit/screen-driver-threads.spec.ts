import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { createMahoragaExtension } from "../../electron/mahoraga/extension";
import { openScreenThread, type ScreenThread } from "../helpers/screen-thread";
import { endAll, standInHelper, stepsDone, stillRunning } from "../helpers/stand-in-screen-driver";

test.skip(process.platform === "win32", "the screen driver is a macOS program");

test("two built-in screen sessions take turns and look again before acting", async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "screen-turns-")));
  const helper = standInHelper(folder);
  // Share the hold as in the app. Each Pi session starts its own stand-in through MCP.
  const shared = createMahoragaExtension({
    stopped: { found: () => undefined, working: () => undefined },
    settings: () => ({ defaultLevel: "drive", shellFirst: true }),
    ownFolders: { app: folder, agent: join(folder, "agent") },
    screen: { subscribe: () => () => undefined },
  });
  const threads: ScreenThread[] = [];
  const receipts: string[] = [];
  const open = async (name: string) => {
    const thread = await openScreenThread(join(folder, name), helper, async (pi) => {
      await shared(pi);
      // Pi emits tool_result for the driver's replies, but not for steps held back.
      pi.on("tool_result", ({ content }) => {
        for (const part of content) {
          if (part.type === "text") receipts.push(`${name}: ${part.text}`);
        }
      });
    });
    threads.push(thread);
    await thread.use("start_session", "list_windows");
    expect(thread.results().at(-1)).toBe("list_windows is done");
    return thread;
  };
  try {
    const first = await open("first");
    const second = await open("second");
    receipts.length = 0;
    const batch = first.use("run_steps");
    try {
      await expect.poll(() => stepsDone(folder), { timeout: 20_000 }).toBeGreaterThan(0);
      await second.use("list_windows", "bring_to_front");
      expect(second.results().at(-1)).toContain("another thread is using the screen");
      expect(receipts).toEqual(["second: list_windows is done"]);
    } finally {
      writeFileSync(join(folder, "finish"), "");
      await batch;
    }
    expect(first.results().at(-1)).toBe("run_steps is done");

    // A look taken before the batch finished cannot be used after it.
    await second.use("bring_to_front");
    expect(second.results().at(-1)).toContain("Take a new look");
    await second.use("list_windows", "bring_to_front");
    expect(second.results().at(-1)).toBe("bring_to_front is done");

    await first.use("type_text");
    expect(first.results().at(-1)).toContain("Take a new look");
    await first.use("get_window_state", "type_text");
    expect(receipts).toEqual([
      "second: list_windows is done",
      "first: run_steps is done",
      "second: list_windows is done",
      "second: bring_to_front is done",
      "first: get_window_state is done",
      "first: type_text is done",
    ]);
  } finally {
    try {
      await Promise.all(threads.map((thread) => thread.close()));
      await expect.poll(() => stillRunning(folder), { timeout: 20_000 }).toEqual([]);
    } finally {
      endAll(folder);
    }
  }
  rmSync(folder, { recursive: true, force: true });
});
