import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  createNamedThread,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
} from "../helpers/electron-app";
import { makeFreefall } from "../helpers/freefall";
import {
  startScriptedOpenAiServer,
  type ScriptedChatRequest,
  type ScriptedReply,
} from "../helpers/scripted-openai-server";

const SCREEN_TOOL = "mcp__freefall__write_marker";
const ASK = "Use the screen.";

function scriptAgent(request: ScriptedChatRequest): ScriptedReply {
  if (!request.toolNames.includes("bash")) return { text: "Thread title" };
  const last = request.messages[request.messages.length - 1];
  if (last?.role === "tool") return { text: `Screen said: ${last.content}` };
  if (!request.toolNames.includes(SCREEN_TOOL)) return { text: "I have no screen tools." };
  return { tool: SCREEN_TOOL, args: { text: "hello" } };
}

test("an open chat gains screen tools when Freefall is allowed, and loses them when it quits", async () => {
  test.skip(process.platform === "win32", "Freefall's control socket is a Unix socket");
  test.setTimeout(120_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("freefall-companion");
  const home = await mkdtemp(join(tmpdir(), "ff-"));
  const freefall = await makeFreefall(home, { needsToken: true });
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
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspace],
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: { HOME: home, MAHORAGA_FREEFALL_APP: freefall.appPath, MAHORAGA_LEVEL: "drive" },
  });

  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Screen thread");
    const composer = window.getByTestId("composer");
    const transcript = window.getByTestId("transcript");
    const answers = (text: string) => transcript.getByText(text);
    const ask = async () => {
      await composer.fill(ASK);
      await composer.press("Enter");
    };

    await test.step("without the permission the agent has no screen tools", async () => {
      await ask();
      await expect(answers("I have no screen tools.")).toHaveCount(1);
    });

    await test.step("once allowed, the same chat can use the screen", async () => {
      await freefall.allow();
      await expect
        .poll(() => existsSync(join(freefall.markerDir, "initialized.txt")), { timeout: 20_000 })
        .toBe(true);
      await ask();
      await expect(transcript).toContainText("Screen said: wrote hello");
      expect(await readFile(join(freefall.markerDir, "called.txt"), "utf8")).toBe("hello\n");
    });

    await test.step("nothing was written to the user's MCP config", () => {
      expect(existsSync(join(agentDir, "mcp.json"))).toBe(false);
    });

    await test.step("after Freefall quits the tools are gone", async () => {
      await freefall.quit();
      await expect(async () => {
        const before = server.requests.length;
        await ask();
        await expect.poll(() => server.requests.length).toBeGreaterThan(before);
        expect(server.requests[before]?.toolNames).not.toContain(SCREEN_TOOL);
      }).toPass({ timeout: 20_000 });
    });
  } finally {
    await harness.close();
    await server.close();
    await freefall.quit();
  }
});
