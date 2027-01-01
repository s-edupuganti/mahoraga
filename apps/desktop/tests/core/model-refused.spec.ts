import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  createNamedThread,
  desktopShortcut,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  pasteTinyPng,
  seedAgentDir,
  selectSession,
  writeProjectExtension,
} from "../helpers/electron-app";
import { startChatGptAccountServer } from "../helpers/chatgpt-account-server";
import { appendMessagesToSessionFile, sessionFilePathFromCatalog } from "../helpers/session-file";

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
  return { server, launch, workspace, userDataDir };
}

const ASK = "Look at this";
const switchTo = (window: Page, model: string) =>
  window
    .getByTestId("model-failure")
    .getByRole("button", { name: `Switch to ${model} and send again` });

/** A thread with one answered message, and one with a picture whose model was then refused. */
async function refusedThread(extension?: string) {
  const refused: string[] = [];
  const { server, launch, workspace, userDataDir } = await launchSignedIn({
    defaultModel: "gpt-5.5",
    listed: ["gpt-5.5", "gpt-5.6-sol", "gpt-6-astra"],
    refused,
  });
  if (extension) await writeProjectExtension(workspace, "branch.ts", extension);
  let harness = await launch();
  let window = await harness.firstWindow();
  await createNamedThread(window, "Another thread");
  await createNamedThread(window, "Picture");
  const send = async (text: string) => {
    await window.getByTestId("composer").fill(text);
    await window.getByTestId("composer").press("Enter");
  };
  await send("Hello");
  await expect(window.getByTestId("transcript")).toContainText("Answer from gpt-5.5");
  refused.push("gpt-5.5");
  await pasteTinyPng(window, "dot.png");
  await expect(window.locator(".composer-attachment")).toHaveCount(1);
  await send(ASK);
  await expect(switchTo(window, "GPT-6 Astra")).toBeVisible();
  return {
    window: () => window,
    userDataDir,
    refused,
    badge: () => window.locator(".composer__bar .model-selector__badge").first(),
    rows: () => window.getByTestId("transcript").locator(".timeline-item--user"),
    /** Each time a model got the message, how often it was in there, and its picture. */
    asked: () =>
      server.asked
        .filter(({ prompt }) => prompt.includes(ASK))
        .map(({ model, prompt }) => [
          model,
          prompt.split(ASK).length - 1,
          prompt.split("data:image/png").length - 1,
        ]),
    restart: async () => {
      await harness.close();
      harness = await launch();
      window = await harness.firstWindow();
      await selectSession(window, "Picture");
    },
    close: async () => {
      await harness.close();
      await server.close();
    },
  };
}

test("the switch sends the message with its picture once, also when it is refused anew and after a restart", async () => {
  test.setTimeout(120_000);
  const thread = await refusedThread();
  try {
    const expectOnce = async () => {
      await expect(thread.rows()).toHaveText([/Hello/, /Look at this/]);
      await expect(thread.rows().last().locator(".timeline-item__attachment")).toHaveCount(1);
      await expect(thread.window().getByTestId("composer-error-banner")).toHaveCount(0);
      await expect(thread.window().getByTestId("timeline-unanswered")).toHaveCount(0);
      await expect(thread.window().getByTestId("composer")).toHaveValue("My next question");
    };
    await thread.window().getByTestId("composer").fill("My next question");
    thread.refused.push("gpt-6-astra");
    await switchTo(thread.window(), "GPT-6 Astra").click();
    await expect(switchTo(thread.window(), "GPT-5.6 Sol")).toBeVisible();
    await expect(thread.window().getByTestId("model-failure")).toHaveCount(1);
    await expectOnce();

    await thread.restart();
    await expect(switchTo(thread.window(), "GPT-5.6 Sol")).toBeVisible();
    await expectOnce();
    // Two presses mean the same as one.
    await switchTo(thread.window(), "GPT-5.6 Sol").dblclick();
    await expect(thread.window().getByTestId("transcript")).toContainText(
      "Answer from gpt-5.6-sol",
    );
    await expect(thread.window().getByTestId("model-failure")).toHaveCount(0);
    await expectOnce();
    expect(thread.asked()).toEqual([
      ["gpt-5.5", 1, 1],
      ["gpt-6-astra", 1, 1],
      ["gpt-5.6-sol", 1, 1],
    ]);

    // The same once more from the file.
    await thread.restart();
    await expect(thread.window().getByTestId("transcript")).toContainText(
      "Answer from gpt-5.6-sol",
    );
    await expect(thread.window().getByTestId("model-failure")).toHaveCount(0);
    await expectOnce();
  } finally {
    await thread.close();
  }
});

test("two presses on the switch in an archived thread send the message once and bring the thread back", async () => {
  const thread = await refusedThread();
  try {
    const window = thread.window();
    const row = window.locator(".session-list > .session-row").filter({ hasText: "Picture" });
    await row.hover();
    await row.getByLabel("Archive Picture").click();
    await window.locator(".archived-thread-group__toggle").click();
    await window
      .locator(".session-list--archived .session-row")
      .filter({ hasText: "Picture" })
      .click();
    await expect(window.locator(".chat-header__title")).toHaveText("Picture");
    await switchTo(window, "GPT-6 Astra").dblclick();
    await expect(window.getByTestId("transcript")).toContainText("Answer from gpt-6-astra");
    await expect(window.locator(".archived-thread-group")).toHaveCount(0);
    await expect(thread.rows()).toHaveText([/Hello/, /Look at this/]);
    await expect(window.getByTestId("composer-error-banner")).toHaveCount(0);
    expect(thread.asked()).toEqual([
      ["gpt-5.5", 1, 1],
      ["gpt-6-astra", 1, 1],
    ]);
  } finally {
    await thread.close();
  }
});

test("when an extension took the thread to another branch, the switch sends nothing and keeps the model", async () => {
  const thread = await refusedThread(`
    export default function branch(pi) {
      pi.registerCommand("go-back", {
        description: "Goes back to the first answer",
        handler: async (_args, ctx) => {
          const answer = ctx.sessionManager.getBranch().find(
            (entry) => entry.type === "message" && entry.message.role === "assistant",
          );
          await ctx.navigateTree(answer.id);
          ctx.ui.notify("Went back", "info");
        },
      });
    }
  `);
  try {
    const window = thread.window();
    // As a button of the extension does it. The box takes nothing while the model is refused.
    const { selectedWorkspaceId, selectedSessionId } = await getDesktopState(window);
    await window.evaluate(
      ([workspaceId, sessionId]) =>
        globalThis.window.piApp!.runExtensionAction({
          target: { workspaceId, sessionId },
          action: { type: "command", label: "Go back", command: "/go-back" },
        }),
      [selectedWorkspaceId, selectedSessionId] as const,
    );
    await expect(window.locator("body")).toContainText("Went back");
    await switchTo(window, "GPT-6 Astra").click();
    await expect(window.getByTestId("composer-error-banner")).toContainText(
      "so it was not sent again",
    );
    await expect(thread.badge()).toHaveText("OpenAI · GPT-5.5");
    expect(thread.asked()).toEqual([["gpt-5.5", 1, 1]]);
  } finally {
    await thread.close();
  }
});

test("when another program went on with the thread, the switch shows that, sends nothing and keeps the model", async () => {
  const thread = await refusedThread();
  try {
    const window = thread.window();
    const { selectedWorkspaceId, selectedSessionId } = await getDesktopState(window);
    const file = await sessionFilePathFromCatalog(thread.userDataDir, {
      workspaceId: selectedWorkspaceId,
      sessionId: selectedSessionId,
    });
    await appendMessagesToSessionFile(file, [
      { role: "user", text: "Said elsewhere" },
      { role: "assistant", text: "Answered elsewhere" },
    ]);
    await switchTo(window, "GPT-6 Astra").click();
    await expect(window.getByTestId("composer-error-banner")).toContainText(
      "so it was not sent again",
    );
    await expect(thread.rows()).toHaveText([/Hello/, /Look at this/, /Said elsewhere/]);
    await expect(window.getByTestId("transcript")).toContainText("Answered elsewhere");
    await expect(thread.badge()).toHaveText("OpenAI · GPT-5.5");
    expect(thread.asked()).toEqual([["gpt-5.5", 1, 1]]);
  } finally {
    await thread.close();
  }
});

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
