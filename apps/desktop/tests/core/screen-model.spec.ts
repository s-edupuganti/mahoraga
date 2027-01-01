import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { SCREEN_MCP_SERVER_NAME } from "../../contracts/mahoraga";
import {
  createNamedThread,
  desktopShortcut,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  selectSession,
  waitForTimelineLayout,
} from "../helpers/electron-app";
import {
  startScriptedOpenAiServer,
  type ScriptedChatMessage,
  type ScriptedChatRequest,
  type ScriptedReply,
} from "../helpers/scripted-openai-server";

const MCP_FIXTURE = resolve(
  __dirname,
  "../../../../packages/pi-sdk-driver/test/fixtures/mcp-stdio-server.mjs",
);
const ARTIFACTS = resolve(__dirname, "../../../../.artifacts/screen-model");
const JOB = "Open Calculator and add 7 and 5";
const EYES_STEPS: readonly ScriptedReply[] = [
  { tool: "screen_do", args: { lines: [] } },
  { tool: "screen_do", args: { lines: ['open "Calculator"'] } },
  { tool: "screen_do", args: { lines: ["click 10 20", "click 30 40"] } },
];
const DONE_ROWS = [
  `Worked on the screen with Eyes One: ${JOB}`,
  "Looked at the screen",
  'Acted: open "Calculator"',
  "Looked at the screen",
  "Clicked: click 10 20; click 30 40",
  "Looked at the screen",
];

// Pi sends the pictures of a tool result as a user message of their own.
const asked = ({ role, content }: ScriptedChatMessage) =>
  role === "user" && !content.startsWith("Attached image(s)");
const toolResults = ({ messages }: ScriptedChatRequest) =>
  messages.slice(messages.map(asked).lastIndexOf(true)).filter(({ role }) => role === "tool");
const newestPrompt = ({ messages }: ScriptedChatRequest) =>
  messages.filter(asked).at(-1)?.content ?? "";

/** Two companies' stand-in models, each on a server of its own, and a stand-in Freefall. */
async function setUp(steps: readonly ScriptedReply[] = EYES_STEPS, mode = "background") {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("screen-model");
  const home = await mkdtemp(join(tmpdir(), "sm-"));
  const markers = join(home, "markers");
  const chat = await startScriptedOpenAiServer((request) => {
    if (!request.toolNames.includes("bash")) return { text: "Thread title" };
    const results = toolResults(request);
    if (results.length > 0 || newestPrompt(request) === "Never mind")
      return { text: `Finished: ${newestPrompt(request)}` };
    return request.toolNames.includes("screen_work")
      ? { tool: "screen_work", args: { task: JOB } }
      : { tool: "screen_do", args: { lines: [] } };
  });
  const eyes = await startScriptedOpenAiServer(
    (request) => steps[toolResults(request).length] ?? { text: "Done: Calculator shows 12." },
  );
  await seedAgentDir(agentDir, {
    withOpenAiAuth: false,
    withDefaultModel: false,
    enabledModels: ["chat-co/chat-1"],
  });
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({ defaultProvider: "chat-co", defaultModel: "chat-1" }),
  );
  const provider = (name: string, baseUrl: string, models: readonly object[]) => ({
    name,
    baseUrl,
    api: "openai-completions",
    apiKey: "unused",
    models,
  });
  const connect = (...connected: readonly ("chat" | "eyes")[]) =>
    writeFile(
      join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          "chat-co": provider("Chat Co", chat.baseUrl, [
            { id: "chat-1", name: "Chat One", input: ["text", "image"] },
          ]),
          ...(connected.includes("eyes")
            ? {
                "eyes-co": provider("Eyes Co", eyes.baseUrl, [
                  { id: "eyes-1", name: "Eyes One", input: ["text", "image"] },
                  { id: "blind-1", name: "Blind One", input: ["text"] },
                ]),
              }
            : {}),
        },
      }),
    );
  await connect("chat", "eyes");
  await writeFile(
    join(agentDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        [SCREEN_MCP_SERVER_NAME]: {
          command: process.execPath,
          args: [MCP_FIXTURE, markers, `picked=${mode}`],
          exposure: "direct",
        },
      },
    }),
  );
  return {
    chat,
    eyes,
    markers,
    connect,
    launch: (level: string, setup = false) =>
      launchDesktop(userDataDir, {
        agentDir,
        initialWorkspaces: [workspace],
        scrubProviderEnv: true,
        testMode: "background",
        envOverrides: {
          HOME: home,
          MAHORAGA_FREEFALL_APP: join(home, "Freefall.app"),
          MAHORAGA_LEVEL: level,
          ...(setup ? { MAHORAGA_SETUP: "1" } : {}),
        },
      }),
    chatPictures: () => chat.requests.flatMap(({ messages }) => messages.flatMap((m) => m.images)),
    eyesPictures: () => eyes.requests.flatMap(({ messages }) => messages.flatMap((m) => m.images)),
    log: async () => {
      const logs = join(userDataDir, "logs");
      const names = (await readdir(logs)).sort();
      return (await Promise.all(names.map((name) => readFile(join(logs, name), "utf8")))).join("");
    },
    close: () => Promise.all([chat.close(), eyes.close()]),
  };
}

async function openModels(window: Page) {
  await window.keyboard.press(desktopShortcut(","));
  const surface = window.getByTestId("settings-surface");
  await surface.getByRole("button", { name: "Models", exact: true }).click();
  return surface;
}

/** Setup opens by itself only while no model is connected. */
async function openSetup(window: Page) {
  await window.keyboard.press(desktopShortcut(","));
  const surface = window.getByTestId("settings-surface");
  await surface.getByRole("button", { name: "General", exact: true }).click();
  await surface.getByRole("button", { name: "Open setup" }).click();
  return window.getByTestId("setup").getByTestId("setup-screen-model");
}

async function closeSettings(window: Page) {
  await window.keyboard.press("Escape");
  await expect(window.getByTestId("settings-surface")).toHaveCount(0);
}

async function chooseEyes(window: Page) {
  const settings = await openModels(window);
  await settings
    .getByRole("combobox", { name: "Screen model" })
    .selectOption({ label: "Eyes Co · Eyes One" });
  await expect(settings.getByTestId("screen-model-row")).toContainText("go to Eyes Co.");
  await closeSettings(window);
}

async function send(window: Page, prompt: string, keys = "Enter") {
  const composer = window.getByTestId("composer");
  await composer.fill(prompt);
  await composer.press(keys);
}

const rows = (window: Page) =>
  window.getByTestId("transcript").locator('.timeline-tool[data-surface="screen"]');
const rowLabels = (window: Page) => rows(window).locator(".timeline-tool__label");

async function screenshots(window: Page, name: string) {
  for (const colorScheme of ["light", "dark"] as const) {
    await window.evaluate((mode) => globalThis.window.piApp?.setThemeMode(mode), colorScheme);
    await expect
      .poll(() => window.evaluate(() => getComputedStyle(document.documentElement).colorScheme))
      .toBe(colorScheme);
    await window.screenshot({ path: join(ARTIFACTS, `${name}-${colorScheme}.png`) });
  }
}

for (const { first, lines, actions } of [
  { first: "a look", lines: [], actions: 1 },
  { first: "opening TextEdit", lines: ['open "TextEdit"'], actions: 2 },
]) {
  test(`a delegated Drive shortcut after ${first} sends only the later picture to the screen model`, async () => {
    const app = await setUp(
      [
        { tool: "screen_do", args: { lines } },
        { tool: "screen_do", args: { lines: ["press cmd+n"] } },
      ],
      "drive",
    );
    const harness = await app.launch("drive");
    try {
      const window = await harness.firstWindow();
      await createNamedThread(window, "Check document");
      await chooseEyes(window);
      await send(window, "New document");
      await expect(window.getByTestId("transcript")).toContainText("Finished: New document");
      expect(app.eyes.requests).toHaveLength(3);
      const last = app.eyes.requests.at(-1);
      const result = last && toolResults(last).at(-1)?.content;
      expect(result).toContain('"seq":3');
      expect(result).not.toContain('"seq":2');
      const pictures = last?.messages.flatMap(({ images }) => images);
      expect(pictures).toHaveLength(2);
      expect(
        Buffer.from(pictures?.at(-1)?.split(",")[1] ?? "", "base64").toString("latin1"),
      ).toMatch(/look 3$/);
      expect(app.chatPictures()).toEqual([]);
      const log = await app.log();
      expect(log.match(/ step\.started .*freefall_act/g)).toHaveLength(actions);
      expect(log.match(/ step\.started .*freefall_observe/g)).toHaveLength(3);
      // Keep the worker, every action and all three checks visible.
      await expect(rows(window)).toHaveCount(1 + actions + 3);
      await expect(window.getByTestId("thread-surface-counts")).toHaveText("screen 2");
      await expect.poll(app.log).toMatch(/ run\.finished .*screenSteps=2 /);
    } finally {
      await harness.close();
      await app.close();
    }
  });
}

test("a worker's Done leaves a partial batch visible in the parent row and log", async () => {
  const app = await setUp([
    { tool: "screen_do", args: { lines: [] } },
    { tool: "screen_do", args: { lines: ["click 10 20", "click 90 90"] } },
  ]);
  const harness = await app.launch("drive");
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Partial thread");
    await chooseEyes(window);
    await send(window, "Add them");
    await expect(window.getByTestId("transcript")).toContainText("Finished: Add them");
    await expect(rowLabels(window)).toHaveText([
      `Screen work not finished with Eyes One: ${JOB}`,
      "Looked at the screen",
      "Partly done: click 10 20; click 90 90",
      "Looked at the screen",
    ]);
    const log = await app.log();
    expect(log).toMatch(/ step\.finished .*tool=screen_work .*outcome=partly /);
    expect(log).toMatch(/freefall_act .*outcome=partly replies=ok,denied/);
    expect(log.match(/ step\.finished .*freefall_act /g)).toHaveLength(1);
    expect(log).not.toContain("Calculator");
    expect(app.chatPictures()).toEqual([]);
  } finally {
    await harness.close();
    await app.close();
  }
});

test("another model works the screen in the person's thread, and its rows are kept", async () => {
  test.setTimeout(120_000);
  const app = await setUp();
  try {
    const first = await app.launch("drive");
    try {
      const window = await first.firstWindow();
      await createNamedThread(window, "Sum thread");

      const settings = await openModels(window);
      const row = settings.getByTestId("screen-model-row");
      const select = row.getByRole("combobox", { name: "Screen model" });
      await expect(select.locator("option")).toHaveText([
        "Same as chat",
        "Chat Co · Chat One",
        "Eyes Co · Eyes One",
      ]);
      await expect(select.locator("option:checked")).toHaveText("Same as chat");
      await expect(row).toContainText("go to the model each chat uses");
      await screenshots(window, "settings-same-as-chat");
      await select.selectOption({ label: "Eyes Co · Eyes One" });
      await expect(row).toContainText("Pictures of your screen go to Eyes Co.");
      await screenshots(window, "settings-another-model");
      await row.getByRole("button", { name: "Same as chat" }).click();
      await expect(select.locator("option:checked")).toHaveText("Same as chat");
      await select.selectOption({ label: "Eyes Co · Eyes One" });
      await closeSettings(window);

      await send(window, "Add them");
      await expect(window.getByTestId("transcript")).toContainText("Finished: Add them");
      await expect(rowLabels(window)).toHaveText(DONE_ROWS);
      await expect(window.getByTestId("thread-surface-counts")).toHaveText("screen 3");
      await screenshots(window, "thread");

      expect(app.eyesPictures().length).toBeGreaterThan(0);
      expect(app.chatPictures()).toEqual([]);
      const [request] = app.chat.requests.filter(({ toolNames }) => toolNames.includes("bash"));
      expect(request?.toolNames.filter((name) => /freefall|screen/.test(name))).toEqual([
        "screen_work",
      ]);
      const log = await app.log();
      expect(log).toMatch(/ screen\.model model=eyes-co:eyes-1\n/);
      expect(log).toMatch(/ step\.finished .*tool=screen_work .*outcome=ran /);
      expect(log.match(/ step\.finished .*freefall_act /g)).toHaveLength(2);
      expect(log).not.toContain("Calculator");
    } finally {
      await first.close();
    }

    const second = await app.launch("drive");
    try {
      const window = await second.firstWindow();
      await selectSession(window, "Sum thread");
      await expect(rowLabels(window)).toHaveText(DONE_ROWS);
      await expect(rows(window).locator("[data-undo-mark]")).toHaveCount(2);
      await expect(window.getByTestId("thread-surface-counts")).toHaveText("screen 3");
      const settings = await openModels(window);
      await expect(
        settings.getByRole("combobox", { name: "Screen model" }).locator("option:checked"),
      ).toHaveText("Eyes Co · Eyes One");
      await settings
        .getByTestId("screen-model-row")
        .getByRole("button", { name: "Same as chat" })
        .click();
      await closeSettings(window);
      const before = app.eyes.requests.length;
      await send(window, "Look yourself");
      await expect(window.getByTestId("transcript")).toContainText("Finished: Look yourself");
      expect(app.eyes.requests).toHaveLength(before);
      expect(app.chatPictures()).toHaveLength(1);

      // Branch before the direct look. The worker rows and their original boundaries survive.
      const transcript = window.getByTestId("transcript");
      const counts = window.getByTestId("thread-surface-counts");
      await expect(counts).toHaveText("screen 4");
      const original = (await getDesktopState(window)).selectedSessionId;
      const answer = transcript.locator(".timeline-item--assistant", {
        hasText: "Finished: Add them",
      });
      await waitForTimelineLayout(window);
      await answer.hover();
      await answer.getByTestId("fork-from-message").click();
      await expect(window.getByTestId("fork-modal-preview")).toContainText("Finished: Add them");
      await window.getByTestId("fork-modal-confirm").click();
      await expect(window.getByTestId("fork-modal")).toHaveCount(0);
      await expect(counts).toHaveText("screen 3");
      expect((await getDesktopState(window)).selectedSessionId).not.toBe(original);
      await expect(transcript).not.toContainText("Finished: Look yourself");
      await expect(rowLabels(window)).toHaveText(DONE_ROWS);
      await expect(rows(window).locator("[data-undo-mark]")).toHaveCount(2);
      expect(app.eyes.requests).toHaveLength(before);
    } finally {
      await second.close();
    }
  } finally {
    await app.close();
  }
});

test("a step of the other model asks in the thread, and Stop ends all of it", async () => {
  test.setTimeout(120_000);
  const app = await setUp();
  const harness = await app.launch("look");
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Asking thread");
    await chooseEyes(window);
    await send(window, "Add them");
    const dialog = window.getByTestId("extension-dialog");
    await expect(window.getByRole("dialog", { name: "Allow this screen step?" })).toBeVisible();
    await expect(dialog).toContainText("needs the act level and you are at look.");
    await screenshots(window, "question");
    // Held in Freefall, so Stop comes while a step runs.
    await writeFile(join(app.markers, "hold"), "");
    await window.getByTestId("extension-dialog-confirm").click();
    await expect.poll(app.log).toMatch(/ step\.started .*freefall_act/);
    await window.getByTestId("screen-bar").getByRole("button", { name: "Stop" }).click();
    await expect(window.getByTestId("screen-bar")).toHaveCount(0);
    await rm(join(app.markers, "hold"));
    const sent = [app.chat.requests.length, app.eyes.requests.length];
    await window.waitForTimeout(1_000);
    expect([app.chat.requests.length, app.eyes.requests.length]).toEqual(sent);
    expect((await app.log()).match(/ step\.started .*freefall_act/g)).toHaveLength(1);
    await expect(dialog).toHaveCount(0);
    await expect(rowLabels(window).first()).toContainText("Screen work");
    expect(app.chatPictures()).toEqual([]);
  } finally {
    await harness.close();
    await app.close();
  }
});

test("a new message sent at once ends the work under an open question", async () => {
  test.setTimeout(120_000);
  const app = await setUp();
  const harness = await app.launch("look");
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Steered thread");
    await chooseEyes(window);
    await send(window, "Add them");
    await expect(window.getByTestId("extension-dialog")).toBeVisible();
    await window.evaluate(async () => {
      const app = globalThis.window.piApp!;
      const { selectedWorkspaceId: workspaceId, selectedSessionId: sessionId } =
        await app.getState();
      await app.submitComposer({ workspaceId, sessionId }, "Never mind", { deliverAs: "steer" });
    });
    await expect(window.getByTestId("transcript")).toContainText("Finished: Never mind");
    await expect(window.getByTestId("extension-dialog")).toHaveCount(0);
    expect(await app.log()).not.toMatch(/ step\.finished .*freefall_act .*ok=true/);
  } finally {
    await harness.close();
    await app.close();
  }
});

test("a screen model that is gone is named, and no other model gets its pictures", async () => {
  test.setTimeout(120_000);
  const app = await setUp();
  try {
    const first = await app.launch("drive");
    try {
      const window = await first.firstWindow();
      await createNamedThread(window, "Gone thread");
      await chooseEyes(window);
    } finally {
      await first.close();
    }
    await app.connect("chat");
    const second = await app.launch("drive");
    try {
      const window = await second.firstWindow();
      await selectSession(window, "Gone thread");
      await send(window, "Add them");
      await expect(window.getByTestId("transcript")).toContainText("Finished: Add them");
      await expect(rowLabels(window)).toHaveText([/^Screen work not done with eyes-1/]);
      const settings = await openModels(window);
      await expect(settings.getByTestId("screen-model-row")).toContainText("is not connected");
      await screenshots(window, "settings-not-connected");
      expect(app.chatPictures()).toEqual([]);
      expect(app.eyes.requests).toEqual([]);
    } finally {
      await second.close();
    }
  } finally {
    await app.close();
  }
});

test("setup offers another model for the screen, folded away until someone wants it", async () => {
  const app = await setUp();
  try {
    const first = await app.launch("drive", true);
    try {
      const window = await first.firstWindow();
      const part = await openSetup(window);
      const select = part.getByRole("combobox", { name: "Screen model" });
      await expect(part.getByText("Use a different model for the screen")).toBeVisible();
      await expect(select).toBeHidden();
      await screenshots(window, "setup-folded");
      await part.getByText("Use a different model for the screen").click();
      await expect(select.locator("option:checked")).toHaveText("Same as chat");
      await select.selectOption({ label: "Eyes Co · Eyes One" });
      await expect(part).toContainText("Pictures of your screen go to Eyes Co.");
      await screenshots(window, "setup-another-model");
    } finally {
      await first.close();
    }
    const second = await app.launch("drive", true);
    try {
      const window = await second.firstWindow();
      const part = await openSetup(window);
      const select = part.getByRole("combobox", { name: "Screen model" });
      await expect(select.locator("option:checked")).toHaveText("Eyes Co · Eyes One");
      await part.getByRole("button", { name: "Same as chat" }).click();
      await expect(select.locator("option:checked")).toHaveText("Same as chat");
      await expect(select).toBeVisible();
    } finally {
      await second.close();
    }
  } finally {
    await app.close();
  }
});

test("the delegated worker cannot combine a focus change and typing", async () => {
  const app = await setUp([
    { tool: "screen_do", args: { lines: [] } },
    { tool: "screen_do", args: { lines: ['- point "Save"'] } },
    { tool: "screen_do", args: { lines: ['open "Calculator"', "wait 400", 'type "7+5"'] } },
    { text: "Not done: I could not verify keyboard focus." },
  ]);
  const harness = await app.launch("drive");
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Worker checks focus");
    await chooseEyes(window);
    await send(window, "Add them");
    await expect(window.getByTestId("transcript")).toContainText("Finished: Add them");
    const last = app.eyes.requests.at(-1);
    const reason = last && toolResults(last).at(-1)?.content;
    expect(last && toolResults(last).at(-2)?.content).toContain("a model of its own");
    expect(reason).toMatch(/no input.*focus.*type separately/i);
    expect(reason).not.toContain("7+5");
    await expect(rowLabels(window).first()).toContainText("Screen work not done");
    const log = await app.log();
    expect(log).toMatch(/ step\.finished .*freefall_act .*decision=blocked ok=false/);
    expect(log.match(/ step\.started .*freefall_observe/g)).toHaveLength(1);
    expect(app.chatPictures()).toEqual([]);
  } finally {
    await harness.close();
    await app.close();
  }
});
