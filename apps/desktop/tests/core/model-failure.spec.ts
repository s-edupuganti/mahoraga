import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  createNamedThread,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  pasteTinyPng,
  seedAgentDir,
  selectSession,
} from "../helpers/electron-app";
import { readOptionalLog } from "../helpers/notification-events";
import {
  startScriptedOpenAiServer,
  type ScriptedChatRequest,
  type ScriptedReply,
} from "../helpers/scripted-openai-server";
import { setSessionVisibilityOverride } from "../helpers/session-event-test-helpers";

const ARTIFACTS = resolve(__dirname, "../../../../.artifacts/model-failure");
const THREAD = "No answer";
const BAD_KEY: ScriptedReply = {
  status: 401,
  error: {
    message: "Incorrect API key provided: sk-proj-abcDEF123456.",
    type: "invalid_request_error",
    code: "invalid_api_key",
  },
};
const SERVER_FAILED: ScriptedReply = {
  status: 500,
  error: {
    message: "The server had an error while processing your request.",
    type: "server_error",
  },
};

/** A thread with one answered message. `replyWith` says what the model does from then on. */
async function openThread(env: Readonly<Record<string, string>> = {}) {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("model-failure");
  let reply: (request: ScriptedChatRequest) => ScriptedReply | Promise<ScriptedReply> = () => ({
    text: "The first answer.",
  });
  const server = await startScriptedOpenAiServer((request) =>
    request.toolNames.includes("bash") ? reply(request) : { text: THREAD },
  );
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  const provider = (name: string) => ({
    name,
    baseUrl: server.baseUrl,
    api: "openai-completions",
    apiKey: "unused",
    models: [{ id: "scripted", input: ["text", "image"] }],
  });
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "scripted-test",
      defaultModel: "scripted",
      retry: { maxRetries: 2, baseDelayMs: 1 },
    }),
  );
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: { "scripted-test": provider("Acme AI"), "other-test": provider("Other AI") },
    }),
  );
  const notificationLogPath = join(userDataDir, "notifications.jsonl");
  const launch = () =>
    launchDesktop(userDataDir, {
      agentDir,
      initialWorkspaces: [workspace],
      scrubProviderEnv: true,
      testMode: "background",
      notificationLogPath,
      envOverrides: env,
    });
  let app = await launch();
  let window: Page = await app.firstWindow();
  const box = () => window.getByTestId("composer");
  const send = async (text: string) => {
    await box().fill(text);
    await box().press("Enter");
  };
  await createNamedThread(window, THREAD);
  await send("Hello");
  await expect(window.getByTestId("transcript")).toContainText("The first answer.");
  const asked = () => server.requests.filter(({ toolNames }) => toolNames.includes("bash"));
  return {
    app: () => app,
    window: () => window,
    box,
    send,
    asked,
    /** What the model got of the person's messages the last time, and how many pictures. */
    told: () => {
      const messages = (asked().at(-1)?.messages ?? []).filter(({ role }) => role === "user");
      return {
        texts: messages.map(({ content }) => /Hello|Look at this/.exec(content)?.[0] ?? content),
        pictures: messages.flatMap(({ images }) => images).length,
      };
    },
    replyWith: (next: typeof reply) => {
      reply = next;
    },
    failure: () => window.getByTestId("model-failure"),
    banner: () => window.getByTestId("composer-error-banner"),
    rows: () => window.getByTestId("transcript").locator(".timeline-item--user"),
    sendAgain: () =>
      window.getByTestId("model-failure").getByRole("button", { name: "Send again" }),
    notifications: () => readOptionalLog(notificationLogPath),
    restart: async () => {
      await app.close();
      app = await launch();
      window = await app.firstWindow();
      await selectSession(window, THREAD);
    },
    close: async () => {
      await app.close();
      await server.close();
    },
  };
}

test("each failure is said once, in plain words, with its next step, and what came back can be unfolded", async () => {
  test.setTimeout(90_000);
  const thread = await openThread();
  try {
    const failures: readonly (readonly [ScriptedReply, string, string, readonly string[]])[] = [
      [
        BAD_KEY,
        "Acme AI did not accept your key or sign-in. Check it in Providers.",
        "Incorrect API key provided: •••.",
        ["Open Providers", "Send again", "Details"],
      ],
      [
        {
          status: 429,
          error: {
            message: "You exceeded your current quota, please check your plan and billing details.",
            code: "insufficient_quota",
          },
        },
        "Acme AI says your credit or spending limit is used up. Check your account there.",
        "insufficient_quota",
        ["Send again", "Details"],
      ],
      [
        SERVER_FAILED,
        "Acme AI has a problem right now and could not answer.",
        "The server had an error",
        ["Send again", "Details"],
      ],
      [
        { breaksOff: true },
        "Acme AI could not be reached. Check your internet connection.",
        "Connection error.",
        ["Send again", "Details"],
      ],
      [
        { status: 400, error: { message: "Invalid value: 'x'." } },
        "No answer came, for a reason that Mahoraga does not recognize.",
        "Invalid value",
        ["Send again", "Details"],
      ],
    ];
    for (const [index, [reply, sentence, raw, buttons]] of failures.entries()) {
      thread.replyWith(() => reply);
      await thread.send(`Try ${index + 1}`);
      await expect(thread.failure()).toHaveCount(index + 1);
      const row = thread.failure().last();
      await expect(row.locator("p")).toHaveText(sentence);
      await expect(row.getByRole("button")).toHaveText(buttons);
      await expect(thread.window().locator("body")).not.toContainText(raw);
      await expect(thread.banner()).toHaveCount(0);
      await expect(thread.window().getByText(sentence)).toHaveCount(1);
      // Only the newest one still has something to do about it.
      if (index > 0)
        await expect(
          thread
            .failure()
            .nth(index - 1)
            .getByRole("button"),
        ).toHaveText(["Details"]);

      const details = row.getByRole("button", { name: "Details" });
      await details.click();
      await expect(row.locator("pre")).toContainText(raw);
      await expect(row).not.toContainText("sk-proj");
      await details.click();
      await expect(row.locator("pre")).toHaveCount(0);
    }
  } finally {
    await thread.close();
  }
});

test("Open Providers opens the providers", async () => {
  const thread = await openThread();
  try {
    thread.replyWith(() => BAD_KEY);
    await thread.send("Look at this");
    await thread.failure().getByRole("button", { name: "Open Providers" }).click();
    await expect(thread.window().getByTestId("settings-available-providers")).toBeVisible();
  } finally {
    await thread.close();
  }
});

test("Send again sends the message with its picture once, also after a restart, and keeps the draft", async () => {
  test.setTimeout(120_000);
  const thread = await openThread();
  try {
    thread.replyWith(() => BAD_KEY);
    await pasteTinyPng(thread.window(), "dot.png");
    await expect(thread.window().locator(".composer-attachment")).toHaveCount(1);
    await thread.send("Look at this");
    await expect(thread.failure()).toHaveCount(1);
    await expect(thread.rows()).toHaveText([/Hello/, /Look at this/]);
    expect(thread.told()).toEqual({ texts: ["Hello", "Look at this"], pictures: 1 });

    // It fails again, and is still there once.
    await thread.box().fill("My next question");
    const asked = thread.asked().length;
    await thread.sendAgain().click();
    await expect.poll(() => thread.asked().length).toBe(asked + 1);
    await expect(thread.failure()).toHaveCount(1);
    await expect(thread.rows()).toHaveText([/Hello/, /Look at this/]);
    expect(thread.told()).toEqual({ texts: ["Hello", "Look at this"], pictures: 1 });
    await expect(thread.box()).toHaveValue("My next question");

    await thread.restart();
    await expect(thread.failure().locator("p")).toHaveText(
      "Acme AI did not accept your key or sign-in. Check it in Providers.",
    );
    await expect(thread.window().getByTestId("timeline-unanswered")).toHaveCount(0);
    await expect(thread.rows().last().locator(".timeline-item__attachment")).toHaveCount(1);
    thread.replyWith(() => ({ text: "The second answer." }));
    // Two presses mean the same as one.
    await thread.sendAgain().dblclick();
    await expect(thread.window().getByTestId("transcript")).toContainText("The second answer.");
    await expect(thread.failure()).toHaveCount(0);
    await expect(thread.rows()).toHaveText([/Hello/, /Look at this/]);
    await expect(thread.rows().last().locator(".timeline-item__attachment")).toHaveCount(1);
    await expect(thread.banner()).toHaveCount(0);
    await expect(thread.box()).toHaveValue("My next question");
    expect(thread.asked().length).toBe(asked + 2);
    expect(thread.told()).toEqual({ texts: ["Hello", "Look at this"], pictures: 1 });

    // The same once more from the file.
    await thread.restart();
    await expect(thread.window().getByTestId("transcript")).toContainText("The second answer.");
    await expect(thread.rows()).toHaveText([/Hello/, /Look at this/]);
    await expect(thread.failure()).toHaveCount(0);
  } finally {
    await thread.close();
  }
});

test("after another model was chosen, Send again asks that one", async () => {
  const thread = await openThread();
  try {
    thread.replyWith(() => BAD_KEY);
    await thread.send("Look at this");
    await expect(thread.failure()).toHaveCount(1);
    const window = thread.window();
    await window.locator(".composer__bar .model-selector__badge").first().click();
    await window
      .locator(".composer__bar .model-selector__dropdown")
      .getByRole("button", { name: /Other AI/ })
      .click();
    await expect
      .poll(async () => {
        const { workspaces, selectedSessionId } = await getDesktopState(window);
        return workspaces
          .flatMap(({ sessions }) => sessions)
          .find(({ id }) => id === selectedSessionId)?.config?.provider;
      })
      .toBe("other-test");
    // It still names the one that did not accept the key.
    await expect(thread.failure().locator("p")).toContainText("Acme AI did not accept");
    await thread.sendAgain().click();
    await expect(thread.failure().locator("p")).toContainText("Other AI did not accept");
    expect(thread.told().texts).toEqual(["Hello", "Look at this"]);
  } finally {
    await thread.close();
  }
});

test("after a step was done the message is not offered again", async () => {
  const thread = await openThread({ MAHORAGA_LEVEL: "drive" });
  try {
    thread.replyWith(({ messages }) =>
      messages.at(-1)?.role === "tool" ? BAD_KEY : { tool: "bash", args: { command: "echo done" } },
    );
    await thread.send("Look at this");
    const row = () => thread.failure().locator("p");
    const words =
      "Acme AI did not accept your key or sign-in. Check it in Providers. The agent had already begun steps for your message, so it is not sent again. Write what should happen next.";
    await expect(row()).toHaveText(words);
    await expect(thread.sendAgain()).toHaveCount(0);
    await thread.restart();
    await expect(row()).toHaveText(words);
    await expect(thread.sendAgain()).toHaveCount(0);
  } finally {
    await thread.close();
  }
});

test("a held step keeps its own row above the failure, and is not said to be done", async () => {
  const thread = await openThread({ MAHORAGA_LEVEL: "talk" });
  try {
    thread.replyWith(({ messages }) =>
      messages.at(-1)?.role === "tool"
        ? SERVER_FAILED
        : { tool: "bash", args: { command: "touch new.txt" } },
    );
    await thread.send("Look at this");
    await expect(thread.failure().locator("p")).toHaveText(
      "Acme AI has a problem right now and could not answer. The agent had already begun steps for your message, so it is not sent again. Write what should happen next.",
    );
    const step = thread.window().getByTestId("transcript").locator(".timeline-tool");
    await expect(step).toHaveClass(/timeline-tool--held/);
    await expect(step).toContainText("Not allowed at Talk");
    await expect(thread.failure().getByRole("button")).toHaveText(["Details"]);
    await thread.window().screenshot({ path: join(ARTIFACTS, "held-step-and-failure.png") });
  } finally {
    await thread.close();
  }
});

test("waiting for an answer that never came is not called work", async () => {
  const thread = await openThread();
  try {
    thread.replyWith(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      return BAD_KEY;
    });
    await thread.send("Look at this");
    await expect(thread.sendAgain()).toBeVisible();
    await expect(thread.window().getByTestId("transcript")).not.toContainText("Worked for");
  } finally {
    await thread.close();
  }
});

test("while Pi asks again by itself the thread says so, and the line goes with the answer", async () => {
  const thread = await openThread();
  try {
    let goOn = () => {};
    const held = new Promise<void>((resolve) => (goOn = resolve));
    const before = thread.asked().length;
    thread.replyWith(async () => {
      if (thread.asked().length === before + 1) return SERVER_FAILED;
      await held;
      return { text: "The second answer." };
    });
    await thread.send("Look at this");
    const retrying = thread.window().getByTestId("model-retrying");
    await expect(retrying).toHaveText(
      "Acme AI has a problem right now and could not answer. Mahoraga is trying again by itself…",
    );
    await expect(thread.failure()).toHaveCount(0);
    goOn();
    await expect(thread.window().getByTestId("transcript")).toContainText("The second answer.");
    await expect(retrying).toHaveCount(0);
    await expect(thread.failure()).toHaveCount(0);
  } finally {
    await thread.close();
  }
});

test("the notification has the plain sentence", async () => {
  const thread = await openThread();
  try {
    await setSessionVisibilityOverride(thread.app(), "inactive");
    thread.replyWith(() => BAD_KEY);
    await thread.send("Look at this");
    await expect
      .poll(async () => (await thread.notifications()).trim().split("\n").at(-1) ?? "")
      .toContain('"body":"Acme AI did not accept your key or sign-in. Check it in Providers."');
    expect(await thread.notifications()).not.toContain("Incorrect API key");
  } finally {
    await thread.close();
  }
});

test("it is said in Chinese as well", async () => {
  const thread = await openThread();
  try {
    await thread.window().evaluate(() => localStorage.setItem("pi-gui:locale", "zh-CN"));
    thread.replyWith(() => BAD_KEY);
    await thread.restart();
    await thread.send("Look at this");
    await expect(thread.failure().locator("p")).toHaveText(
      "Acme AI 未接受你的密钥或登录。请在“提供方”中检查。",
    );
    await expect(thread.failure().getByRole("button")).toHaveText([
      "打开“提供方”",
      "重新发送",
      "详细信息",
    ]);
  } finally {
    await thread.close();
  }
});
