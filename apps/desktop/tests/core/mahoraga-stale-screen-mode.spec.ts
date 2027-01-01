import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { SCREEN_MCP_SERVER_NAME } from "../../contracts/mahoraga";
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

const ARTIFACTS = resolve(__dirname, "../../../../.artifacts/mahoraga-stale-screen-mode");
const screen = (tool: string) => `mcp__${SCREEN_MCP_SERVER_NAME}__freefall_${tool}`;
const LOOK = { tool: screen("observe"), args: {} };
const CLICK = { tool: screen("act"), args: { lines: ["click 10 20"] } };

const LOOK_AND_CLICK = "Look, then click.";
const JUST_LOOK = "Just look.";
const JUST_CLICK = "Just click.";
const STEPS: Readonly<Record<string, readonly ScriptedReply[]>> = {
  [LOOK_AND_CLICK]: [LOOK, CLICK],
  [JUST_LOOK]: [LOOK],
  [JUST_CLICK]: [CLICK],
};

function scriptAgent({ messages, toolNames }: ScriptedChatRequest): ScriptedReply {
  if (!toolNames.includes("bash")) return { text: "Thread title" };
  if (!toolNames.includes(screen("act"))) return { text: "No screen tools." };
  const asked = messages.map(({ role }) => role).lastIndexOf("user");
  const done = messages.slice(asked).filter(({ role }) => role === "tool").length;
  const turn = messages.filter(({ role }) => role === "user").length;
  return STEPS[messages[asked]?.content ?? ""]?.[done] ?? { text: `Finished ask ${turn}.` };
}

test("a mode Freefall changed on its own is not trusted: a click is never called pointing, and asks once the mode is in doubt", async () => {
  test.skip(process.platform === "win32", "Freefall's control socket is a Unix socket");
  test.setTimeout(120_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("mahoraga-stale-screen-mode");
  const home = await mkdtemp(join(tmpdir(), "ff-"));
  const freefall = await makeFreefall(home);
  await freefall.allow();
  const reopened = createServer((socket) => {
    socket.once("data", () => socket.end(`${JSON.stringify({ value: [] })}\n`));
  });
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
    envOverrides: { HOME: home, MAHORAGA_FREEFALL_APP: freefall.appPath, MAHORAGA_LEVEL: "point" },
  });

  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Stale mode thread");
    const composer = window.getByTestId("composer");
    const transcript = window.getByTestId("transcript");
    const dialog = window.getByTestId("extension-dialog");
    const lastRow = transcript.locator(".timeline-tool").last();
    const mark = lastRow.locator("[data-undo-mark]");
    let asks = 0;
    const ask = async (text: string) => {
      asks += 1;
      await composer.fill(text);
      await composer.press("Enter");
    };
    const finished = () => expect(transcript).toContainText(`Finished ask ${asks}.`);
    const refuseTheQuestion = async () => {
      await expect(dialog).toContainText(
        "The step below needs the drive level and you are at point",
      );
      await expect(dialog.locator(".extension-dialog__step code")).toHaveText("click 10 20");
      await dialog.getByTestId("extension-dialog-cancel").click();
      await finished();
      await expect(lastRow).toContainText("The user said no to this screen step.");
      await expect(mark).toHaveCount(0);
    };

    await test.step("in guide mode Freefall refuses the click, and nobody is asked", async () => {
      await expect(async () => {
        await ask(LOOK_AND_CLICK);
        await expect(transcript).toContainText(`Finished ask ${asks}.`, { timeout: 3_000 });
      }).toPass({ timeout: 30_000 });
      await expect(lastRow.locator(".timeline-tool__label")).toHaveText("Not done: click 10 20");
    });

    await test.step("a click that goes through after all is not called pointing", async () => {
      await writeFile(join(freefall.markerDir, "mode"), "background");
      await ask(JUST_CLICK);
      await finished();
      await expect(lastRow.locator(".timeline-tool__label")).toHaveText("Screen step: click 10 20");
      await expect(lastRow.locator(".timeline-tool__meta-inline")).toHaveText(/unclear$/);
      await expect(mark).toHaveAttribute("data-undo-mark", "May have acted in a live app");
      await expect(mark).toBeVisible();
      await window.screenshot({ path: join(ARTIFACTS, "click-under-old-mode.png") });
    });

    await test.step("after a look that fails, the next click asks", async () => {
      await writeFile(join(freefall.markerDir, "no-frame"), "");
      await ask(LOOK_AND_CLICK);
      await refuseTheQuestion();
    });

    await test.step("after Freefall was closed and came back, the next click asks", async () => {
      await rm(join(freefall.markerDir, "no-frame"));
      await writeFile(join(freefall.markerDir, "mode"), "guide");
      await ask(JUST_LOOK);
      await finished();
      await expect(lastRow.locator(".timeline-tool__label")).toHaveText("Looked at the screen");

      const connections = async () =>
        (await readFile(join(freefall.markerDir, "initialized.txt"), "utf8")).split("\n").length;
      const before = await connections();
      await freefall.quit();
      await expect(async () => {
        await ask(JUST_LOOK);
        await expect(transcript).toContainText("No screen tools.", { timeout: 3_000 });
      }).toPass({ timeout: 30_000 });
      await writeFile(join(freefall.markerDir, "mode"), "background");
      reopened.listen(join(home, ".freefall", "control-8765.sock"));
      await expect.poll(connections, { timeout: 20_000 }).toBeGreaterThan(before);

      await ask(JUST_CLICK);
      await refuseTheQuestion();
    });
  } finally {
    await harness.close();
    await server.close();
    await freefall.quit();
    reopened.close();
  }
});
