import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test, type Page } from "@playwright/test";
import { type PermissionLevel, SCREEN_MCP_SERVER_NAME } from "../../contracts/mahoraga";
import { surfaceOf } from "../../contracts/tool-surface";
import {
  createNamedThread,
  desktopShortcut,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  selectSession,
} from "../helpers/electron-app";
import { makeFreefall } from "../helpers/freefall";
import { levelsIn } from "../helpers/levels";
import { startScriptedOpenAiServer } from "../helpers/scripted-openai-server";

const MODEL = "qwen3-vl:4b-instruct";
const TITLE = "Offered tools";
const screen = (tool: string) => `mcp__${SCREEN_MCP_SERVER_NAME}__freefall_${tool}`;
const LOOK_AND_ACT = [screen("observe"), screen("act"), "screen_do"];
const WHOLE_TASKS = [screen("run_task"), "screen_task"];

/** Stands in for Ollama: it has no model until one is added. */
async function startLocalModels() {
  const models: string[] = [];
  let lookups = 0;
  const server = createServer((_request, response) => {
    lookups += 1;
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ data: models.map((id) => ({ id })) }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    models,
    lookups: () => lookups,
    address: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    close: () => new Promise((done) => server.close(done)),
  };
}

async function pickLevel(window: Page, level: string) {
  await window.keyboard.press(desktopShortcut(","));
  const settings = window.getByTestId("settings-surface");
  await settings.getByRole("button", { name: "General", exact: true }).click();
  const choice = settings.getByRole("radio", { name: level, exact: true });
  await choice.click();
  if (level === "Drive") await levelsIn(settings).confirm.click();
  await expect(choice).toBeChecked();
  await window.getByRole("button", { name: "Back to app", exact: true }).click();
}

test("the model is offered only the screen tools that can work", async () => {
  test.skip(process.platform !== "darwin", "Freefall's settings are macOS preferences");
  test.setTimeout(180_000);
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace("freefall-offered-tools");
  const home = await mkdtemp(join(tmpdir(), "fo-"));
  const local = await startLocalModels();
  // Its practice-only stand-in is the one with every tool, `freefall_point` too.
  const freefall = await makeFreefall(home, {
    mcp: ["practice-only", "task=1:completed"],
    localModels: local.address,
  });
  await freefall.allow();
  // `defaults` ignores a path that goes through a symbolic link.
  const preferences = join(await realpath(home), "Library", "Preferences", "ai.freefall.app");
  for (const [key, value] of [
    ["provider", "Local"],
    ["model", MODEL],
  ] as const) {
    await promisify(execFile)("/usr/bin/defaults", ["write", preferences, key, value]);
  }
  expect(await freefall.settings()).toEqual({ provider: "Local", model: MODEL });
  const server = await startScriptedOpenAiServer(({ toolNames, messages }) => {
    if (!toolNames.includes("bash")) return { text: "Thread title" };
    const asked = messages.map(({ role }) => role).lastIndexOf("user");
    const ask = messages[asked]?.content ?? "";
    const results = messages.slice(asked).filter(({ role }) => role === "tool").length;
    if (ask === "Click slowly" && results === 0) {
      return { tool: screen("act"), args: { lines: ["point 10 20"] } };
    }
    return { text: `Finished: ${ask}` };
  });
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
          models: [{ id: "scripted" }, { id: "eyes", input: ["text", "image"] }],
        },
      },
    }),
  );
  const launch = () =>
    launchDesktop(userDataDir, {
      agentDir,
      initialWorkspaces: [workspace],
      scrubProviderEnv: true,
      testMode: "background",
      envOverrides: { HOME: home, MAHORAGA_FREEFALL_APP: freefall.appPath },
    });
  const agentRequests = () => server.requests.filter(({ toolNames }) => toolNames.includes("bash"));
  let tries = 0;
  /** The screen tools in each request of one message. */
  const send = async (window: Page, prompt: string) => {
    const before = agentRequests().length;
    const composer = window.getByTestId("composer");
    await composer.fill(prompt);
    await composer.press("Enter");
    return {
      offered: async () => {
        await expect(window.getByTestId("transcript")).toContainText(`Finished: ${prompt}`);
        return agentRequests()
          .slice(before)
          .map(({ toolNames }) => toolNames.filter((name) => surfaceOf(name) === "screen"));
      },
    };
  };
  const expectOnly = (
    offered: readonly string[] | undefined,
    has: readonly string[],
    lacks: readonly string[],
  ) => {
    expect(offered).toEqual(expect.arrayContaining([...has]));
    for (const name of lacks) expect(offered).not.toContain(name);
  };

  try {
    const firstRun = await launch();
    try {
      const window = await firstRun.firstWindow();
      const setLevel = (level: PermissionLevel) =>
        window.evaluate((next) => globalThis.window.piApp?.setPermissionLevel(next), level);
      const setScreenModel = (model: { provider: string; modelId: string } | null) =>
        window.evaluate((next) => globalThis.window.piApp?.setScreenModel(next), model);
      await createNamedThread(window, TITLE);
      await setScreenModel({ provider: "scripted-test", modelId: "eyes" });
      // The first message waits for Freefall's tools only once Freefall is ready.
      await expect
        .poll(
          async () =>
            (await (await send(window, `Warm up ${(tries += 1)}.`)).offered()).at(-1)?.length,
          {
            timeout: 30_000,
          },
        )
        .toBeGreaterThan(0);

      await test.step("another model at the screen does not wait for the local model", async () => {
        const offered = await (await send(window, "Handed over")).offered();
        expect(offered).toEqual([["screen_work"]]);
        expect(local.lookups()).toBe(0);
        await setScreenModel(null);
      });

      await test.step("a local model that is not there leaves out whole tasks", async () => {
        const [offered] = await (await send(window, "No local model")).offered();
        expectOnly(offered, LOOK_AND_ACT, [...WHOLE_TASKS, screen("point"), "screen_work"]);
        expect(local.lookups()).toBe(1);
      });

      await test.step("they are back once the model is on this Mac", async () => {
        local.models.push(MODEL);
        // The answer from before is kept for 20 seconds.
        await expect(async () => {
          const [offered] = await (await send(window, `Local model ${(tries += 1)}.`)).offered();
          expectOnly(offered, [...LOOK_AND_ACT, ...WHOLE_TASKS], [screen("point")]);
        }).toPass({ timeout: 40_000, intervals: [2_000] });
      });

      await test.step("Talk, picked in Settings, takes every screen tool away", async () => {
        await pickLevel(window, "Talk");
        expect(await (await send(window, "At talk")).offered()).toEqual([[]]);
      });

      await test.step("a higher level gives them to the very next message", async () => {
        await pickLevel(window, "Drive");
        const [offered] = await (await send(window, "At drive")).offered();
        expectOnly(offered, [...LOOK_AND_ACT, ...WHOLE_TASKS], [screen("point")]);
      });

      await test.step("a change while the agent works counts from its next step", async () => {
        const hold = join(freefall.markerDir, "hold");
        await writeFile(hold, "");
        const run = await send(window, "Click slowly");
        await expect(window.getByTestId("transcript").locator(".timeline-tool")).toHaveCount(1);
        await setLevel("talk");
        await rm(hold);
        const [first, second] = await run.offered();
        expectOnly(first, LOOK_AND_ACT, []);
        expect(second).toEqual([]);
      });
    } finally {
      await firstRun.close();
    }

    await test.step("a thread closed at Talk gets them back after it is reopened", async () => {
      const secondRun = await launch();
      try {
        const window = await secondRun.firstWindow();
        await selectSession(window, TITLE);
        await pickLevel(window, "Look");
        await expect
          .poll(
            async () => (await (await send(window, `Reopened ${(tries += 1)}.`)).offered()).at(-1),
            {
              timeout: 30_000,
            },
          )
          .toEqual(expect.arrayContaining([...LOOK_AND_ACT, ...WHOLE_TASKS]));
      } finally {
        await secondRun.close();
      }
    });
  } finally {
    await server.close();
    await freefall.quit();
    await local.close();
  }
});
