import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { SCREEN_MCP_SERVER_NAME } from "../../contracts/mahoraga";
import {
  createNamedThread,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
} from "../helpers/electron-app";
import {
  startScriptedAnthropicServer,
  type ScriptedClaudeReply,
  type ScriptedClaudeRequest,
} from "../helpers/scripted-anthropic-server";

const MCP_FIXTURE = resolve(
  __dirname,
  "../../../../packages/pi-sdk-driver/test/fixtures/mcp-stdio-server.mjs",
);
const OBSERVE = `mcp__${SCREEN_MCP_SERVER_NAME}__freefall_observe`;
// As in https://platform.claude.com/docs/en/manage-claude/api-and-data-retention
const NEEDS_RETENTION =
  "In order to access this model, your organization or workspace must have data retention enabled.";

async function launchWithClaude(reply: (request: ScriptedClaudeRequest) => ScriptedClaudeReply) {
  const server = await startScriptedAnthropicServer((request) =>
    // A title for the thread is asked for without tools.
    request.toolNames.length === 0 ? { text: "Title" } : reply(request),
  );
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("claude-opus-5-6");
  const home = await mkdtemp(join(tmpdir(), "co-"));
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  const write = (name: string, value: object) =>
    writeFile(join(agentDir, name), JSON.stringify(value));
  await write("auth.json", { anthropic: { type: "api_key", key: "sk-test" } });
  await write("models.json", { providers: { anthropic: { baseUrl: server.baseUrl } } });
  await write("settings.json", { defaultProvider: "anthropic", defaultModel: "claude-opus-5-5" });
  await write("mcp.json", {
    mcpServers: {
      [SCREEN_MCP_SERVER_NAME]: {
        command: process.execPath,
        args: [MCP_FIXTURE, join(home, "markers")],
        exposure: "direct",
      },
    },
  });
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspace],
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: {
      HOME: home,
      MAHORAGA_FREEFALL_APP: join(home, "Freefall.app"),
      MAHORAGA_LEVEL: "drive",
    },
  });
  const window = await harness.firstWindow();
  await createNamedThread(window, "Ask Claude");
  const badge = window.locator(".composer__bar .model-selector__badge").first();
  await expect(badge).toHaveText("Anthropic · Claude Opus 5.5");
  await badge.click();
  await window
    .locator(".composer__bar .model-selector__dropdown")
    .getByRole("button", { name: "Anthropic · Claude Opus 5.6" })
    .click();
  await expect(badge).toHaveText("Anthropic · Claude Opus 5.6");
  return {
    window,
    badge,
    server,
    ask: async (text: string) => {
      await window.getByTestId("composer").fill(text);
      await window.getByTestId("composer").press("Enter");
    },
    close: async () => {
      await harness.close();
      await server.close();
    },
  };
}

test("Claude Opus 5.6 can be picked, and works with a terminal step and a screen step", async () => {
  test.setTimeout(90_000);
  const app = await launchWithClaude(({ messages }) =>
    !messages.includes("hello from the terminal")
      ? { tool: "bash", args: { command: "echo hello from the terminal" } }
      : !messages.includes('"type":"image"')
        ? { tool: OBSERVE, args: {} }
        : { text: "I saw both." },
  );
  try {
    await app.ask("Use the terminal, then look at the screen.");
    await expect(app.window.getByTestId("transcript")).toContainText("I saw both.");

    const asked = app.server.requests.filter(({ toolNames }) => toolNames.length > 0);
    expect(asked.map(({ model }) => model)).toEqual(Array(3).fill("claude-opus-5-6"));
    // It builds on its reasoning only if it gets that back.
    expect(asked[2]?.messages).toContain("signed reply-");
  } finally {
    await app.close();
  }
});

test("an account that keeps no data is told why, and can go on with another Claude", async () => {
  test.setTimeout(90_000);
  const app = await launchWithClaude(({ model }) =>
    model === "claude-opus-5-6" ? { refusal: NEEDS_RETENTION } : { text: `Answer from ${model}` },
  );
  try {
    await app.ask("What is in this folder?");
    const transcript = app.window.getByTestId("transcript");
    await expect(transcript).toContainText("only where it may keep data for 30 days");
    await expect(app.window.locator("body")).not.toContainText("invalid_request_error");
    await app.window
      .getByTestId("model-refused-notice")
      .getByRole("button", { name: "Switch to Claude Opus 5.5 and send again" })
      .click();
    await expect(transcript).toContainText("Answer from claude-opus-5-5");
    await expect(app.badge).toHaveText("Anthropic · Claude Opus 5.5");
    const { globalModelSettings } = await getDesktopState(app.window);
    expect(globalModelSettings.defaultModelId).toBe("claude-opus-5-5");
  } finally {
    await app.close();
  }
});
