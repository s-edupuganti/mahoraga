import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { desktopIpc } from "../../contracts/ipc";
import { LOCALE_STORAGE_KEY } from "../../src/i18n/preference";
import {
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  stubNextOpenDialog,
} from "../helpers/electron-app";

const pages = {
  openai: "https://platform.openai.com/api-keys",
  google: "https://aistudio.google.com/apikey",
  openrouter: "https://openrouter.ai/settings/keys",
  anthropic: "https://platform.claude.com/keys/api-keys",
};

test("Setup explains API keys and opens only the chosen provider's key page", async () => {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("setup-provider-key");
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: { HOME: userDataDir, MAHORAGA_SETUP: "1" },
  });
  try {
    const window = await harness.firstWindow();
    const setup = window.getByTestId("setup");
    const form = setup.locator("form");
    const key = form.locator("input[type=password]");
    // Neither the browser nor a provider should be reached, even if the link submits by mistake.
    const main = await harness.electronApp.evaluateHandle(({ ipcMain, shell }, channel) => {
      const seen = { urls: [] as string[], submissions: 0, fail: false };
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, () => {
        seen.submissions++;
        throw new Error("Unexpected submission");
      });
      shell.openExternal = async (url: string) => {
        seen.urls.push(url);
        if (seen.fail) throw new Error("No browser");
      };
      return seen;
    }, desktopIpc.connectProvider);
    await expect(key).toBeDisabled();
    await expect(form.getByRole("link")).toHaveCount(0);
    await stubNextOpenDialog(harness, [workspace]);
    await setup.getByRole("button", { name: "Choose folder" }).click();
    await expect(key).toBeEnabled();

    const opened: string[] = [];
    for (const [locale, explanation, cost, label] of [
      ["en", "An API key is a secret code", "Your provider may charge", /^Get a key from /],
      ["zh-CN", "API 密钥是一串保密的代码", "提供商可能会收费", /获取密钥$/],
    ] as const) {
      await window.evaluate(
        ({ storageKey, value }) => {
          localStorage.setItem(storageKey, value);
          globalThis.window.dispatchEvent(
            new StorageEvent("storage", { key: storageKey, newValue: value }),
          );
        },
        { storageKey: LOCALE_STORAGE_KEY, value: locale },
      );
      await expect(setup.getByText(explanation)).toBeVisible();
      await expect(setup.getByText(cost)).toBeVisible();
      const link = form.getByRole("link", { name: label });
      const provider = form.getByRole("combobox");
      for (const [id, url] of Object.entries(pages)) {
        await provider.selectOption(id);
        const name = await provider.locator("option:checked").innerText();
        await expect(link).toContainText(name);
        await expect(link).toHaveAttribute("href", url);
        await key.press("Tab");
        await expect(link).toBeFocused();
        await window.keyboard.press("Enter");
        opened.push(url);
        await expect.poll(() => main.evaluate((seen) => seen.urls)).toEqual(opened);
        await expect(key).toBeVisible();
      }
    }

    await key.fill("only-in-the-form");
    await main.evaluate((seen) => {
      seen.fail = true;
    });
    await form.getByRole("link").click();
    await expect(form.getByRole("alert")).toContainText(pages.anthropic);
    await expect(key).toHaveValue("only-in-the-form");
    await main.evaluate((seen) => {
      seen.fail = false;
    });
    await form.getByRole("link").click();
    await expect(form.getByRole("alert")).toHaveCount(0);
    await expect
      .poll(() => main.evaluate((seen) => seen.urls))
      .toEqual([...opened, pages.anthropic, pages.anthropic]);
    expect(await main.evaluate((seen) => seen.submissions)).toBe(0);
  } finally {
    await harness.close();
  }
});
