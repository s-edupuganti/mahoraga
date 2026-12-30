import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { createFreefallChoices } from "../../electron/freefall/choices";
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

test("a launch, an explicit reopen and a mode switch pick up a fresh reply", async () => {
  test.skip(process.platform !== "darwin", "Uses a temporary macOS test bundle and preferences");
  const home = await mkdtemp(join(tmpdir(), "fw-"));
  const freefall = await makeFreefall(home, { needsToken: true });
  freefall.answer(false);
  await freefall.allow();
  await createFreefallChoices(home).save("background");
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [await makeWorkspace("freefall-start")],
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: { HOME: home, MAHORAGA_FREEFALL_APP: freefall.appPath, MAHORAGA_SETUP: "1" },
  });
  try {
    const window = await harness.firstWindow();
    const setup = window.getByTestId("setup");
    const logs = join(userDataDir, "logs");
    const readyTimes = async () => {
      const files = await readdir(logs);
      const lines = (
        await Promise.all(files.map((file) => readFile(join(logs, file), "utf8")))
      ).join("");
      return [...lines.matchAll(/^(\S+) freefall\.state status=ready /gm)].map((match) =>
        Date.parse(match[1]!),
      );
    };
    const connect = async (action: string, opens: number) => {
      await expect
        .poll(async () =>
          existsSync(freefall.opened)
            ? (await readFile(freefall.opened, "utf8")).trim().split("\n").length
            : 0,
        )
        .toBe(opens);
      // The companion records ready before setup's next render. Report that time without
      // putting a wall-clock speed threshold on the UI or counting time waiting for the app.
      const healthyAt = Date.now();
      freefall.answer(true);
      await expect.poll(readyTimes).toHaveLength(opens);
      const readyAt = (await readyTimes()).at(-1)!;
      const probes = freefall.probes.filter((at) => at >= healthyAt && at <= readyAt).length;
      console.log(
        "Freefall Electron",
        JSON.stringify({ action, latency: readyAt - healthyAt, probes }),
      );
      expect(probes).toBeGreaterThan(0);
      await expect(setup.getByText("Ready. Your chats can use the screen.")).toBeVisible();
    };
    await connect("launch", 1);
    freefall.answer(false);
    await setup.getByRole("button", { name: "Open Freefall" }).click();
    await connect("reopen", 2);
    await expect(setup.getByText("Background is on")).toBeVisible();
    freefall.answer(false);
    await setup.getByRole("button", { name: "Turn on Drive" }).click();
    await expect.poll(freefall.settings).toMatchObject({ mode: "drive" });
    freefall.setMode("drive");
    await connect("switch", 3);
    await expect(setup.getByText("Drive is on")).toBeVisible();
  } finally {
    await harness.close();
    await freefall.quit();
  }
});
