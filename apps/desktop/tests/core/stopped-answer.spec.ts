import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { LOCALE_STORAGE_KEY } from "../../src/i18n/preference";
import { createNamedThread, selectSession, type DesktopHarness } from "../helpers/electron-app";
import { scriptedApp } from "../helpers/scripted-app";
import type { ScriptedReply } from "../helpers/scripted-openai-server";

const THREAD = "Stopped thread";
const HALF = "This is the first half of";
const LINE = "The answer was stopped here.";

const transcriptOf = (window: Page) => window.getByTestId("transcript");
const lineIn = (window: Page) => window.getByTestId("timeline-stopped-answer");

/** An open thread whose model gives these replies, and then none any more. */
async function openThread(replies: readonly ScriptedReply[]) {
  let asked = 0;
  const made = await scriptedApp("stopped-answer", ({ toolNames }) => {
    if (!toolNames.includes("bash")) return { text: THREAD };
    return replies[asked++] ?? new Promise<never>(() => {});
  });
  // Pi waits long enough to be stopped before it asks again, however busy the computer is.
  await writeFile(
    join(made.userDataDir, "agent", "settings.json"),
    JSON.stringify({
      defaultProvider: "scripted-test",
      defaultModel: "scripted",
      retry: { maxRetries: 2, baseDelayMs: 600_000 },
    }),
  );
  let app: DesktopHarness = await made.launch("drive");
  let window = await app.firstWindow();
  await createNamedThread(window, THREAD);
  return {
    window: () => window,
    isAsked: (times: number) => expect.poll(() => asked).toBe(times),
    send: async (words: string) => {
      await window.getByTestId("composer").fill(words);
      await window.getByTestId("composer").press("Enter");
    },
    stop: async () => {
      await window.getByRole("button", { name: "Stop run" }).click();
      await expect(window.getByRole("button", { name: "Stop run" })).toHaveCount(0);
    },
    restart: async () => {
      await app.close();
      app = await made.launch("drive");
      window = await app.firstWindow();
      await selectSession(window, THREAD);
    },
    close: async () => {
      await app.close();
      await made.server.close();
    },
  };
}

/** These stand below each other in this order. */
async function readsDown(window: Page, words: readonly string[]) {
  const inOrder = new RegExp(words.map((each) => each.replace(/[.]/g, "\\.")).join("[\\s\\S]*"));
  await expect(transcriptOf(window)).toContainText(inOrder);
}

test("an answer that was stopped says so in one line, which stays there as the thread goes on", async () => {
  test.setTimeout(120_000);
  const thread = await openThread([{ text: HALF, goesOn: true }, { text: "A whole answer." }]);
  try {
    await thread.send("Write it");
    await expect(transcriptOf(thread.window())).toContainText(HALF);
    await expect(lineIn(thread.window())).toHaveCount(0);
    await thread.stop();
    await expect(lineIn(thread.window())).toHaveText(LINE);
    await thread.send("Go on");
    const all = [HALF, LINE, "Go on", "A whole answer."];
    await readsDown(thread.window(), all);
    await expect(lineIn(thread.window())).toHaveCount(1);

    await thread.restart();
    await readsDown(thread.window(), all);
    await expect(lineIn(thread.window())).toHaveCount(1);

    await thread.window().evaluate((key) => localStorage.setItem(key, "zh-CN"), LOCALE_STORAGE_KEY);
    await thread.window().reload();
    await expect(lineIn(thread.window())).toHaveText("回答已在此处停止。");
  } finally {
    await thread.close();
  }
});

test("an answer that was stopped before its first word says so under the message", async () => {
  test.setTimeout(120_000);
  const thread = await openThread([]);
  try {
    await thread.send("Write it");
    await thread.isAsked(1);
    await thread.stop();
    for (const again of [false, true]) {
      if (again) await thread.restart();
      await readsDown(thread.window(), ["Write it", LINE]);
      await expect(lineIn(thread.window())).toHaveCount(1);
      await expect(thread.window().getByTestId("timeline-unanswered")).toHaveCount(0);
      await expect(thread.window().getByTestId("timeline-turn-marker")).toHaveCount(0);
    }
  } finally {
    await thread.close();
  }
});

test("a Stop while the model is about to be asked again leaves the line and no failure", async () => {
  test.setTimeout(120_000);
  const thread = await openThread([{ status: 500, error: { message: "It broke." } }]);
  try {
    await thread.send("Write it");
    await expect(thread.window().getByTestId("model-retrying")).toBeVisible();
    await thread.stop();
    for (const again of [false, true]) {
      if (again) await thread.restart();
      await expect(lineIn(thread.window())).toHaveText(LINE);
      await expect(thread.window().getByTestId("model-retrying")).toHaveCount(0);
      await expect(thread.window().getByTestId("model-failure")).toHaveCount(0);
    }
  } finally {
    await thread.close();
  }
});

test("a step that was stopped says so itself, and an answer that failed has no such line", async () => {
  test.setTimeout(120_000);
  const thread = await openThread([
    { tool: "bash", args: { command: "echo begun; sleep 50" } },
    { status: 401, error: { message: "Wrong key." } },
  ]);
  try {
    await thread.send("Run it");
    await expect(transcriptOf(thread.window())).toContainText("bash · running");
    await thread.stop();
    await expect(transcriptOf(thread.window())).toContainText("bash · failed");
    await thread.send("Go on");
    for (const again of [false, true]) {
      if (again) await thread.restart();
      await expect(thread.window().getByTestId("model-failure")).toBeVisible();
      await expect(lineIn(thread.window())).toHaveCount(0);
    }
  } finally {
    await thread.close();
  }
});
