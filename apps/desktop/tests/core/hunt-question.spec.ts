import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { SCREEN_MCP_SERVER_NAME, type PermissionLevel } from "../../contracts/mahoraga";
import {
  createNamedThread,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
} from "../helpers/electron-app";
import {
  startScriptedOpenAiServer,
  type ScriptedChatRequest,
  type ScriptedReply,
} from "../helpers/scripted-openai-server";

/** Stands in for Freefall: the real one would show and control this Mac's screen. */
const MCP_FIXTURE = resolve(
  __dirname,
  "../../../../packages/pi-sdk-driver/test/fixtures/mcp-stdio-server.mjs",
);
const ARTIFACTS = resolve(__dirname, "../../../../.artifacts/hunt-question");
const ACT = `mcp__${SCREEN_MCP_SERVER_NAME}__freefall_act`;

let command = "";
let tool = "bash";
let args: Record<string, unknown> = {};
function scriptAgent({ messages, toolNames }: ScriptedChatRequest): ScriptedReply {
  if (!toolNames.includes("bash")) return { text: "Thread title" };
  if (tool === ACT && !toolNames.includes(ACT)) return { text: "No screen tools yet." };
  if (messages.at(-1)?.role === "tool") return { text: "Finished." };
  return { tool, args: tool === "bash" ? { command } : args };
}

async function openApp(level: PermissionLevel, reply: typeof scriptAgent) {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("mahoraga-levels");
  const server = await startScriptedOpenAiServer(reply);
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
          args: [MCP_FIXTURE, join(userDataDir, "markers"), "picked=drive"],
          exposure: "direct",
        },
      },
    }),
  );
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspace],
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: {
      HOME: userDataDir,
      MAHORAGA_FREEFALL_APP: join(userDataDir, "Freefall.app"),
      MAHORAGA_LEVEL: level,
    },
  });
  return {
    harness,
    workspace,
    close: async () => {
      await harness.close();
      await server.close();
    },
  };
}

async function ask(
  name: string,
  check: (
    window: Awaited<ReturnType<Awaited<ReturnType<typeof openApp>>["harness"]["firstWindow"]>>,
    workspace: string,
  ) => Promise<void>,
) {
  await mkdir(ARTIFACTS, { recursive: true });
  const { harness, workspace, close } = await openApp("look", scriptAgent);
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Question thread");
    const composer = window.getByTestId("composer");
    await composer.fill("Go on.");
    await composer.press("Enter");
    await expect(window.getByTestId("extension-dialog")).toBeVisible();
    await window.screenshot({ path: join(ARTIFACTS, `${name}.png`) });
    await check(window, workspace);
  } finally {
    await close();
  }
}

test("the question keeps a second command apart from the comment above it", async () => {
  tool = "bash";
  command = "echo hello # only says hello\ntouch made.txt";
  await ask("newline", async (window, workspace) => {
    const shown = await window.getByTestId("extension-dialog").innerText();
    console.log(shown);
    await window.getByTestId("extension-dialog-confirm").click();
    await expect(window.getByTestId("transcript")).toContainText("Finished.");
    // The second line did run, though the question showed it as part of the comment.
    expect(existsSync(join(workspace, "made.txt"))).toBe(true);
    expect(shown).not.toContain("hello touch made.txt");
  });
});

for (const [name, setUp] of [
  [
    "a file of 120 lines",
    () => {
      tool = "bash";
      command = `cat > page.html <<'EOF'\n${Array.from({ length: 120 }, (_, n) => `<p>Paragraph ${n} of the page the person asked for.</p>`).join("\n")}\nEOF\ntouch made.txt`;
    },
  ],
  [
    "a long text typed on the screen",
    () => {
      tool = ACT;
      args = {
        lines: Array.from(
          { length: 4 },
          (_, n) => `type "${"Dear all, this is the letter. ".repeat(40)}${n}"`,
        ),
      };
    },
  ],
] as const) {
  test(`the question about ${name} can be read to its end and answered`, async () => {
    setUp();
    await ask(name.replaceAll(" ", "-"), async (window) => {
      const dialog = window.getByTestId("extension-dialog");
      console.log(
        JSON.stringify({
          dialog: await dialog.boundingBox(),
          window: await window.evaluate(() => [innerWidth, innerHeight]),
          no: await window.getByTestId("extension-dialog-cancel").boundingBox(),
        }),
      );
      await expect
        .soft(dialog.locator(".extension-dialog__title"))
        .toBeInViewport({ timeout: 1_000 });
      await expect
        .soft(window.getByTestId("extension-dialog-cancel"))
        .toBeInViewport({ timeout: 1_000 });
      await window.getByTestId("extension-dialog-cancel").click({ timeout: 3_000 });
    });
  });
}
