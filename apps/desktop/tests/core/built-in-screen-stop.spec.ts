import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { builtInScreenToolName } from "../../contracts/screen-driver-tools";
import { createNamedThread } from "../helpers/electron-app";
import { scriptedApp } from "../helpers/scripted-app";
import type { ScriptedChatRequest, ScriptedReply } from "../helpers/scripted-openai-server";
import {
  driversStarted,
  endAll,
  standInHelper,
  stepsDone,
  stillRunning,
} from "../helpers/stand-in-screen-driver";

const PICTURE = resolve(__dirname, "../../../../.artifacts/mahoraga/built-in-screen-stopped.png");
const tool = (name: string, args: Readonly<Record<string, unknown>> = {}): ScriptedReply => ({
  tool: builtInScreenToolName(name),
  args,
});
const REPLIES: readonly ScriptedReply[] = [
  { text: "Hello." },
  tool("start_session"),
  tool("run_steps", { pid: 7, window_id: 8, steps: [{ tool: "click", args: { x: 1, y: 2 } }] }),
  tool("list_windows"),
  { text: "Looked again." },
];

test.skip(process.platform === "win32", "the screen driver is a macOS program");

test("Stop ends a batch of the built-in driver, and the thread says that it may have acted", async () => {
  test.setTimeout(120_000);
  const folder = await realpath(await mkdtemp(join(tmpdir(), "built-in-screen-")));
  let asked = 0;
  const { launch, server } = await scriptedApp(
    "built-in-screen",
    (request: ScriptedChatRequest): ScriptedReply =>
      request.toolNames.includes("bash")
        ? (REPLIES[asked++] ?? { text: "Done." })
        : { text: "Thread title" },
  );
  const app = await launch("drive", {
    MAHORAGA_SCREEN_DRIVER: "builtin",
    MAHORAGA_SCREEN_HELPER_PATH: standInHelper(folder),
  });
  try {
    const window = await app.firstWindow();
    await createNamedThread(window, "Screen thread");
    const transcript = window.getByTestId("transcript");
    const composer = window.getByTestId("composer");
    const send = async (words: string) => {
      await composer.fill(words);
      await composer.press("Enter");
    };
    await send("Hello");
    await expect(transcript).toContainText("Hello.");
    expect(driversStarted(folder)).toEqual([]);

    await send("Click through the form");
    await expect.poll(() => stepsDone(folder), { timeout: 30_000 }).toBeGreaterThan(0);
    // Mahoraga has shrunk to its small bar by then, so that is where a person presses Stop.
    const bar = window.getByTestId("screen-bar");
    await bar.getByRole("button", { name: "Stop", exact: true }).click();
    await expect.poll(() => stillRunning(folder), { timeout: 20_000 }).toEqual([]);
    const batch = transcript.locator(".timeline-tool").nth(1);
    await expect(batch.locator("[data-undo-mark]")).toHaveCount(1);
    await expect(batch.locator(".timeline-tool__detail")).toContainText("it may have acted");
    await expect(batch).toHaveClass(/timeline-tool--unclear/);
    await expect(batch).not.toHaveClass(/timeline-tool--error/);
    await window.screenshot({ path: PICTURE });

    await send("Go on");
    await expect(transcript).toContainText("Looked again.");
    await expect(transcript).toContainText("Listed the open windows");
    expect(driversStarted(folder)).toHaveLength(2);
  } finally {
    await app.close();
    await server.close();
    endAll(folder);
  }
  expect(stillRunning(folder)).toEqual([]);
  await rm(folder, { recursive: true });
});
