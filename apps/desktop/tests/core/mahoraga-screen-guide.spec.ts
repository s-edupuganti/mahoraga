import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { SCREEN_MCP_SERVER_NAME } from "../../contracts/mahoraga";
import { screenGuide } from "../../electron/mahoraga/screen-guide";
import {
  createNamedThread,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  selectSession,
} from "../helpers/electron-app";
import {
  startScriptedOpenAiServer,
  type ScriptedChatRequest,
  type ScriptedReply,
} from "../helpers/scripted-openai-server";

const MCP_FIXTURE = resolve(
  __dirname,
  "../../../../packages/pi-sdk-driver/test/fixtures/mcp-stdio-server.mjs",
);
const SCREENSHOT = resolve(__dirname, "../../../../.artifacts/mahoraga/screen-practice-only.png");
const THREAD_TITLE = "Practice thread";
const ANSWER = "Freefall can only practise. Turn on Drive in Settings > General > Open setup.";
const REASON = "Freefall said: mode unavailable on this client";
const screen = (tool: string) => `mcp__${SCREEN_MCP_SERVER_NAME}__freefall_${tool}`;

const STEPS = [
  { tool: screen("observe"), args: {} },
  { tool: screen("act"), args: { lines: ["click 10 20"] } },
  { tool: screen("point"), args: { instruction: "Show the Apple menu" } },
  { tool: screen("set_mode"), args: { mode: "drive" } },
];
const ROWS = [
  { words: "Looked at the screen", tail: "screendone" },
  { words: "Only practised: click 10 20", tail: "screen" },
  { words: "Not done: Show the Apple menu", tail: "screenstopped" },
  { words: "Not done: switch the screen to drive mode", tail: "screenfailed", reason: REASON },
];

const toolResults = (request: ScriptedChatRequest) =>
  request.messages.filter((message) => message.role === "tool");

function scriptAgent(request: ScriptedChatRequest): ScriptedReply {
  if (!request.toolNames.includes("bash")) return { text: "Thread title" };
  if (!request.toolNames.includes(screen("act"))) return { text: "No screen tools yet." };
  return STEPS[toolResults(request).length] ?? { text: ANSWER };
}

async function expectRows(window: Page) {
  const transcript = window.getByTestId("transcript");
  await expect(transcript).toContainText(ANSWER);
  const rows = transcript.locator(".timeline-tool");
  await expect(rows).toHaveCount(ROWS.length);
  for (const [index, { words, tail, reason }] of ROWS.entries()) {
    const row = rows.nth(index);
    await expect(row.locator(".timeline-tool__label")).toHaveText(words);
    await expect(row.locator(".timeline-tool__meta-inline")).toHaveText(tail);
    await expect(row.locator(".timeline-tool__detail")).toHaveText(reason ? [reason] : []);
    await expect(row.locator("[data-undo-mark]")).toHaveCount(0);
  }
}

test("the agent is told how to use the screen, and a refused mode switch reads as not done, live and after reopening", async () => {
  test.setTimeout(120_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("mahoraga-screen-guide");
  const home = await mkdtemp(join(tmpdir(), "mg-"));
  const server = await startScriptedOpenAiServer(scriptAgent);
  await seedAgentDir(agentDir, {
    withOpenAiAuth: false,
    withDefaultModel: false,
    enabledModels: ["scripted-test/scripted"],
  });
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "scripted-test",
      defaultModel: "scripted",
      enabledModels: ["scripted-test/scripted"],
    }),
  );
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "scripted-test": {
          baseUrl: server.baseUrl,
          api: "openai-completions",
          apiKey: "unused",
          models: [{ id: "scripted" }],
        },
      },
    }),
  );
  await writeFile(
    join(agentDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        [SCREEN_MCP_SERVER_NAME]: {
          command: process.execPath,
          args: [MCP_FIXTURE, join(home, "markers"), "practice-only"],
          exposure: "direct",
        },
      },
    }),
  );
  const launch = (level: string) =>
    launchDesktop(userDataDir, {
      agentDir,
      initialWorkspaces: [workspace],
      scrubProviderEnv: true,
      testMode: "background",
      envOverrides: {
        HOME: home,
        MAHORAGA_FREEFALL_APP: join(home, "Freefall.app"),
        MAHORAGA_LEVEL: level,
      },
    });
  const lastInstructions = () => {
    const request = server.requests.filter(({ toolNames }) => toolNames.includes("bash")).at(-1);
    return (request?.messages ?? [])
      .filter(({ role }) => role === "system" || role === "developer")
      .map(({ content }) => content)
      .join("\n");
  };

  try {
    const firstRun = await launch("drive");
    try {
      const window = await firstRun.firstWindow();
      await createNamedThread(window, THREAD_TITLE);
      const composer = window.getByTestId("composer");
      await composer.fill("Open Calculator.");
      await composer.press("Enter");
      await expectRows(window);
      const guide = screenGuide("drive", [screen("act")]);
      expect(guide).toBeDefined();
      const told = server.requests.filter(({ toolNames }) => toolNames.includes(screen("act")));
      expect(told).toHaveLength(STEPS.length + 1);
      for (const { messages } of told) {
        expect(messages.map(({ content }) => content).join("\n")).toContain(guide);
      }
    } finally {
      await firstRun.close();
    }

    const secondRun = await launch("look");
    try {
      const window = await secondRun.firstWindow();
      await selectSession(window, THREAD_TITLE);
      await expectRows(window);
      await window.screenshot({ path: SCREENSHOT });

      const before = server.requests.length;
      const composer = window.getByTestId("composer");
      await composer.fill("And now?");
      await composer.press("Enter");
      await expect.poll(() => server.requests.length).toBeGreaterThan(before);
      expect(lastInstructions()).toContain(screenGuide("look", [screen("act")]));
    } finally {
      await secondRun.close();
    }
  } finally {
    await server.close();
  }
});
