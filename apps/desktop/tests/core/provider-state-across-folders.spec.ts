import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  createNamedThread,
  desktopShortcut,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  waitForWorkspaceByPath,
} from "../helpers/electron-app";
import { startScriptedOpenAiServer } from "../helpers/scripted-openai-server";

test("removing and adding a provider key updates both open folders and their models", async () => {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const folders = [await makeWorkspace("account-a"), await makeWorkspace("account-b")] as const;
  await seedAgentDir(agentDir);
  const server = await startScriptedOpenAiServer(() => ({ text: "OK" }), { apiKey: "fixture-key" });
  try {
    await writeFile(
      join(agentDir, "models.json"),
      JSON.stringify({ providers: { openai: { baseUrl: server.baseUrl } } }),
    );
    const harness = await launchDesktop(userDataDir, {
      agentDir,
      initialWorkspaces: [...folders],
      scrubProviderEnv: true,
      testMode: "background",
    });
    try {
      const window = await harness.firstWindow();
      const a = await waitForWorkspaceByPath(window, folders[0]);
      const b = await waitForWorkspaceByPath(window, folders[1]);
      const expectConnection = async (connected: boolean) => {
        // Inspect both catalogs before selecting the other folder could refresh it.
        const state = await getDesktopState(window);
        for (const { id } of [a, b]) {
          const runtime = state.runtimeByWorkspace[id];
          expect(runtime?.providers.find((p) => p.id === "openai")?.hasAuth).toBe(connected);
          expect(runtime?.models.some((m) => m.providerId === "openai" && m.available)).toBe(
            connected,
          );
        }
      };
      await window.keyboard.press(desktopShortcut(","));
      await window.getByRole("button", { name: "Providers", exact: true }).click();
      const folder = window.getByRole("combobox", { name: "Workspace" });
      const row = window.locator(".settings-row", {
        has: window.locator(".settings-row__title", { hasText: /^OpenAI$/ }),
      });
      const dialog = window.getByTestId("provider-api-key-dialog");
      const manage = row.getByRole("button", { name: "Manage" });
      const add = row.getByRole("button", { name: "Set API key" });
      await folder.selectOption(a.id);
      await expectConnection(true);
      await manage.click();
      await dialog.getByRole("button", { name: "Remove saved key" }).click();
      await expect(dialog).toHaveCount(0);
      await expectConnection(false);

      await folder.selectOption(b.id);
      await window.getByLabel("Search providers").fill("openai");
      await add.click();
      await dialog.getByLabel("OpenAI API key").fill("fixture-key");
      await dialog.getByRole("button", { name: "Set API key" }).click();
      await expect(dialog).toHaveCount(0);
      await expectConnection(true);
      await folder.selectOption(a.id);
      await expect(manage).toBeVisible();
    } finally {
      await harness.close();
    }
  } finally {
    await server.close();
  }
});

for (const kind of ["skills", "extensions"] as const) {
  test(`shared ${kind} follow both folders while local switches stay separate`, async () => {
    const userDataDir = await makeUserDataDir();
    const agentDir = join(userDataDir, "agent");
    const folders = [await makeWorkspace("switch-a"), await makeWorkspace("switch-b")] as const;
    await seedAgentDir(agentDir);
    const add = async (parent: string, name: string) => {
      const path =
        kind === "skills"
          ? join(parent, "skills", name, "SKILL.md")
          : join(parent, "extensions", `${name}.ts`);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(
        path,
        kind === "skills"
          ? `---\nname: ${name}\ndescription: A skill\n---\n`
          : "export default () => {};\n",
      );
    };
    await add(agentDir, "one");
    await add(agentDir, "two");
    for (const folder of folders) await add(join(folder, ".pi"), "local");

    const harness = await launchDesktop(userDataDir, {
      agentDir,
      initialWorkspaces: [...folders],
      scrubProviderEnv: true,
      testMode: "background",
    });
    try {
      const window = await harness.firstWindow();
      const a = await waitForWorkspaceByPath(window, folders[0]);
      const b = await waitForWorkspaceByPath(window, folders[1]);
      await createNamedThread(window, "Thread B", { workspaceName: b.name });
      await createNamedThread(window, "Thread A", { workspaceName: a.name });
      await window.keyboard.press(desktopShortcut(","));
      await window.getByRole("button", { name: "Skills and extensions", exact: true }).click();
      await window.getByRole("tab", { name: kind === "skills" ? /Skills/ : /Extensions/ }).click();
      const folder = window.getByRole("combobox", { name: "Workspace" });
      const list = window.getByTestId(`${kind}-list`);
      const one = list.getByRole("switch", { name: /^Enable one$/i });
      const two = list.getByRole("switch", { name: /^Enable two$/i });
      const local = list.getByRole("switch", { name: /^Enable local$/i });

      await folder.selectOption(a.id);
      await expect(local).toBeChecked();
      await local.click();
      await expect(local).not.toBeChecked();
      await expect(one).toBeChecked();
      await one.click();
      await expect(one).not.toBeChecked();
      await folder.selectOption(b.id);
      await expect(local).toBeChecked();
      await expect(one).not.toBeChecked();
      await expect(two).toBeChecked();
      await two.click();
      await expect(two).not.toBeChecked();
      await expect(one).not.toBeChecked();
      await expect(local).toBeChecked();
      await folder.selectOption(a.id);
      await expect(two).not.toBeChecked();
      await expect(one).not.toBeChecked();
      await expect(local).not.toBeChecked();
    } finally {
      await harness.close();
    }
  });
}
