import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { createNamedThread, selectSession } from "../helpers/electron-app";
import { scriptedApp } from "../helpers/scripted-app";

const ARTIFACTS = resolve(__dirname, "../../../../.artifacts/stopped-question");
const THREAD = "Stopped steps";
const COMMANDS: Readonly<Record<string, string>> = {
  "Publish it.": "git push",
  "Delete the draft and wait.": "rm draft.txt && sleep 60",
  "Delete the old notes.": "rm old-notes.txt",
  "Publish it at the end.": "git push --tags",
};
const [WAITING, RUNNING, REFUSED, QUITTING] = Object.keys(COMMANDS) as [
  string,
  string,
  string,
  string,
];

test("a step stopped at its question is shown and logged as not run, one stopped while it ran is not", async () => {
  test.skip(process.platform === "win32", "Uses POSIX commands");
  test.setTimeout(120_000);
  const app = await scriptedApp("stopped-question", ({ messages, toolNames }) => {
    if (!toolNames.includes("bash")) return { text: "Thread title" };
    if (messages.at(-1)?.role === "tool") return { text: "All right." };
    const asked =
      messages
        .filter(({ role }) => role === "user")
        .at(-1)
        ?.content.trim() ?? "";
    return { tool: "bash", args: { command: COMMANDS[asked] ?? "true" } };
  });
  const [notes, draft] = ["old-notes.txt", "draft.txt"].map((name) =>
    join(app.workspace, name),
  ) as [string, string];
  await writeFile(notes, "old\n");
  await writeFile(draft, "draft\n");
  const rowsOf = (window: Page) => window.getByTestId("transcript").locator(".timeline-tool");
  const expectNotRun = async (window: Page, index: number) => {
    const row = rowsOf(window).nth(index);
    await expect(row.locator(".timeline-tool__meta-inline")).toHaveText("shellbash · Not run");
    await expect(row.locator(".timeline-tool__detail")).toHaveText(
      "The run ended before the question was answered.",
    );
    await expect(row.locator("[data-undo-mark]")).toHaveCount(0);
  };
  const expectRows = async (window: Page) => {
    await expectNotRun(window, 0);
    const [ran, refused] = [rowsOf(window).nth(1), rowsOf(window).nth(2)];
    await expect(ran.locator('[data-undo-mark="Deletes files"]')).toBeVisible();
    await expect(ran.locator(".timeline-tool__meta-inline")).toHaveText(/failed$/);
    await expect(refused.locator(".timeline-tool__meta-inline")).toHaveText(
      "shellbash · You said no",
    );
  };
  const decisions = async () => {
    const logs = join(app.userDataDir, "logs");
    const files = await Promise.all(
      (await readdir(logs)).sort().map((name) => readFile(join(logs, name), "utf8")),
    );
    return [...files.join("").matchAll(/ step\.finished .*decision=(\S+) ok=false/g)].map(
      ([, decision]) => decision,
    );
  };

  let harness = await app.launch("write");
  try {
    let window = await harness.firstWindow();
    await createNamedThread(window, THREAD);
    const dialog = window.getByTestId("extension-dialog");
    const stop = window.getByRole("button", { name: "Stop run", exact: true });
    const send = async (text: string) => {
      await window.getByTestId("composer").fill(text);
      await window.getByTestId("composer").press("Enter");
    };

    await send(WAITING);
    await expect(dialog).toContainText("git push");
    // The question covers the Stop of this window. The small bar over other apps makes this call.
    await window.evaluate(async () => {
      const app = globalThis.window.piApp!;
      const { selectedWorkspaceId: workspaceId, selectedSessionId: sessionId } =
        await app.getState();
      await app.cancelCurrentRun({ workspaceId, sessionId });
    });
    await expect(dialog).toHaveCount(0);
    await expect(stop).toHaveCount(0);

    await send(RUNNING);
    await dialog.getByTestId("extension-dialog-confirm").click();
    await expect.poll(() => existsSync(draft)).toBe(false);
    await stop.click();
    await expect(stop).toHaveCount(0);

    await send(REFUSED);
    await dialog.getByTestId("extension-dialog-cancel").click();
    await expect(window.getByTestId("transcript")).toContainText("All right.");
    expect(existsSync(notes)).toBe(true);

    await expectRows(window);
    await window.screenshot({ path: join(ARTIFACTS, "live.png") });
    await expect.poll(decisions).toEqual(["not-run", "allowed", "refused"]);

    await test.step("quitting under a question says the same", async () => {
      await send(QUITTING);
      await expect(dialog).toContainText("git push --tags");
      await harness.close();
      harness = await app.launch("write");
      window = await harness.firstWindow();
      await selectSession(window, THREAD);
      await expectRows(window);
      await expectNotRun(window, 3);
      await window.screenshot({ path: join(ARTIFACTS, "reopened.png") });
      expect(await decisions()).not.toContain("blocked");
      expect((await decisions()).filter((decision) => decision === "allowed")).toHaveLength(1);
    });
  } finally {
    await harness.close();
    await app.server.close();
  }
});
