import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import {
  createNamedThread,
  desktopShortcut,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  selectSession,
} from "../helpers/electron-app";
import { startChatGptAccountServer } from "../helpers/chatgpt-account-server";

const SCREENSHOT = resolve(__dirname, "../../../../.artifacts/mahoraga/model-refused.png");

async function launchSignedIn(options: {
  readonly defaultModel: string;
  readonly listed: readonly string[];
  readonly refused: readonly string[];
}) {
  const server = await startChatGptAccountServer(options);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("model-refused");
  await seedAgentDir(agentDir, { withOpenAiAuth: false });
  await writeFile(
    join(agentDir, "auth.json"),
    JSON.stringify({
      openai: {
        type: "oauth",
        access: "test-access",
        refresh: "test-refresh",
        expires: Date.now() + 86_400_000,
        clientId: "test-client",
      },
    }),
  );
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({ providers: { openai: { baseUrl: server.baseUrl } } }),
  );
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({ defaultProvider: "openai", defaultModel: options.defaultModel }),
  );
  const launch = () =>
    launchDesktop(userDataDir, {
      agentDir,
      initialWorkspaces: [workspace],
      scrubProviderEnv: true,
      testMode: "background",
    });
  return { server, launch };
}

test("a model OpenAI refuses is explained, replaced as the default, and one click sends again", async () => {
  test.setTimeout(90_000);
  const { server, launch } = await launchSignedIn({
    defaultModel: "gpt-5.5",
    listed: ["gpt-5.5", "gpt-5.6-sol", "gpt-6-astra"],
    refused: ["gpt-5.5"],
  });
  let harness = await launch();
  try {
    let window = await harness.firstWindow();
    await createNamedThread(window, "Another thread");
    await createNamedThread(window, "First message");
    const badge = window.locator(".composer__bar .model-selector__badge").first();
    await expect(badge).toHaveText("OpenAI · GPT-5.5");
    const composer = window.getByTestId("composer");
    await composer.fill("What is in this folder?");
    await composer.press("Enter");

    const sentence = "OpenAI says your ChatGPT sign-in cannot use GPT-5.5.";
    const failure = window.getByTestId("model-failure");
    const notice = window.getByTestId("model-refused-notice");
    const transcript = window.getByTestId("transcript");
    await expect(failure).toContainText(sentence);
    await expect(window.getByText(sentence)).toHaveCount(1);
    await expect(window.locator("body")).not.toContainText("invalid_request_error");
    await expect(window.getByTestId("composer-error-banner")).toHaveCount(0);
    const settings = async () => (await getDesktopState(window)).globalModelSettings;
    await expect.poll(async () => (await settings()).defaultModelId).toBe("gpt-6-astra");

    // A thread with this model that was not answered yet says it above the message box.
    await selectSession(window, "Another thread");
    await expect(notice).toContainText(sentence);
    await notice.getByRole("button", { name: "Switch to GPT-6 Astra", exact: true }).click();
    await expect(badge).toHaveText("OpenAI · GPT-6 Astra");
    await expect(notice).toHaveCount(0);
    await selectSession(window, "First message");

    await composer.fill("My next question");
    await expect
      .poll(async () => (await getDesktopState(window)).composerDraft)
      .toBe("My next question");
    const resend = failure.getByRole("button", { name: "Switch to GPT-6 Astra and send again" });
    await expect(resend).toBeVisible();
    await window.screenshot({ path: SCREENSHOT });
    await resend.click();

    await expect(transcript).toContainText("Answer from gpt-6-astra");
    await expect(failure).toHaveCount(0);
    await expect(notice).toHaveCount(0);
    await expect(badge).toHaveText("OpenAI · GPT-6 Astra");
    await expect(composer).toHaveValue("My next question");
    const answered = server.asked.filter((request) => request.model === "gpt-6-astra");
    expect(answered.some((request) => request.prompt.includes("What is in this folder?"))).toBe(
      true,
    );

    await badge.click();
    const picker = window.locator(".composer__bar .model-selector__dropdown");
    await expect(picker.getByRole("button", { name: "OpenAI · GPT-5.6 Sol" })).toBeVisible();
    await expect(picker.getByRole("button", { name: "OpenAI · GPT-5.5" })).toHaveCount(0);

    await harness.close();
    harness = await launch();
    window = await harness.firstWindow();
    await window.keyboard.press(desktopShortcut(","));
    await window.getByRole("button", { name: "Models", exact: true }).click();
    await expect(window.getByTestId("settings-not-offered-model-list")).toContainText("GPT-5.5");
    await expect(window.getByTestId("settings-model-list")).not.toContainText("GPT-5.5");
  } finally {
    await harness.close();
    await server.close();
  }
});

test("the picker shows only the models OpenAI lists for the ChatGPT account", async () => {
  test.setTimeout(60_000);
  const { server, launch } = await launchSignedIn({
    defaultModel: "gpt-4o",
    listed: ["gpt-5.6-sol", "gpt-6-astra"],
    refused: [],
  });
  const harness = await launch();
  try {
    const window = await harness.firstWindow();
    await expect
      .poll(async () => (await getDesktopState(window)).globalModelSettings.defaultModelId)
      .toBe("gpt-6-astra");
    await createNamedThread(window, "Pick a model");
    await window.locator(".composer__bar .model-selector__badge").first().click();
    await expect(
      window.locator(".composer__bar .model-selector__dropdown .model-selector__item-label"),
    ).toHaveText(["OpenAI · GPT-5.6 Sol", "OpenAI · GPT-6 Astra"]);
  } finally {
    await harness.close();
    await server.close();
  }
});
