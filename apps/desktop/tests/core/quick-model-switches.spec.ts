import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  desktopShortcut,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
} from "../helpers/electron-app";

const provider = "switch-test";
const models = ["one", "two", "three"];
const pattern = (id: string) => `${provider}/${id}`;

for (const { action, initial, clicks, expected } of [
  { action: "enable two", initial: ["one"], clicks: ["two", "three"], expected: models },
  { action: "disable two", initial: models, clicks: ["two", "three"], expected: ["one"] },
  { action: "start with all enabled", initial: [], clicks: ["two", "three"], expected: ["one"] },
  {
    action: "keep a glob",
    initial: ["o*", "two"],
    clicks: ["three", "two"],
    expected: ["o*", "three"],
  },
  { action: "undo a switch", initial: ["one"], clicks: ["two", "two"], expected: ["one"] },
]) {
  test(`rapid model switches keep both choices: ${action}`, async () => {
    const userDataDir = await makeUserDataDir();
    const agentDir = join(userDataDir, "agent");
    const workspace = await makeWorkspace("quick-model-switches");
    await seedAgentDir(agentDir, {
      withOpenAiAuth: false,
      withDefaultModel: false,
      enabledModels: initial.map(pattern),
    });
    await writeFile(
      join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          [provider]: {
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:9/v1",
            apiKey: "unused",
            models: models.map((id) => ({ id, input: ["text"] })),
          },
        },
      }),
    );
    const harness = await launchDesktop(userDataDir, {
      agentDir,
      initialWorkspaces: [workspace],
      scrubProviderEnv: true,
      testMode: "background",
    });
    try {
      const window = await harness.firstWindow();
      const open = async (enabled: string[]) => {
        await window.keyboard.press(desktopShortcut(","));
        await window.getByRole("button", { name: "Models", exact: true }).click();
        for (const model of models) {
          const row = window.getByRole("switch", { name: `Enable ${pattern(model)}`, exact: true });
          await expect(row).toBeChecked({ checked: enabled.includes(model) });
        }
      };
      // Only "one" matches the fixture's glob. An empty list means all models.
      const visible = (patterns: string[]) =>
        patterns.length ? patterns.map((name) => (name === "o*" ? "one" : name)) : models;
      await open(visible(initial));
      // Both clicks run before the first reply can reach the renderer.
      const immediate = await window
        .getByTestId("settings-model-list")
        .evaluate((list, patterns) => {
          for (const name of patterns) {
            const row = list.querySelector<HTMLInputElement>(`[aria-label="Enable ${name}"]`);
            if (!row || row.disabled) throw new Error(`Cannot switch ${name}`);
            row.click();
          }
          return [...list.querySelectorAll<HTMLInputElement>("input:checked")]
            .map((row) => row.getAttribute("aria-label"))
            .sort();
        }, clicks.map(pattern));
      // Changing views goes through the same main-process queue after the saves.
      await window.getByRole("button", { name: "Back to app", exact: true }).click();
      await expect(window.getByTestId("settings-surface")).toBeHidden();
      const saved = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")) as {
        enabledModels?: string[];
      };
      expect(saved.enabledModels).toEqual(expected.map(pattern));
      expect(immediate).toEqual(
        visible(expected)
          .map((name) => `Enable ${pattern(name)}`)
          .sort(),
      );
      await open(visible(expected));
      if (expected.length === 1 || expected.includes("o*")) {
        await expect(
          window.getByRole("switch", { name: `Enable ${pattern("one")}` }),
        ).toBeDisabled();
      }
    } finally {
      await harness.close();
    }
  });
}
