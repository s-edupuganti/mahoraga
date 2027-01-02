import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { createNamedThread, selectSession } from "../helpers/electron-app";
import { scriptedApp } from "../helpers/scripted-app";

const thread = "Separate script and shell steps";
const copy = "cp -f source.txt receipt.txt";
const missing = "cat missing.txt";

async function expectSteps(window: Page) {
  const transcript = window.getByTestId("transcript");
  await expect(transcript).toContainText("Finished both.");
  const shell = transcript.locator('.timeline-tool[data-surface="shell"]');
  await expect(shell).toHaveCount(2);
  const ran = shell.filter({ hasText: copy });
  await expect(ran.locator(".timeline-tool__meta-inline")).toHaveText(/done$/);
  await expect(ran.locator('[data-undo-mark="May overwrite files"]')).toBeVisible();
  await expect(
    shell.filter({ hasText: missing }).locator(".timeline-tool__meta-inline"),
  ).toHaveText(/failed$/);
}

test("a model step and the first step of a script each keep their own row and log entry", async () => {
  const app = await scriptedApp("inner-step-ids", ({ messages, toolNames }) => {
    if (!toolNames.includes("codemode")) return { text: "Thread title" };
    if (messages.at(-1)?.role === "tool") return { text: "Finished both." };
    return {
      id: "script",
      tool: "codemode",
      args: { code: `try { await tools.bash({command: "${missing}"}) } catch {}` },
      // Pi will also call the step inside the script "script/1".
      further: [{ id: "script/1", tool: "bash", args: { command: copy } }],
    };
  });
  const settings = join(app.userDataDir, "agent", "settings.json");
  await writeFile(
    settings,
    JSON.stringify({
      ...(JSON.parse(await readFile(settings, "utf8")) as object),
      defaultTools: ["+codemode"],
    }),
  );
  await writeFile(join(app.workspace, "source.txt"), "copied\n");
  let harness = await app.launch("write");
  try {
    let window = await harness.firstWindow();
    await createNamedThread(window, thread);
    const composer = window.getByTestId("composer");
    await composer.fill("Copy the file and check the missing file in a script.");
    await composer.press("Enter");
    await expect(window.getByTestId("transcript")).toContainText("Finished both.");
    expect(await readFile(join(app.workspace, "receipt.txt"), "utf8")).toBe("copied\n");
    await expectSteps(window);

    const logs = join(app.userDataDir, "logs");
    await expect
      .poll(async () => {
        const files = await Promise.all(
          (await readdir(logs)).map((name) => readFile(join(logs, name), "utf8")),
        );
        return [
          ...files.join("\n").matchAll(/ step\.finished .*call=(\S+) tool=bash .*ok=(true|false)/g),
        ]
          .map(([, id, ok]) => ({ id, ok: ok === "true" }))
          .sort((a, b) => Number(a.ok) - Number(b.ok));
      })
      .toEqual([
        { id: "script/1", ok: false },
        { id: expect.not.stringMatching(/^script\//), ok: true },
      ]);

    await harness.close();
    harness = await app.launch("write");
    window = await harness.firstWindow();
    await selectSession(window, thread);
    await expectSteps(window);
  } finally {
    await harness.close();
    await app.server.close();
  }
});
