// Failing example for #395, kept outside the branch. Copy it to apps/desktop/tests/core/ to run it.
// An action reached Freefall and its reply was lost, so nobody knows whether it happened.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

const ACT = "mcp__freefall__freefall_act";
const UNKNOWN = /unknown|unclear|unconfirmed|not confirmed|may have (?:run|happened|acted)/i;
const results = ({ messages }: ScriptedChatRequest) =>
  messages.filter(({ role }) => role === "tool").map(({ content }) => content);

/** Runs one message whose first action is lost when its connection dies. */
async function loseAnAction(steps: readonly ScriptedReply[]) {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const home = await mkdtemp(join(tmpdir(), "lu-"));
  const freefall = await makeFreefall(home, { mcp: ["picked=drive", "record-tools"] });
  await freefall.allow();
  await mkdir(freefall.markerDir, { recursive: true });
  const hold = join(freefall.markerDir, "hold");
  await writeFile(hold, "");
  const marks = async (name: string) =>
    (await readFile(join(freefall.markerDir, name), "utf8").catch(() => "")).trim().split("\n");
  const actions = async () => (await marks("tools.txt")).filter((n) => n === "freefall_act").length;
  const server = await startScriptedOpenAiServer((request) =>
    request.toolNames.includes("bash")
      ? (steps[results(request).length] ?? { text: "Finished." })
      : { text: "Thread title" },
  );
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "chat-co",
      defaultModel: "chat",
      defaultTools: ["+codemode"],
    }),
  );
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "chat-co": {
          baseUrl: server.baseUrl,
          api: "openai-completions",
          apiKey: "unused",
          models: [{ id: "chat", input: ["text", "image"] }],
        },
      },
    }),
  );
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [await makeWorkspace("lost-unknown")],
    scrubProviderEnv: true,
    testMode: "background",
    envOverrides: {
      HOME: home,
      MAHORAGA_FREEFALL_APP: freefall.appPath,
      MAHORAGA_LEVEL: "drive",
    },
  });
  const window = await harness.firstWindow();
  await createNamedThread(window, "Lost action");
  await expect.poll(() => marks("initialized.txt"), { timeout: 20_000 }).not.toEqual([""]);
  await window.getByTestId("composer").fill("Do it");
  await window.getByTestId("composer").press("Enter");
  await expect.poll(actions).toBe(1);
  process.kill(Number((await marks("initialized.txt")).at(-1)), "SIGKILL");
  await rm(hold);
  return {
    window,
    actions,
    told: () => server.requests.map(results).find((texts) => texts.length > 0)?.[0],
    finished: () => expect(window.getByTestId("transcript")).toContainText("Finished."),
    ends: window.getByTestId("transcript").locator(".timeline-tool__meta-inline"),
    close: async () => {
      await harness.close();
      await server.close();
      await freefall.quit();
    },
  };
}

for (const [route, step] of [
  ["direct", { tool: "screen_do", args: { lines: ["click 10 20"] } }],
  [
    "script",
    {
      tool: "codemode",
      args: { code: `return await tools.${ACT}({ lines: ["click 10 20"] });` },
    },
  ],
] as const) {
  test(`a lost ${route} action is told and shown as unknown`, async () => {
    const app = await loseAnAction([step]);
    try {
      await app.finished();
      expect.soft(app.told(), "what the agent is told").toMatch(UNKNOWN);
      await expect.soft(app.ends.last(), "the step's row").toHaveText(/unclear$/);
      if (route === "direct")
        await expect.soft(app.ends.first(), "the parent's row").toHaveText(/unclear$/);
      expect(await app.actions()).toBe(1);
    } finally {
      await app.close();
    }
  });
}

for (const line of ["click 10 20", 'type "Hello"']) {
  test(`the agent cannot repeat a lost "${line}" without a question`, async () => {
    const step = { tool: "screen_do", args: { lines: [line] } };
    const app = await loseAnAction([step, step]);
    try {
      await expect(
        app.window
          .getByTestId("extension-dialog")
          .or(app.window.getByTestId("transcript").getByText("Finished.")),
      ).toBeVisible();
      expect(await app.actions(), "how often Freefall got it").toBe(1);
    } finally {
      await app.close();
    }
  });
}
