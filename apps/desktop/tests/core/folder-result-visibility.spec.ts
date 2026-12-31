import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { SCREEN_MCP_SERVER_NAME } from "../../contracts/mahoraga";
import {
  createNamedThread,
  desktopShortcut,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  selectSession,
  TINY_PNG_BASE64,
} from "../helpers/electron-app";
import {
  startScriptedOpenAiServer,
  type ScriptedChatRequest,
} from "../helpers/scripted-openai-server";

const job = "Choose the folder";
const go = "press cmd+shift+g";
const folder = 'type "Drafts"';
const select = "press return";
const save = "press cmd+s";
const claim = "Done. Folder selected.";
const replies = {
  refusal: 'textfield "save", where Return may send (not confirmed)',
  lost: "MCP connection closed",
  contradiction: "press tab (ok)",
  acknowledged: "press return (ok)",
};
const results = ({ messages }: ScriptedChatRequest) =>
  messages.filter(({ role }) => role === "tool").map(({ content }) => content);

async function chooseWorker(window: Page) {
  await window.keyboard.press(desktopShortcut(","));
  const settings = window.getByTestId("settings-surface");
  await settings.getByRole("button", { name: "Models", exact: true }).click();
  await settings
    .getByRole("combobox", { name: "Screen model" })
    .selectOption({ label: "Local · Worker" });
  await expect(settings.getByTestId("screen-model-row")).toContainText("go to Local.");
  await window.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);
}

for (const [scenario, handoff, parent, parentStatus, child, childStatus] of [
  ["refusal", "partly done", "Screen work not finished", "stopped", "Not done", "stopped"],
  ["lost", "partly done", "Screen work not finished", "stopped", "Screen step", "failed"],
  ["contradiction", "unclear", "Screen work", "unclear", "Screen step", "unclear"],
  ["acknowledged", "done", "Worked on the screen", "done", "Acted", "done"],
] as const) {
  test(`delegated folder Return stays visible after restart — ${scenario}`, async () => {
    const home = await makeUserDataDir();
    const agentDir = join(home, "agent");
    const workspace = await makeWorkspace("folder-result");
    const record = join(home, "actions.jsonl");
    const held = scenario !== "acknowledged";
    // After an uncertain Return the worker deliberately proposes a retry and Save.
    // Neither should reach even this inert receiver.
    const steps = [[], [go], [folder], [select], ...(held ? [[select], [save]] : [])];
    const server = await startScriptedOpenAiServer((request) => {
      const count = results(request).length;
      if (request.toolNames.includes("screen_work"))
        return count
          ? { text: "I selected the folder." }
          : { tool: "screen_work", args: { task: job } };
      if (!request.toolNames.includes("screen_do")) return { text: "Thread title" };
      const lines = steps[count];
      return lines ? { tool: "screen_do", args: { lines } } : { text: claim };
    });
    const launch = () =>
      launchDesktop(home, {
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
    const checkReceiver = async () => {
      const actual = (await readFile(record, "utf8")).trim().split("\n");
      expect(actual).toEqual([[go], [folder], [select]].map((lines) => JSON.stringify(lines)));
    };
    const check = async (window: Page) => {
      const transcript = window.getByTestId("transcript");
      // The assistant is deliberately overconfident. Only product-owned rows count.
      await expect(transcript.locator(".timeline-item--assistant")).toContainText(
        "I selected the folder.",
      );
      const rows = transcript.locator('.timeline-tool[data-surface="screen"]');
      await expect(rows.first().locator(".timeline-tool__label")).toHaveText(
        `${parent} with Worker: ${job}`,
      );
      await expect(rows.first().locator(".timeline-tool__meta-inline")).toHaveText(
        new RegExp(parentStatus + "$"),
      );
      const actions = rows.filter({
        has: window.locator(".timeline-tool__label", { hasText: /press (?:return|cmd\+s)$/ }),
      });
      await expect(actions.first()).toBeVisible();
      await expect(actions.locator(".timeline-tool__label")).toHaveText([
        `${child}: ${select}`,
        ...(held ? [`Screen step: ${select}`, `Screen step: ${save}`] : []),
      ]);
      await expect(actions.locator(".timeline-tool__meta-inline")).toHaveText([
        new RegExp(childStatus + "$"),
        ...(held ? [/failed$/, /failed$/] : []),
      ]);
      await expect(window.getByTestId("extension-dialog")).toHaveCount(0);
      await checkReceiver();
    };
    try {
      await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
      await writeFile(
        join(agentDir, "settings.json"),
        JSON.stringify({ defaultProvider: "fixture", defaultModel: "chat" }),
      );
      await writeFile(
        join(agentDir, "models.json"),
        JSON.stringify({
          providers: {
            fixture: {
              name: "Local",
              baseUrl: server.baseUrl,
              api: "openai-completions",
              apiKey: "unused",
              models: [
                { id: "chat", name: "Chat", input: ["text", "image"] },
                { id: "worker", name: "Worker", input: ["text", "image"] },
              ],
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
              args: [join(__dirname, "folder-receiver.mjs"), record, scenario, TINY_PNG_BASE64],
              exposure: "direct",
            },
          },
        }),
      );
      const first = await launch();
      try {
        const window = await first.firstWindow();
        await createNamedThread(window, job);
        await chooseWorker(window);
        const composer = window.getByTestId("composer");
        await composer.fill(job);
        await composer.press("Enter");
        await check(window);
        const worker = server.requests
          .filter(({ toolNames }) => toolNames.includes("screen_do"))
          .at(-1);
        const received = worker && results(worker);
        expect(received).toHaveLength(steps.length);
        expect(received?.[3]).toContain(replies[scenario]);
        for (const attempt of received?.slice(4) ?? [])
          expect(attempt).toContain("not run, because Return was not confirmed");
        const parentCalls = server.requests
          .filter(({ toolNames }) => toolNames.includes("screen_work"))
          .flatMap(results);
        expect(parentCalls).toHaveLength(1);
        expect(parentCalls[0]).toContain(`Mahoraga's result for Worker (Local): ${handoff}.`);
        expect(parentCalls[0]).toContain(claim);
        expect(parentCalls[0]?.includes("Return was not confirmed")).toBe(held);
      } finally {
        await first.close();
      }
      const second = await launch();
      try {
        const window = await second.firstWindow();
        await selectSession(window, job);
        await check(window);
      } finally {
        await second.close();
      }
      // A late replay can reach the receiver after the restored rows are visible.
      await checkReceiver();
    } finally {
      await server.close();
    }
  });
}
